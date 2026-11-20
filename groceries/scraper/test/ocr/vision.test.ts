// Gemini OCR client tests — the SDK client is injected, so no network.
// ocrImage is an Effect — driven through Effect.runPromise.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  createOcr,
  ENUMERATE_RULES,
  getPrompt,
  OCR_PROMPT_HASH,
  OCR_PROMPT_ID,
  VisionModelError,
} from '../../src/ocr/vision.js'
import type { RawOcrItem } from '../../src/ocr/parse.js'
import { OpenRouterError } from '../../src/util/openrouter.js'
import { fakeChatClient } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Verbatim Gemini output saved by haqita for the superindo katalog fixture —
// wrapped in the markdown fence the model actually emits.
const sampleItems: RawOcrItem[] = JSON.parse(
  readFileSync(path.join(__dirname, '../fixtures/superindo/gemini-sample-response.json'), 'utf8')
)

describe('getPrompt', () => {
  it('uses the store-specific intro', () => {
    expect(getPrompt('superindo')).toContain('Superindo supermarket brochure image')
    expect(getPrompt('lotte-mart')).toContain('Lotte Mart supermarket brochure image')
  })

  it('throws for stores without a registered prompt instead of falling back', () => {
    expect(() => getPrompt('unknown-store')).toThrow('No OCR prompt registered')
  })

  it('carries the load-bearing JSON rules verbatim', () => {
    const prompt = getPrompt('superindo')
    expect(prompt).toContain('Return ONLY a valid JSON array')
    expect(prompt).toContain('"Rp 8.500" → 8500')
    expect(prompt).toContain('Extract EVERY product visible, including small items.')
  })

  it('carries the priceText grounding field and its consistency rule (verdict §5.2)', () => {
    const prompt = getPrompt('superindo')
    expect(prompt).toContain('"priceText": "the printed Rupiah string exactly as printed')
    expect(prompt).toContain(
      '"price" MUST equal that string parsed as Indonesian rupiah (8.500 → 8500)'
    )
    // A self-inconsistent row is not published, not "reviewed later".
    expect(prompt).toContain('If they disagree, the extraction is wrong: omit the item.')
  })

  it('records the member/app price in its own memberPrice field (issue #627 part 2)', () => {
    const prompt = getPrompt('superindo')
    expect(prompt).toContain('The shelf price is the NON-member price.')
    expect(prompt).toContain('OVO')
    expect(prompt).toContain('"harga member"')
    // Both printed → shelf price wins; only a member price → no invented shelf.
    expect(prompt).toContain('When a tile prints both a shelf price and a member/app price')
    expect(prompt).toContain('do not invent a shelf price')
    // The deliberate replacement of the verdict's "record it in NO field"
    // rule: the contract now carries an additive optional memberPrice
    // (Worker-first), so the number rides there — still never in the
    // published promo/original fields.
    expect(prompt).toContain('"memberPrice": <integer in IDR')
    expect(prompt).toContain(
      '"memberPrice" is the member/app price (integer in IDR, same rule as "price")'
    )
    expect(prompt).toContain(
      'do NOT put the member/app price in "promo", "originalPrice" or "price"'
    )
    expect(prompt).toContain('set "memberPrice" to null')
    expect(prompt).not.toContain('belongs in "promo"')
    // The shelf price is the grounding quote when both are printed.
    expect(prompt).toContain('"priceText" MUST quote the shelf price string')
  })

  it('does NOT adopt the candidate prompt\'s priceQty or "package size only" unit rule', () => {
    // The verdict rejected the candidate's priceQty as a verified wrong claim
    // (Rp 27.900/pc stored as covering 2) and its unit wording as a confirmed
    // regression (nine printed Pack/Pcs/Ekor units came back null). Both must
    // stay out of the shipping prompt.
    const prompt = getPrompt('superindo')
    expect(prompt).not.toContain('priceQty')
    expect(prompt).not.toContain('printed package size only')
    // The existing unit wording is load-bearing and stays verbatim.
    expect(prompt).toContain(
      "\"unit\": \"size as shown (e.g. '85 g', '1.5 L', '6 x 45 ml'), else null\""
    )
  })
})

function stubClient(responseText: string, onError?: (calls: number) => Error | null) {
  const fake = fakeChatClient((_request, call) => {
    const error = onError?.(call)
    if (error) throw error
    return responseText
  })
  return {
    client: fake,
    calls: () => fake.calls.length,
    lastArgs: () => fake.calls[fake.calls.length - 1],
  }
}

describe('createOcr', () => {
  it('sends prompt + base64 image to the configured model and parses items', async () => {
    const { client, calls, lastArgs } = stubClient(
      '```json\n' + JSON.stringify(sampleItems) + '\n```'
    )
    const ocr = createOcr({ model: 'gemini-3.5-flash', storeSlug: 'superindo', client })
    const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    const items = await Effect.runPromise(ocr.ocrImage(imageBytes))

    expect(calls()).toBe(1)
    expect(lastArgs()!.model).toBe('gemini-3.5-flash')
    expect(lastArgs()!.text).toContain('Superindo supermarket brochure image')
    expect(lastArgs()!.image!.base64).toBe(Buffer.from(imageBytes).toString('base64'))
    expect(lastArgs()!.image!.mimeType).toBe('image/jpeg')
    expect(items).toEqual(sampleItems)
  })

  it('declares the caller-provided mimeType (PNG pages are not jpeg)', async () => {
    const { client, lastArgs } = stubClient('[]')
    const ocr = createOcr({ model: 'gemini-3.5-flash', storeSlug: 'superindo', client })
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await Effect.runPromise(ocr.ocrImage(pngBytes, 'image/png'))
    expect(lastArgs()!.image!.mimeType).toBe('image/png')
  })

  it('reports provider usage for every billable page (owner usage accounting)', async () => {
    const usages: number[] = []
    const fake = fakeChatClient(() => ({
      text: '[]',
      usage: { promptTokens: 1500, completionTokens: 40, cost: 0.0012 },
    }))
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client: fake,
      onUsage: (usage) => usages.push(usage.cost ?? -1),
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(usages).toEqual([0.0012])
  })

  it('meters an empty reply — the call was paid for either way', async () => {
    const usages: number[] = []
    const fake = fakeChatClient(() => ({
      text: '',
      usage: { promptTokens: 900, completionTokens: 12, cost: 0.0009 },
    }))
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client: fake,
      onUsage: (usage) => usages.push(usage.promptTokens),
    })
    await expect(Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))).rejects.toThrow(
      'empty response'
    )
    expect(usages).toEqual([900])
  })

  it('retries transient errors with the quota-aware policy', async () => {
    let failures = 0
    const { client, calls } = stubClient(JSON.stringify(sampleItems), (attempt) => {
      if (attempt === 1) {
        failures++
        return new Error('500 backend error')
      }
      return null
    })
    const ocr = createOcr({
      model: 'gemini-3.5-flash',
      storeSlug: 'superindo',
      client,
      sleep: async () => {},
    })
    const items = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(failures).toBe(1)
    expect(calls()).toBe(2)
    expect(items).toEqual(sampleItems)
  })

  it('stops immediately on daily quota exhaustion', async () => {
    const { client, calls } = stubClient(
      '[]',
      () => new Error('429 Quota exceeded for GenerateRequests per day')
    )
    const ocr = createOcr({
      model: 'gemini-3.5-flash',
      storeSlug: 'superindo',
      client,
      sleep: async () => {},
    })
    await expect(Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))).rejects.toThrow(
      /Daily quota exhausted/
    )
    expect(calls()).toBe(1)
  })

  it('fails on empty responses', async () => {
    const { client } = stubClient('')
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client,
      sleep: async () => {},
    })
    await expect(Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))).rejects.toThrow(
      'empty response'
    )
  })

  it('names a truncated reply as truncation, not as broken JSON', async () => {
    // The provider stops mid-array at its token budget: the text is invalid
    // JSON, and the old path reported it as a parse failure with no hint that
    // the call was cut. The truncation must win the classification.
    const usages: number[] = []
    const client = fakeChatClient(() => ({
      text: '[{"name": "SunCo Minyak Goreng Pouch 2 L", "pri',
      finishReason: 'length',
      usage: { promptTokens: 1600, completionTokens: 32768, cost: 0.006 },
    }))
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client,
      onUsage: (usage) => usages.push(usage.completionTokens),
    })
    const error = await Effect.runPromise(Effect.flip(ocr.ocrImage(new Uint8Array(4))))
    expect(error._tag).toBe('OcrError')
    expect(error.message).toBe(
      'OpenRouter OCR reply truncated (finish_reason=length after 32768 completion tokens)'
    )
    // Metered before the classification: the truncated call was paid for.
    expect(usages).toEqual([32768])
  })

  it('names a truncated empty reply as truncation, not as an empty response', async () => {
    // The measured shape (benchmarks/probes/2026-11-17-ling-reasoning-off-length.json):
    // a reasoning model spends its whole budget and returns no content.
    const client = fakeChatClient(() => ({
      text: '',
      finishReason: 'length',
      usage: { promptTokens: 1636, completionTokens: 32768, cost: 0.0059964 },
    }))
    const ocr = createOcr({ model: 'm', storeSlug: 'superindo', client })
    await expect(Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))).rejects.toThrow(
      'reply truncated (finish_reason=length after 32768 completion tokens)'
    )
  })

  it('constructs without a key and only requires it on the first OCR call', async () => {
    const previous = process.env.OPEN_ROUTER_KEY
    delete process.env.OPEN_ROUTER_KEY
    try {
      // No failure yet — a run with zero new images never makes an OCR call.
      const ocr = createOcr({ model: 'm', storeSlug: 'superindo' })
      await expect(Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))).rejects.toThrow(
        'OPEN_ROUTER_KEY not set'
      )
    } finally {
      if (previous !== undefined) process.env.OPEN_ROUTER_KEY = previous
    }
  })

  it('logs retry waits when a logger is provided', async () => {
    const log = vi.fn()
    const client = fakeChatClient((_request, attempt) => {
      if (attempt === 1) throw new Error('429 RESOURCE_EXHAUSTED: retry in 30s')
      return '[]'
    })
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client,
      sleep: async () => {},
      log,
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Rate limit hit'))
  })
})

// One vision model, fail closed — the retired chain's replacement (issue
// #347's chain is gone; every call is paid and a lite rung measured 76.4%
// name coverage against 98.6% for the 3.6 rung on the committed sample).
// A retryable provider error is retried ON THE SAME ID with backoff; a spent
// ladder is the typed `VisionModelError` that rides per-store isolation.

describe('createOcr — one model, no fallback', () => {
  const DAILY_429 = () =>
    new Error(
      '429 You have exhausted your daily quota. QuotaID: GenerateRequestsPerDayPerProjectPerModel-FreeTier'
    )

  function recordingClient(
    respond: (
      request: { model: string },
      call: number
    ) => { text: string } | Error | OpenRouterError
  ): {
    client: ReturnType<typeof fakeChatClient>
    calls: { model: string }[]
  } {
    const fake = fakeChatClient((request, call) => {
      const result = respond({ model: request.model }, call)
      if (result instanceof Error) throw result
      return result.text
    })
    return { client: fake, calls: fake.calls }
  }

  it('retries a transient 429 on the SAME id and succeeds — one page, no fallback', async () => {
    const { client, calls } = recordingClient((_request, call) =>
      call <= 2
        ? new Error('429 RESOURCE_EXHAUSTED: retry in 30s')
        : { text: JSON.stringify(sampleItems) }
    )
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client,
      retries: 2,
      sleep: async () => {},
    })
    const items = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(items).toEqual(sampleItems)
    // Three attempts, all on the one configured id: the ladder retries the
    // same model, it never reaches for another.
    expect(calls.map((call) => call.model)).toEqual([
      'google/gemini-3.8-flash',
      'google/gemini-3.8-flash',
      'google/gemini-3.8-flash',
    ])
  })

  it('a spent ladder surfaces as the typed VisionModelError naming the id — no other model is tried', async () => {
    const { client, calls } = recordingClient(() => DAILY_429())
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client,
      retries: 2,
      sleep: async () => {},
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    expect(error._tag).toBe('VisionModelError')
    expect((error as VisionModelError).model).toBe('google/gemini-3.8-flash')
    expect(error.message).toContain('no fallback, fail closed')
    expect(error.message).toContain('google/gemini-3.8-flash')
    // Daily quota never retries (a spent cap cannot heal in a backoff), and
    // there is no second rung to try: exactly one call, on the one id.
    expect(calls.map((call) => call.model)).toEqual(['google/gemini-3.8-flash'])
  })

  it('fails fast on a model-fatal 404 — a dead id never burns the ladder', async () => {
    const MODEL_GONE_404 =
      '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash …","status":"NOT_FOUND"}}'
    const { client, calls } = recordingClient(() => new Error(MODEL_GONE_404))
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client,
      retries: 2,
      sleep: async () => {},
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    // Fatal means ONE call: a dead id never burns the ladder.
    expect(calls).toHaveLength(1)
  })

  it('retries a per-attempt timeout on the SAME id — a transport failure is transient', async () => {
    // The shape the OpenRouter client produces for an exhausted attempt
    // (`failure()`: retryable, no status). A timeout must not be classified
    // fatal: one attempt would silently drop a paid page from the night.
    const TIMEOUT = () =>
      new OpenRouterError({
        message: 'OpenRouter chat timed out after 120000ms',
        retryable: true,
      })
    const { client, calls } = recordingClient(() => TIMEOUT())
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client,
      retries: 2,
      sleep: async () => {},
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    expect(error.message).toContain('timed out')
    expect(calls.map((call) => call.model)).toEqual([
      'google/gemini-3.8-flash',
      'google/gemini-3.8-flash',
      'google/gemini-3.8-flash',
    ])
  })
})

// Issue #190 (nightly 2026-11-19): one transient vision timeout — a body read
// the per-attempt abort cut off — used to reach the OCR ladder marked fatal
// ("response was not valid JSON: The operation timed out.") and failed the
// whole superindo store-day at one attempt. The fix classifies that shape as
// the transport failure it is, so the ladder absorbs it: timeout-then-success
// publishes, a persistent timeout still fails closed EXACTLY as today (typed
// VisionModelError, per-store isolation unchanged), and auth/quota/validation
// errors never spend an attempt. Every retried page logs a typed,
// store-prefixed warning; the waits stay the ladder's short 1s→2s bounds.
describe('createOcr — vision timeout retry (issue #190)', () => {
  // The shape the OpenRouter client emits for a timed-out body read since the
  // issue #190 fix (retryable: true — was "not valid JSON: The operation
  // timed out." with retryable: false).
  const BODY_READ_TIMEOUT = () =>
    new OpenRouterError({
      message: 'OpenRouter chat response body read timed out after 180000ms',
      retryable: true,
    })

  it('a timeout-then-success page retries and publishes', async () => {
    const fake = fakeChatClient((_request, call) => {
      if (call === 1) throw BODY_READ_TIMEOUT()
      return JSON.stringify(sampleItems)
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      retries: 2,
      sleep: async () => {},
    })
    const items = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(items).toEqual(sampleItems)
    expect(fake.calls).toHaveLength(2)
  })

  it('a persistent timeout exhausts the ladder and fails closed exactly as today', async () => {
    const waits: number[] = []
    const fake = fakeChatClient(() => {
      throw BODY_READ_TIMEOUT()
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      retries: 2,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    expect(error._tag).toBe('VisionModelError')
    expect((error as VisionModelError).model).toBe('google/gemini-3.8-flash')
    expect(error.message).toContain('no fallback, fail closed')
    expect(error.message).toContain('timed out')
    // The bound, pinned: 1 + retries calls, and the ladder's short backoff —
    // 1000ms then 2000ms (1s base × 2**attempt, no jitter). A timeout can
    // never grow past the configured attempts per page.
    expect(fake.calls).toHaveLength(3)
    expect(waits).toEqual([1000, 2000])
  })

  it('an auth failure (401) does not retry — one call, typed fail-closed', async () => {
    const fake = fakeChatClient(() => {
      throw new OpenRouterError({
        message: 'OpenRouter chat failed (HTTP 401: No auth credentials found)',
        status: 401,
        retryable: false,
      })
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      retries: 2,
      sleep: async () => {},
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    expect(fake.calls).toHaveLength(1)
  })

  it('a complete-but-malformed JSON payload (validation class) does not retry', async () => {
    // The genuine payload problem the client keeps fatal: the body arrived
    // whole and is not JSON. Only the timed-out body read became retryable
    // (issue #190) — validation never earns a second paid call.
    const fake = fakeChatClient(() => {
      throw new OpenRouterError({
        message:
          'OpenRouter chat response was not valid JSON: Unexpected token \'o\', "not json" is not valid JSON',
        retryable: false,
      })
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      retries: 2,
      sleep: async () => {},
    })
    const error = await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VisionModelError)
    expect(fake.calls).toHaveLength(1)
  })

  it('each retried page logs a typed, store-prefixed warning', async () => {
    // The nightly shares ONE pipeline log across stores; the OCR ladder's
    // retry line is prefixed with the store slug so the evidence shows WHICH
    // store's page burned an extra attempt. Error text and waits only — keys
    // never reach a log line.
    const log = vi.fn()
    const fake = fakeChatClient((_request, call) => {
      if (call === 1) throw BODY_READ_TIMEOUT()
      return '[]'
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      retries: 2,
      sleep: async () => {},
      log,
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    const retryLine = log.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('Retrying'))
    expect(retryLine).toBeDefined()
    expect(retryLine).toContain('[ocr:superindo]')
    expect(retryLine).toContain('timed out')
  })
})

// Issue #373 review item 1: the generation config must be ON THE WIRE. The
// recording fake captures exactly what the SDK received; `toEqual` is what
// makes a dropped temperature or seed mutation fail.
describe('createOcr — deterministic generation config (issue #373 review item 1)', () => {
  it('sends temperature 0 and the fixed seed with every OCR call', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls.map(({ temperature, seed }) => ({ temperature, seed }))).toEqual([
      { temperature: 0, seed: 42 },
    ])
  })

  it('sends the config on every retry, not just the first call', async () => {
    const fake = fakeChatClient((_request, call) => {
      if (call === 1) throw new Error('500 backend error')
      return '[]'
    })
    const ocr = createOcr({
      model: 'google/gemini-3.8-flash',
      storeSlug: 'superindo',
      client: fake,
      sleep: async () => {},
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls.map(({ temperature, seed }) => ({ temperature, seed }))).toEqual([
      { temperature: 0, seed: 42 },
      { temperature: 0, seed: 42 },
    ])
    // One id on every attempt: a retry is the same model, never a rung change.
    expect(fake.calls.map(({ model }) => model)).toEqual([
      'google/gemini-3.8-flash',
      'google/gemini-3.8-flash',
    ])
  })

  it('records a prompt id and a hash of the prompt text actually sent', () => {
    // Issue #627 (part 2): the load-bearing prompt gained a published field
    // (memberPrice), so its identity moves with its text — one version for the
    // whole prompt body, not just the hash.
    expect(OCR_PROMPT_ID).toBe('ocr-brochure-v2')
    // Truncated SHA-256 of PROMPT_BODY — a real digest, not a placeholder.
    expect(OCR_PROMPT_HASH).toMatch(/^sha256:[0-9a-f]{16}$/)
    expect(OCR_PROMPT_HASH).not.toBe('sha256:0000000000000000')
  })

  it('pins the prompt body: an edit is a deliberate, reviewable diff', () => {
    // The whole point of recording the hash is that prompt text is frozen
    // until the manual live lab (I2 in docs/AI-PROMPT-REVIEW.md) clears a
    // change. A format-only assertion would let a prompt edit ride a
    // parameter PR unnoticed, so the literal is pinned: changing PROMPT_BODY
    // must update this line, in a PR that names the lab run that cleared it.
    // Cleared by: OCR prompt lab verdict (docs/OCR-LAB-VERDICT.md §5.2–5.3,
    // #46 follow-up) for priceText grounding + the original member/app rule,
    // with the member price recorded in NO field instead of "promo" (thermo
    // C1: promo is published as promoLabel and parsed into unitPrice).
    // Issue #627 (part 2) replaces that no-field rule with memberPrice; its
    // live lab run is pending — no lab key or copied page plan exists on the
    // implementation host, and the owner verifies live per #627.
    // OCR QA 2026-11-18 rec 2 / C-1 (issue #160): `HiCard` joins the badge
    // examples — the QA run proved the shelf-price substitution is specific
    // to the HiCard badge (every OVO tile emitted the pair, every HiCard tile
    // did not); the extraction-side fix is exactly this vocabulary addition.
    expect(OCR_PROMPT_HASH).toBe('sha256:049eeb997b55ba53')
  })

  it('names the HiCard badge beside OVO in the member-price rule (QA-04/C-1)', () => {
    // The one-word extraction-side fix the QA run asked for: the model bound
    // OVO badges correctly and substituted HiCard badges, because only OVO
    // was in the vocabulary. Every store shares the body.
    expect(getPrompt('hypermart')).toContain(
      '(e.g. OVO, HiCard, "harga member", "harga khusus", app-only price)'
    )
  })
})

// Issue #161: the pipeline lab's candidate-prompt seam. Production never sets
// `prompt`, so the default path stays byte-identical (the hash pin above);
// when set, it replaces the per-store text verbatim on every attempt.
describe('createOcr — prompt override seam (issue #161)', () => {
  it('sends getPrompt(storeSlug) byte-for-byte when no override is given', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({ model: 'm', storeSlug: 'superindo', client: fake })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls[0]!.text).toBe(getPrompt('superindo'))
  })

  it('sends the candidate prompt verbatim, with no store intro and no template', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client: fake,
      prompt: 'LAB-CANDIDATE-MARKER',
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls[0]!.text).toBe('LAB-CANDIDATE-MARKER')
    expect(fake.calls[0]!.text).not.toContain('Superindo supermarket brochure image')
  })

  it('keeps the override on retries — one candidate text for every attempt', async () => {
    let attempt = 0
    const fake = fakeChatClient(() => {
      attempt += 1
      if (attempt === 1) throw new Error('503 backend error')
      return '[]'
    })
    const ocr = createOcr({
      model: 'm',
      storeSlug: 'superindo',
      client: fake,
      prompt: 'RETRY-MARKER',
      sleep: async () => {},
    })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls.map(({ text }) => text)).toEqual(['RETRY-MARKER', 'RETRY-MARKER'])
  })
})

// OCR QA 2026-11-18 (QA-05): the density-triggered second pass's prompt
// variant. The PRIMARY prompt is untouched (the hash pins above stay); the
// enumerate variant is the store prompt plus the enumeration rules, sent only
// when a call asks for it.
describe('createOcr — enumerate variant (QA-05 second pass)', () => {
  it('sends the store prompt plus the enumeration rules on the variant call', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({ model: 'm', storeSlug: 'superindo', client: fake })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4), 'image/jpeg', { variant: 'enumerate' }))
    const sent = fake.calls[0]!.text
    expect(sent.startsWith(getPrompt('superindo'))).toBe(true)
    expect(sent).toContain('DENSE-PAGE ENUMERATION PASS')
    expect(sent).toContain('Enumerate EVERY priced tile visible on the page')
    expect(sent).toContain('Do NOT merge tiles into one item')
    // The grounding rules still govern the variant pass.
    expect(sent).toContain('"priceText" MUST quote the printed Rupiah string')
  })

  it('sends the shipped prompt byte-for-byte on the standard call', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({ model: 'm', storeSlug: 'superindo', client: fake })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4), 'image/jpeg', { variant: 'standard' }))
    expect(fake.calls[0]!.text).toBe(getPrompt('superindo'))
  })

  it('keeps the variant per call — the same Ocr serves both, in either order', async () => {
    const fake = fakeChatClient(() => '[]')
    const ocr = createOcr({ model: 'm', storeSlug: 'superindo', client: fake })
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4), 'image/jpeg', { variant: 'enumerate' }))
    await Effect.runPromise(ocr.ocrImage(new Uint8Array(4)))
    expect(fake.calls.map(({ text }) => text)).toEqual([
      getPrompt('superindo'),
      `${getPrompt('superindo')}\n${ENUMERATE_RULES}`,
      getPrompt('superindo'),
    ])
  })
})
