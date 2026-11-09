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
// Images are read from a local directory the lab `fetch` populated at run time;
// each image is verified against the frozen sha256 before it is sent. No image
// bytes and no vectors are ever written to a run file.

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
import { BenchError, errorMessage, loadSamples, modelSlug, sanitizeError, sha256 } from './store.js'
import { latencyTotals, usageTotals } from './text.js'
import type { UsageRecord, VisionPageRun, VisionPageSample, VisionRun } from './types.js'

/** One HTTP attempt per page: the ladder/chain stays out of the measurement. */
export const VISION_ATTEMPTS_PER_PAGE = 1

export interface VisionRunOptions {
  root: string
  model: string
  /** Local pages root: `<pagesDir>/<store>/images/<period>/<filename>`. */
  pagesDir: string
  client: VisionClient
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

/** Read + verify one page image; a missing/mismatched image fails before any call. */
function loadPageImage(
  pagesDir: string,
  page: VisionPageSample
): { bytes: Uint8Array; mimeType: string } {
  const filePath = path.join(pagesDir, page.store, 'images', page.period, page.filename)
  let bytes: Buffer
  try {
    bytes = readFileSync(filePath)
  } catch (error) {
    throw new BenchError(
      `vision: cannot read ${filePath} (${errorMessage(error)}). Pages are never committed — ` +
        'fetch them at run time with `./scripts/ocr-lab.sh fetch --dest ' +
        `${pagesDir} --pages 10\`.`
    )
  }
  const digest = sha256(bytes)
  if (digest !== page.sha256) {
    throw new BenchError(
      `vision: ${filePath} sha256 ${digest} does not match the frozen sample ${page.sha256}; ` +
        'the local copy is stale or was modified. Re-fetch the pages via the lab and retry.'
    )
  }
  return { bytes, mimeType: mimeTypeFor(page.filename) }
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

  // Verify EVERY local image before the first call: a stale/missing page must
  // cost zero credit, not fail after some pages were already paid for.
  const images = new Map(
    samples.pages.map((page) => [page.id, loadPageImage(options.pagesDir, page)])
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
        })
      )
      const latencyMs = Math.max(0, Math.round(clock() - started))
      const usage: UsageRecord = { ...result.usage }

      if (result.text.trim().length === 0) {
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
    schema: 1,
    task: 'vision',
    model: options.model,
    modelSlug: modelSlug(options.model),
    samples: { version: samples.version, manifestHash: samples.manifestHash },
    prompt: { id: OCR_PROMPT_ID, hash: OCR_PROMPT_HASH },
    generation,
    pagesDir: options.pagesDir,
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
