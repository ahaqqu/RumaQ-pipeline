// The vision benchmark task: replay the frozen 10 brochure pages through the
// PRODUCTION OCR path — the prompt table (`getPrompt`), the generation config
// (`deterministicConfig`: temperature 0, seed 42), the reply parser
// (`parseOcrJson`) and the validator (`validateProduct`, whose reject
// vocabulary is also the report's histogram). Nothing is retyped here.
//
// Why not `createOcr()`: that wrapper owns the quota-aware retry ladder and the
// model-fallback chain, which would make one page's "call" an unbounded number
// of HTTP attempts and hide per-call latency/cost. This bench deliberately
// makes exactly ONE attempt per page through the same OpenRouter client
// (`retries: 0`), so "calls ok" means calls, and a failure is evidence.
//
// Images are read from the COMMITTED sample by default (`benchmarks/samples/
// vision/<store>/<period>/<filename>`, the `path` in vision-pages.json), so a
// fresh clone with no network and no lab fetch reproduces a run. `--pages-dir`
// still points at an OCR-lab checkout (`<dir>/<store>/images/<period>/<file>`).
// Every image is verified (byte size + sha256) BEFORE the first call. No image
// bytes and no vectors are written to a run file; the raw REPLY text is
// (schema 2), which is not an image.

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { Effect } from 'effect'

import { deterministicConfig } from '../../src/ocr/generation.js'
import {
  bumpReject,
  emptyRejectHistogram,
  parseOcrJson,
  validateProduct,
  type RejectHistogram,
} from '../../src/ocr/parse.js'
import {
  getPrompt,
  OCR_PROMPT_HASH,
  OCR_PROMPT_ID,
  type VisionClient,
} from '../../src/ocr/vision.js'
import type { ChatReasoning } from '../../src/util/openrouter.js'
import {
  BenchError,
  errorMessage,
  loadSamples,
  runSlug,
  sanitizeError,
  sha256,
  VISION_PAGES_DIR,
} from './store.js'
import { latencyTotals, usageTotals } from './text.js'
import type { UsageRecord, VisionPageRun, VisionPageSample, VisionRun } from './types.js'

/** One HTTP attempt per page: the ladder/chain stays out of the measurement. */
export const VISION_ATTEMPTS_PER_PAGE = 1

/**
 * Hard ceiling on one page's stored raw reply. A run file is committed forever,
 * so a degenerate reply must not be able to inflate the repository. The lab
 * replies for this sample are 2–10 KB; 64 KiB is ~6× the largest and far above
 * a dense page's JSON. An over-cap reply is recorded as a failed page with the
 * usage kept and the text dropped — truncating it would silently break the
 * offline re-scoring the capture exists for.
 */
export const RAW_REPLY_MAX_BYTES = 64 * 1024

export interface VisionRunOptions {
  root: string
  model: string
  /**
   * OCR-lab pages root (`<pagesDir>/<store>/images/<period>/<filename>`), or
   * null to read the committed sample paths (`benchmarks/samples/vision/…`).
   */
  pagesDir: string | null
  client: VisionClient
  /**
   * Reasoning budget sent with every page call. Unset = the field is absent
   * from the body (the provider's default budget), which is what every run
   * committed before `--reasoning` did.
   */
  reasoning?: ChatReasoning
  /** Monotonic-ish millisecond clock; injectable so tests are not timing-bound. */
  clock?: () => number
  /** Wall clock for the run header; injectable for deterministic tests. */
  now?: () => Date
}

function mimeTypeFor(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.webp':
      return 'image/webp'
    default:
      throw new BenchError(`vision: unsupported page image type "${filename}"`)
  }
}

function zeroUsage(): UsageRecord {
  return { promptTokens: 0, completionTokens: 0, cost: null }
}

function addRejects(into: RejectHistogram, from: RejectHistogram): void {
  for (const key of Object.keys(into) as (keyof RejectHistogram)[]) into[key] += from[key]
}

/**
 * The file one page's bytes are read from: the committed sample by default, or
 * the OCR lab's `<dir>/<store>/images/<period>/<filename>` when `--pages-dir`
 * overrides it.
 */
export function visionPageImagePath(
  root: string,
  page: VisionPageSample,
  pagesDir: string | null
): string {
  if (pagesDir === null) return path.join(root, page.path)
  return path.join(pagesDir, page.store, 'images', page.period, page.filename)
}

function missingPageMessage(
  filePath: string,
  page: VisionPageSample,
  pagesDir: string | null
): string {
  if (pagesDir === null) {
    return (
      `vision: the committed page ${page.path} is missing (${filePath}). The page bytes ARE ` +
      'the sample; restore it from git (' +
      `git checkout -- ${page.path}) instead of fetching it.`
    )
  }
  return (
    `vision: cannot read ${filePath}. That pages directory has no copy — fetch it with ` +
    `\`./scripts/ocr-lab.sh fetch --dest ${pagesDir} --pages 10\`, or drop --pages-dir to ` +
    `read the committed sample at ${VISION_PAGES_DIR}/.`
  )
}

/** Read + verify one page image; a missing/mismatched image fails before any call. */
function loadPageImage(
  root: string,
  page: VisionPageSample,
  pagesDir: string | null
): { bytes: Buffer; mimeType: string } {
  const filePath = visionPageImagePath(root, page, pagesDir)
  let bytes: Buffer
  try {
    bytes = readFileSync(filePath)
  } catch (error) {
    throw new BenchError(`${missingPageMessage(filePath, page, pagesDir)} (${errorMessage(error)})`)
  }
  if (bytes.byteLength !== page.bytes) {
    throw new BenchError(
      `vision: ${filePath} is ${bytes.byteLength} bytes but the frozen sample is ${page.bytes}; ` +
        'the file is truncated or was replaced. Restore the sample bytes and retry.'
    )
  }
  const digest = sha256(bytes)
  if (digest !== page.sha256) {
    throw new BenchError(
      `vision: ${filePath} sha256 ${digest} does not match the frozen sample ${page.sha256}; ` +
        'the file was modified. Restore the committed bytes (`git checkout -- ' +
        `${page.path}\`) or re-fetch the lab copy, then retry.`
    )
  }
  return { bytes, mimeType: mimeTypeFor(page.filename) }
}

/**
 * The offline preflight: verify every page the run would send, without a
 * client, a key or a request. `status` and `--dry-run` use this, so the
 * fresh-clone proof exercises the same check the paid run relies on.
 */
export function verifyVisionPages(
  root: string,
  pagesDir: string | null,
  pages: readonly VisionPageSample[]
): { pages: number; bytes: number; source: string } {
  let bytes = 0
  for (const page of pages) bytes += loadPageImage(root, page, pagesDir).bytes.byteLength
  return { pages: pages.length, bytes, source: pagesDir ?? VISION_PAGES_DIR }
}

/**
 * Run the frozen vision sample once for one model. Returns the run record; the
 * caller owns the write guard and the atomic write (see `assertAppendable`).
 * Throws without writing anything when every page failed.
 */
export async function runVision(options: VisionRunOptions): Promise<VisionRun> {
  const samples = loadSamples(options.root)
  const clock = options.clock ?? (() => performance.now())
  const startedAt = (options.now?.() ?? new Date()).toISOString()
  const generation = deterministicConfig()

  // Verify EVERY page before the first call: a stale/missing page must cost
  // zero credit, not fail after some pages were already paid for.
  const images = new Map(
    samples.pages.map((page) => [page.id, loadPageImage(options.root, page, options.pagesDir)])
  )

  const pages: VisionPageRun[] = []
  for (const page of samples.pages) {
    const image = images.get(page.id)!
    const started = clock()
    const identity = {
      id: page.id,
      store: page.store,
      period: page.period,
      filename: page.filename,
      sha256: page.sha256,
    }
    let pageRun: VisionPageRun
    try {
      const result = await Effect.runPromise(
        options.client.chat({
          model: options.model,
          text: getPrompt(page.store),
          image: { mimeType: image.mimeType, base64: Buffer.from(image.bytes).toString('base64') },
          temperature: generation.temperature,
          seed: generation.seed,
          ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
        })
      )
      const latencyMs = Math.max(0, Math.round(clock() - started))
      const usage: UsageRecord = { ...result.usage }

      const replyBytes = Buffer.byteLength(result.text, 'utf8')
      if (replyBytes > RAW_REPLY_MAX_BYTES) {
        // A paid reply too large to keep: count the call, fail the page and
        // drop the text (see RAW_REPLY_MAX_BYTES). Never write it to the store.
        pageRun = {
          ...identity,
          ok: false,
          error:
            `OpenRouter OCR reply is ${replyBytes} bytes, over the ` +
            `${RAW_REPLY_MAX_BYTES}-byte raw-reply cap`,
          parsedRows: 0,
          validRows: 0,
          validItems: [],
          invalidJson: false,
          rejects: emptyRejectHistogram(),
          usage,
          latencyMs,
          rawReply: null,
        }
      } else if (result.text.trim().length === 0) {
        // Same rule as the production path (`createOcr().ocrImage`): an empty
        // reply is a FAILED CALL, not a parse defect. Production meters the
        // usage BEFORE that check, so the call is paid for either way — keep
        // the usage and fail the page, exactly as a production run would.
        pageRun = {
          ...identity,
          ok: false,
          error: 'OpenRouter OCR returned empty response',
          parsedRows: 0,
          validRows: 0,
          validItems: [],
          invalidJson: false,
          rejects: emptyRejectHistogram(),
          usage,
          latencyMs,
          rawReply: '',
        }
      } else {
        const rejects = emptyRejectHistogram()
        const validItems: { name: string; price: number }[] = []
        let parsedRows = 0
        let invalidJson = false
        try {
          const rows = parseOcrJson(result.text)
          parsedRows = rows.length
          for (const row of rows) {
            const [valid, reason] = validateProduct(row, page.id)
            if (valid) validItems.push({ name: valid.name, price: valid.price })
            else bumpReject(rejects, reason!)
          }
        } catch {
          // A paid reply whose text carries no JSON array: counted as invalid
          // JSON, never as a reject (there are no rows to attribute).
          invalidJson = true
        }

        pageRun = {
          ...identity,
          ok: true,
          error: null,
          parsedRows,
          validRows: validItems.length,
          validItems,
          invalidJson,
          rejects,
          usage,
          latencyMs,
          rawReply: result.text,
        }
      }
    } catch (error) {
      pageRun = {
        ...identity,
        ok: false,
        error: sanitizeError(error),
        parsedRows: 0,
        validRows: 0,
        validItems: [],
        invalidJson: false,
        rejects: emptyRejectHistogram(),
        usage: zeroUsage(),
        latencyMs: Math.max(0, Math.round(clock() - started)),
        rawReply: null,
      }
    }
    pages.push(pageRun)
  }

  const rejects = emptyRejectHistogram()
  for (const page of pages) addRejects(rejects, page.rejects)
  const pagesOk = pages.filter((page) => page.ok).length
  if (pagesOk === 0) {
    throw new BenchError(
      `vision: every page failed for "${options.model}" (${pages[0]?.error ?? 'no pages'}); ` +
        'no run file written. Check OPEN_ROUTER_KEY and the model id, then retry.'
    )
  }

  return {
    // Schema 2: the only change is `rawReply` per page. A parser/prompt change
    // can be re-scored offline from the committed file without re-spending.
    schema: 2,
    task: 'vision',
    model: options.model,
    // The run identity: model + reasoning setting (a budget variant is its own file).
    modelSlug: runSlug(options.model, options.reasoning),
    samples: { version: samples.version, manifestHash: samples.manifestHash },
    prompt: { id: OCR_PROMPT_ID, hash: OCR_PROMPT_HASH },
    generation,
    // Only recorded when sent: a default run file stays byte-identical to the
    // runs committed before `--reasoning` existed.
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    pagesDir: options.pagesDir ?? VISION_PAGES_DIR,
    startedAt,
    finishedAt: (options.now?.() ?? new Date()).toISOString(),
    pages,
    totals: {
      pages: pages.length,
      pagesOk,
      parsedRows: pages.reduce((sum, page) => sum + page.parsedRows, 0),
      validRows: pages.reduce((sum, page) => sum + page.validRows, 0),
      invalidJson: pages.filter((page) => page.invalidJson).length,
      bannerRows: rejects.banner_like,
      rejects,
      usage: usageTotals(pages.map((page) => page.usage)),
      latencyMs: latencyTotals(pages.map((page) => page.latencyMs)),
    },
  }
}
