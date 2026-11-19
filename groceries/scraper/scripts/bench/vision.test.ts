// Vision task tests: the production prompt/parser/validator are imported, the
// OpenRouter wire body is asserted against a fake fetch (data URL, temperature
// 0, seed 42, no retyped prompt), and usage/parse defects are counted. Fake
// transport only — no live call, no key beyond a placeholder.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import { deterministicConfig } from '../../src/ocr/generation.js'
import {
  getPrompt,
  OCR_PROMPT_HASH,
  OCR_PROMPT_ID,
  type VisionClient,
} from '../../src/ocr/vision.js'
import { createOpenRouterClient, OpenRouterError } from '../../src/util/openrouter.js'
import { RAW_REPLY_MAX_BYTES, runVision } from './vision.js'
import {
  DEFAULT_ENTRIES,
  DEFAULT_ITEMS,
  DEFAULT_PAGES,
  makeRepo,
  type PageFixture,
} from './test-helpers.js'

const MODEL = 'google/gemini-3.8-flash'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function chatBody(content: string, cost: number | null = 0.000123): unknown {
  return {
    model: MODEL,
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1200, completion_tokens: 340, ...(cost === null ? {} : { cost }) },
  }
}

const VALID_ROW = { name: 'Sabun Lifebuoy 85 g', price: 6500, priceText: 'Rp 6.500' }
const BANNER_ROW = { name: 'All Variant', price: 1000 }
const MISMATCH_ROW = { name: 'Sabun Wangi 100 g', price: 5000, priceText: 'Rp 6.500' }

function captureRequest(): {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  bodies: unknown[]
} {
  const bodies: unknown[] = []
  return {
    bodies,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return jsonResponse(chatBody(JSON.stringify([VALID_ROW, BANNER_ROW, MISMATCH_ROW])))
    },
  }
}

function fixedNow(): Date {
  return new Date('2026-01-01T00:00:00.000Z')
}

describe('runVision request shape', () => {
  it('sends the production prompt, data URL, temperature 0 and seed 42', async () => {
    const pages: PageFixture[] = [
      {
        id: 'p01',
        store: 'hypermart',
        period: '20260101',
        filename: 'hyper.jpg',
        bytes: new TextEncoder().encode('hyper-image-bytes'),
      },
      {
        id: 'p02',
        store: 'yogya',
        period: '20260101',
        filename: 'yogya.png',
        bytes: new TextEncoder().encode('yogya-image-bytes'),
      },
    ]
    const repo = makeRepo({ pages, entries: DEFAULT_ENTRIES, items: DEFAULT_ITEMS })
    try {
      const capture = captureRequest()
      const client = createOpenRouterClient({
        apiKey: 'test-key',
        fetch: capture.fetch,
        retries: 0,
      })
      let tick = 0
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => (tick += 5),
      })

      expect(capture.bodies).toHaveLength(2)
      const first = capture.bodies[0] as {
        model: string
        temperature: number
        seed: number
        max_tokens?: number
        messages: {
          role: string
          content: { type: string; text?: string; image_url?: { url: string } }[]
        }[]
      }
      expect(first.model).toBe(MODEL)
      expect(first.temperature).toBe(0)
      expect(first.seed).toBe(42)
      expect(first.max_tokens).toBeUndefined()
      expect(first.messages[0]!.role).toBe('user')
      expect(first.messages[0]!.content[0]!.type).toBe('text')
      // The prompt is IMPORTED, never retyped: identity + byte equality.
      expect(first.messages[0]!.content[0]!.text).toBe(getPrompt('hypermart'))
      expect(first.messages[0]!.content[1]!.type).toBe('image_url')
      const firstUrl = first.messages[0]!.content[1]!.image_url!.url
      expect(firstUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
      expect(Buffer.from(firstUrl.split(',')[1]!, 'base64').toString()).toBe('hyper-image-bytes')

      const second = capture.bodies[1] as {
        messages: { content: { type: string; text?: string; image_url?: { url: string } }[] }[]
      }
      expect(second.messages[0]!.content[0]!.text).toBe(getPrompt('yogya'))
      expect(
        second.messages[0]!.content[1]!.image_url!.url.startsWith('data:image/png;base64,')
      ).toBe(true)

      expect(run.generation).toEqual(deterministicConfig())
      expect(run.prompt).toEqual({ id: OCR_PROMPT_ID, hash: OCR_PROMPT_HASH })
      expect(run.modelSlug).toBe('google-gemini-3-8-flash')
      // No reasoning budget asked for = no reasoning key sent or recorded.
      expect('reasoning' in first).toBe(false)
      expect(run.reasoning).toBeUndefined()
    } finally {
      repo.cleanup()
    }
  })

  it('pins the default page body to the pre-reasoning bytes', async () => {
    // The vision run replays the production OCR path: its request body must be
    // exactly what the transport sent before `reasoning` existed. The digest is
    // this fixture's own image, so it is not the openrouter.test.ts one; that
    // suite diffs the base-vs-head bytes for the shared shapes.
    const repo = makeRepo({
      pages: [DEFAULT_PAGES[0]!],
      entries: DEFAULT_ENTRIES,
      items: DEFAULT_ITEMS,
    })
    try {
      const raws: string[] = []
      const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
        raws.push(String(init?.body))
        return jsonResponse(chatBody(JSON.stringify([VALID_ROW])))
      }
      const client = createOpenRouterClient({ apiKey: 'test-key', fetch, retries: 0 })
      await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      expect(raws).toHaveLength(1)
      const body = JSON.parse(raws[0]!) as Record<string, unknown>
      expect('reasoning' in body).toBe(false)
      // Pinned from the bench's request BEFORE reasoning existed: the prompt is
      // IMPORTED, never retyped, so this digest covers prompt + data URL +
      // temperature + seed in one assertion. A deliberate prompt edit (issue
      // #627 part 2: the memberPrice field; OCR QA 2026-11-18 rec 2 / C-1:
      // HiCard joins the badge vocabulary, issue #160) moves the digest with
      // it — the same tripwire role as OCR_PROMPT_HASH's literal in the
      // scraper suite.
      expect(createHash('sha256').update(raws[0]!).digest('hex')).toBe(
        '20aaf4f42af44ac0b4b4543cdaf132200030e6958579273901ecc73ac852acdb'
      )
    } finally {
      repo.cleanup()
    }
  })

  it('sends and records the reasoning budget on every page', async () => {
    const repo = makeRepo()
    try {
      const raw: string[] = []
      const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
        raw.push(String(init?.body))
        return jsonResponse(chatBody(JSON.stringify([VALID_ROW])))
      }
      const client = createOpenRouterClient({ apiKey: 'test-key', fetch, retries: 0 })
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        reasoning: { max_tokens: 0 },
        now: fixedNow,
        clock: () => 0,
      })
      expect(raw).toHaveLength(2)
      for (const body of raw) {
        expect((JSON.parse(body) as Record<string, unknown>).reasoning).toEqual({ max_tokens: 0 })
      }
      expect(run.reasoning).toEqual({ max_tokens: 0 })
      // A budget variant is its own run file identity, not an overwrite.
      expect(run.modelSlug).toBe('google-gemini-3-8-flash-reasoning-off')

      const effort = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        reasoning: { effort: 'low' },
        now: fixedNow,
        clock: () => 0,
      })
      expect(effort.reasoning).toEqual({ effort: 'low' })
      expect(effort.modelSlug).toBe('google-gemini-3-8-flash-reasoning-low')
      expect(raw[2]).toContain('"reasoning":{"effort":"low"}')
    } finally {
      repo.cleanup()
    }
  })

  it('parses through the production parser and validator: valid, banner, price-mismatch', async () => {
    const repo = makeRepo()
    try {
      const capture = captureRequest()
      const client = createOpenRouterClient({
        apiKey: 'test-key',
        fetch: capture.fetch,
        retries: 0,
      })
      let tick = 0
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => (tick += 5),
      })

      const page = run.pages[0]!
      expect(page.ok).toBe(true)
      expect(page.invalidJson).toBe(false)
      expect(page.parsedRows).toBe(3)
      expect(page.validRows).toBe(1)
      expect(page.validItems).toEqual([{ name: 'Sabun Lifebuoy 85 g', price: 6500 }])
      expect(page.rejects.banner_like).toBe(1)
      expect(page.rejects.price_text_mismatch).toBe(1)
      expect(page.usage).toEqual({ promptTokens: 1200, completionTokens: 340, cost: 0.000123 })
      expect(page.latencyMs).toBe(5)

      expect(run.totals.validRows).toBe(2)
      expect(run.totals.bannerRows).toBe(2)
      expect(run.totals.usage.cost).toBeCloseTo(0.000246, 10)
      expect(run.totals.usage.costMissing).toBe(0)
      expect(run.totals.latencyMs).toEqual({ p50: 5, max: 5 })
      expect(run.totals.pagesOk).toBe(2)
    } finally {
      repo.cleanup()
    }
  })
})

describe('runVision failure accounting', () => {
  it('counts an unparseable paid reply as invalidJson, not as a reject', async () => {
    const repo = makeRepo()
    try {
      const bodies: string[] = []
      const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
        bodies.push(String(init?.body))
        const content =
          bodies.length === 1 ? 'I could not read this page.' : JSON.stringify([VALID_ROW])
        return jsonResponse(chatBody(content, 0.0005))
      }
      const client = createOpenRouterClient({ apiKey: 'test-key', fetch, retries: 0 })
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      expect(run.pages[0]!.invalidJson).toBe(true)
      expect(run.pages[0]!.rawReply).toBe('I could not read this page.')
      expect(run.pages[0]!.parsedRows).toBe(0)
      expect(run.pages[0]!.rejects).toEqual({
        name_too_short: 0,
        price_missing: 0,
        price_invalid: 0,
        banner_like: 0,
        price_text_mismatch: 0,
        // Issue #25: the plugin-level bucket, 0-present on pre-#25 samples.
        bblm_tier_pricing: 0,
        // QA-04/QA-01 price-semantics buckets (2026-11-18 OCR QA, #160),
        // 0-present on pre-QA samples like the plugin bucket above.
        member_pair_missing: 0,
        price_date_mismatch: 0,
        // QA-05 (2026-11-18, #188): the recall-accounting bucket, 0 on bench
        // pages.
        tile_unextracted: 0,
        other: 0,
      })
      // The call was paid for, so its usage still counts.
      expect(run.pages[0]!.usage.cost).toBe(0.0005)
      expect(run.totals.invalidJson).toBe(1)
      expect(run.totals.pagesOk).toBe(2)
    } finally {
      repo.cleanup()
    }
  })

  it('records a typed call failure without inventing usage', async () => {
    const repo = makeRepo()
    try {
      let calls = 0
      const client: VisionClient = {
        chat: () => {
          calls += 1
          if (calls === 1) {
            return Effect.fail(
              new OpenRouterError({ message: 'HTTP 429: slow down', status: 429, retryable: true })
            )
          }
          return Effect.succeed({
            text: JSON.stringify([VALID_ROW]),
            model: MODEL,
            finishReason: 'stop',
            usage: { promptTokens: 10, completionTokens: 5, cost: 0.0001 },
          })
        },
      }
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      expect(run.pages[0]!.ok).toBe(false)
      expect(run.pages[0]!.error).toMatch(/HTTP 429/)
      expect(run.pages[0]!.usage).toEqual({ promptTokens: 0, completionTokens: 0, cost: null })
      expect(run.pages[0]!.invalidJson).toBe(false)
      expect(run.pages[0]!.rawReply).toBeNull()
      expect(run.totals.pagesOk).toBe(1)
      expect(run.totals.usage.cost).toBe(0.0001)
      expect(run.totals.usage.costMissing).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses to write anything when every page failed', async () => {
    const repo = makeRepo()
    try {
      const client: VisionClient = {
        chat: () =>
          Effect.fail(
            new OpenRouterError({ message: 'OPEN_ROUTER_KEY not set', retryable: false })
          ),
      }
      await expect(
        runVision({
          root: repo.root,
          model: MODEL,
          pagesDir: repo.pagesDir,
          client,
          now: fixedNow,
          clock: () => 0,
        })
      ).rejects.toThrow(/every page failed/)
    } finally {
      repo.cleanup()
    }
  })

  it('records an empty reply as a failed call, as production does', async () => {
    const repo = makeRepo()
    try {
      const bodies: string[] = []
      const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
        bodies.push(String(init?.body))
        // Page 1: a paid reply with no text at all. Page 2: a normal reply, so
        // the run is not "every page failed".
        const content = bodies.length === 1 ? '' : JSON.stringify([VALID_ROW])
        return jsonResponse(chatBody(content, 0.0007))
      }
      const client = createOpenRouterClient({ apiKey: 'test-key', fetch, retries: 0 })
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      // Production (`createOcr().ocrImage`) raises OcrError for empty text, so
      // this is a FAILED CALL — not a successful call with unparseable JSON.
      expect(run.pages[0]!.ok).toBe(false)
      expect(run.pages[0]!.error).toMatch(/empty response/)
      expect(run.pages[0]!.rawReply).toBe('')
      expect(run.pages[0]!.invalidJson).toBe(false)
      expect(run.totals.pagesOk).toBe(1)
      expect(run.totals.invalidJson).toBe(0)
      // The call was still billable: production meters usage before the check.
      expect(run.pages[0]!.usage.cost).toBe(0.0007)
      expect(run.totals.usage.cost).toBeCloseTo(0.0007 + 0.0007, 10)
      expect(run.totals.usage.costMissing).toBe(0)
    } finally {
      repo.cleanup()
    }
  })

  it('drops a reply over the raw-reply cap instead of committing it', async () => {
    const repo = makeRepo()
    try {
      let calls = 0
      const client: VisionClient = {
        chat: () => {
          calls += 1
          // Page 1: a pathological reply over the store's ceiling. Page 2: a
          // normal reply, so the run is not "every page failed".
          const text =
            calls === 1 ? 'x'.repeat(RAW_REPLY_MAX_BYTES + 1) : JSON.stringify([VALID_ROW])
          return Effect.succeed({
            text,
            model: MODEL,
            finishReason: 'stop',
            usage: { promptTokens: 10, completionTokens: 5, cost: 0.0002 },
          })
        },
      }
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: repo.pagesDir,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      expect(run.pages[0]!.ok).toBe(false)
      expect(run.pages[0]!.error).toMatch(/over the 65536-byte raw-reply cap/)
      // Not stored, and not silently truncated: a truncated reply cannot be
      // re-scored, so the page is a recorded failure instead.
      expect(run.pages[0]!.rawReply).toBeNull()
      expect(run.pages[0]!.usage.cost).toBe(0.0002)
      expect(run.pages[0]!.invalidJson).toBe(false)
      expect(run.pages[1]!.rawReply).toBe(JSON.stringify([VALID_ROW]))
      expect(run.totals.pagesOk).toBe(1)
      expect(JSON.stringify(run).length).toBeLessThan(RAW_REPLY_MAX_BYTES)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a stale local image before making any call', async () => {
    const repo = makeRepo()
    try {
      // Tamper the SECOND page on purpose: every image is hashed before the
      // first call, so a stale page must cost nothing even when a good page
      // comes before it. (Tampering page 1 would also pass for a lazy loader
      // that verifies each page just before sending it.)
      const page = repo.samples.pages[1]!
      const filePath = path.join(repo.pagesDir, page.store, 'images', page.period, page.filename)
      // Flip ONE byte: same length, so the SHA-256 check (not the cheap size
      // check) is what refuses it — exactly the drift this guard exists for.
      const bytes = readFileSync(filePath)
      bytes[0] = bytes[0]! ^ 0xff
      writeFileSync(filePath, bytes)

      let called = false
      const client: VisionClient = {
        chat: () => {
          called = true
          return Effect.succeed({
            text: '[]',
            model: MODEL,
            finishReason: 'stop',
            usage: { promptTokens: 1, completionTokens: 1, cost: null },
          })
        },
      }
      await expect(
        runVision({
          root: repo.root,
          model: MODEL,
          pagesDir: repo.pagesDir,
          client,
          now: fixedNow,
          clock: () => 0,
        })
      ).rejects.toThrow(/does not match the frozen sample/)
      expect(called).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('explains the lab fetch step when a page is missing', async () => {
    const repo = makeRepo()
    try {
      const page = repo.samples.pages[0]!
      const filePath = path.join(repo.pagesDir, page.store, 'images', page.period, page.filename)
      unlinkSync(filePath)
      expect(existsSync(filePath)).toBe(false)
      const client: VisionClient = {
        chat: () =>
          Effect.fail(new OpenRouterError({ message: 'must not be called', retryable: false })),
      }
      await expect(
        runVision({
          root: repo.root,
          model: MODEL,
          pagesDir: repo.pagesDir,
          client,
          now: fixedNow,
          clock: () => 0,
        })
      ).rejects.toThrow(/ocr-lab\.sh fetch --dest/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('committed pages', () => {
  it('reads the committed sample with no --pages-dir, no lab fetch and no network', async () => {
    const repo = makeRepo()
    try {
      // Delete the lab-shaped tree: only the committed copy under
      // benchmarks/samples/vision/ remains. A default run must still work,
      // which is what makes a fresh clone reproducible.
      rmSync(repo.pagesDir, { recursive: true, force: true })
      const sent: string[] = []
      const client: VisionClient = {
        chat: (input) => {
          if (input.image === undefined) throw new Error('vision request carried no image')
          sent.push(Buffer.from(input.image.base64, 'base64').toString())
          return Effect.succeed({
            text: JSON.stringify([VALID_ROW]),
            model: MODEL,
            finishReason: 'stop',
            usage: { promptTokens: 1, completionTokens: 1, cost: null },
          })
        },
      }
      const run = await runVision({
        root: repo.root,
        model: MODEL,
        pagesDir: null,
        client,
        now: fixedNow,
        clock: () => 0,
      })
      expect(run.schema).toBe(2)
      expect(run.pagesDir).toBe('benchmarks/samples/vision')
      expect(sent).toEqual(['fake-jpeg-page-a', 'fake-png-page-b'])
      expect(run.pages.map((page) => page.rawReply)).toEqual([
        JSON.stringify([VALID_ROW]),
        JSON.stringify([VALID_ROW]),
      ])
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a committed page corrupted by ONE byte, before any call', async () => {
    const repo = makeRepo()
    try {
      // Flip a byte in the committed copy only; the lab copy stays valid. A
      // run that wrongly read the lab cache would still succeed, so the
      // refusal proves the default resolution reads the committed sample.
      const page = repo.samples.pages[1]!
      const filePath = path.join(repo.root, ...page.path.split('/'))
      const bytes = readFileSync(filePath)
      bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0xff
      writeFileSync(filePath, bytes)

      let called = false
      const client: VisionClient = {
        chat: () => {
          called = true
          return Effect.succeed({
            text: '[]',
            model: MODEL,
            finishReason: 'stop',
            usage: { promptTokens: 1, completionTokens: 1, cost: null },
          })
        },
      }
      await expect(
        runVision({
          root: repo.root,
          model: MODEL,
          pagesDir: null,
          client,
          now: fixedNow,
          clock: () => 0,
        })
      ).rejects.toThrow(/does not match the frozen sample/)
      expect(called).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('names the git restore step when a committed page is missing', async () => {
    const repo = makeRepo()
    try {
      const page = repo.samples.pages[0]!
      unlinkSync(path.join(repo.root, ...page.path.split('/')))
      const client: VisionClient = {
        chat: () =>
          Effect.fail(new OpenRouterError({ message: 'must not be called', retryable: false })),
      }
      await expect(
        runVision({
          root: repo.root,
          model: MODEL,
          pagesDir: null,
          client,
          now: fixedNow,
          clock: () => 0,
        })
      ).rejects.toThrow(/restore it from git \(git checkout -- benchmarks\/samples\/vision/)
    } finally {
      repo.cleanup()
    }
  })
})
