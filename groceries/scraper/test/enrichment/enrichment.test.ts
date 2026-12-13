import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vite-plus/test'

import { BudgetExceededError, createBudgetGuard } from '../../src/ai/ports.js'
import {
  assertSafeRemoteImageUrl,
  buildImageGroundingPrompt,
  buildOpenFoodFactsSearchUrl,
  classifyBrandParity,
  createGeminiImageGroundingProvider,
  createOpenFoodFactsClient,
  DEFAULT_GEMINI_GROUNDING_MODEL,
  DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL,
  DEFAULT_OFF_USER_AGENT,
  downloadAndValidateProductImage,
  enrichProductImages,
  GROUNDING_RESPONSE_JSON_SCHEMA,
  ImageGroundingLimitError,
  isBlockedIpAddress,
  OpenFoodFactsCircuitOpenError,
  SsrfImageError,
  type DnsLookupFn,
  type GoogleImageGroundingSdkClient,
} from '../../src/enrichment/index.js'

/** Builds a valid PNG >= 2 KiB with explicit width/height in IHDR. */
function makeSyntheticPng(width: number, height: number, minBytes = 2400): Uint8Array {
  const header = new Uint8Array(33)
  // PNG signature
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(header.buffer)
  // IHDR chunk length = 13
  view.setUint32(8, 13, false)
  header.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  header[24] = 8 // bit depth
  header[25] = 2 // color type
  // Pad with trailing bytes to satisfy >= 2 KiB candidate minimum.
  const totalLength = Math.max(header.length, minBytes)
  const out = new Uint8Array(totalLength)
  out.set(header, 0)
  return out
}

/** Builds a valid SOF0 JPEG >= 2 KiB with explicit width/height. */
function makeSyntheticJpeg(width: number, height: number, minBytes = 2400): Uint8Array {
  const header = new Uint8Array(19)
  header[0] = 0xff
  header[1] = 0xd8
  header[2] = 0xff
  header[3] = 0xc0 // SOF0
  const view = new DataView(header.buffer)
  view.setUint16(4, 11, false)
  header[6] = 8
  view.setUint16(7, height, false)
  view.setUint16(9, width, false)
  header[11] = 3
  header[17] = 0xff
  header[18] = 0xd9
  const out = new Uint8Array(Math.max(header.length, minBytes))
  out.set(header, 0)
  return out
}

/** Builds a valid lossless VP8L WebP >= 2 KiB with explicit width/height. */
function makeSyntheticWebp(width: number, height: number, minBytes = 2400): Uint8Array {
  const out = new Uint8Array(Math.max(30, minBytes))
  out.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  const view = new DataView(out.buffer)
  view.setUint32(4, out.length - 8, true)
  out.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12) // VP8L
  view.setUint32(16, out.length - 20, true)
  out[20] = 0x2f // VP8L signature byte
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  view.setUint32(21, packed >>> 0, true)
  return out
}

const publicDns: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }]

function bytesResponse(bytes: Uint8Array, init?: ResponseInit): Response {
  return new Response(Buffer.from(bytes), init)
}

describe('D2 brand parity & Open Food Facts client', () => {
  it('enforces strict brand matching for branded items and illustrative tagging for unbranded items', () => {
    expect(classifyBrandParity('Bimoli', 'Bimoli')).toEqual({
      imageKind: 'exact_packshot',
      brandMatchStatus: 'matched',
      sourceBrand: 'Bimoli',
    })
    expect(classifyBrandParity('Ultra Jaya', 'Ultrajaya, PT Ultra Jaya Milk')).toEqual({
      imageKind: 'exact_packshot',
      brandMatchStatus: 'matched',
      sourceBrand: 'Ultrajaya',
    })
    expect(classifyBrandParity('Bimoli', null)).toEqual({
      imageKind: 'exact_packshot',
      brandMatchStatus: 'unverified',
      sourceBrand: null,
    })
    expect(classifyBrandParity('Bimoli', 'Tropical')).toEqual({
      imageKind: 'exact_packshot',
      brandMatchStatus: 'mismatch',
      sourceBrand: 'Tropical',
    })
    expect(classifyBrandParity(null, 'Generic Fresh')).toEqual({
      imageKind: 'illustrative_placeholder',
      brandMatchStatus: 'unbranded_illustrative',
      sourceBrand: 'Generic Fresh',
    })
  })

  it('queries OFF Indonesia JSON endpoint with descriptive User-Agent, 1 req/s rate limit, and filters brand mismatches', async () => {
    const requestedUrls: string[] = []
    const requestedUserAgents: string[] = []
    let fakeNowMs = 10_000
    const sleeps: number[] = []

    const off = createOpenFoodFactsClient({
      now: () => fakeNowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNowMs += ms
      },
      fetch: async (url, init) => {
        requestedUrls.push(url)
        const headers = new Headers(init?.headers)
        requestedUserAgents.push(headers.get('user-agent') ?? '')
        return new Response(
          JSON.stringify({
            products: [
              {
                brands: 'Tropical',
                image_front_url: 'https://images.openfoodfacts.org/tropical.jpg',
              },
              {
                brands: '',
                image_url: 'https://images.openfoodfacts.org/unverified.jpg',
              },
              {
                brands: 'Bimoli',
                image_front_url: 'https://images.openfoodfacts.org/bimoli-1.jpg',
              },
              {
                brands: 'Bimoli Klasik',
                image_front_url: 'https://images.openfoodfacts.org/bimoli-2.jpg',
              },
              {
                brands: 'Bimoli',
                image_front_url: 'http://insecure.openfoodfacts.org/ignored.jpg',
              },
              {
                brands: 'Bimoli',
                image_url: 'https://images.openfoodfacts.org/bimoli-3.jpg',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },
    })

    const res1 = await off.searchProductImages({
      name: 'Minyak Goreng Pouch 2L',
      brand: 'Bimoli',
      sizeLabel: '2L',
    })
    fakeNowMs += 250 // only 250ms elapsed -> must sleep 750ms before second request
    const res2 = await off.searchProductImages({
      name: 'Ikan Salmon Fillet',
      brand: null,
    })

    expect(requestedUrls[0]).toContain('https://world.openfoodfacts.org/cgi/search.pl?')
    expect(requestedUrls[0]).toContain('countries_tags_en=indonesia')
    expect(requestedUrls[0]).toContain('json=1')
    expect(requestedUrls[0]).toContain('page_size=5')
    expect(requestedUserAgents[0]).toContain('RumaQ-Pipeline')
    expect(sleeps).toEqual([750])

    // Mismatch ("Tropical") filtered out, matched ranked before unverified, capped at 3.
    expect(res1.filteredMismatches).toBe(1)
    expect(res1.candidates).toHaveLength(3)
    expect(res1.candidates.map((c) => c.sourceUrl)).toEqual([
      'https://images.openfoodfacts.org/bimoli-1.jpg',
      'https://images.openfoodfacts.org/bimoli-2.jpg',
      'https://images.openfoodfacts.org/bimoli-3.jpg',
    ])
    expect(res1.candidates.every((c) => c.brandMatchStatus === 'matched')).toBe(true)
    expect(res1.candidates.every((c) => c.imageKind === 'exact_packshot')).toBe(true)

    // Unbranded query tags candidates as illustrative_placeholder + unbranded_illustrative.
    expect(res2.candidates.length).toBeGreaterThan(0)
    expect(res2.candidates[0]!.imageKind).toBe('illustrative_placeholder')
    expect(res2.candidates[0]!.brandMatchStatus).toBe('unbranded_illustrative')
  })

  it('retries once on transient 503/429/timeout respecting rate limit and succeeds on attempt 2', async () => {
    let fakeNowMs = 1_000
    const sleeps: number[] = []
    const requestTimesMs: number[] = []
    let attempts = 0

    const off = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 1_500,
      minIntervalMs: 1_000,
      now: () => fakeNowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNowMs += ms
      },
      fetch: async () => {
        attempts += 1
        requestTimesMs.push(fakeNowMs)
        if (attempts === 1) {
          return new Response('Service Unavailable', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            products: [
              {
                brands: 'Bimoli',
                image_front_url: 'https://images.openfoodfacts.org/bimoli-retry.jpg',
              },
            ],
          }),
          { status: 200 }
        )
      },
    })

    const res = await off.searchProductImages({ name: 'Minyak Goreng', brand: 'Bimoli' })
    expect(attempts).toBe(2)
    expect(sleeps).toEqual([1_500])
    expect(requestTimesMs[1]! - requestTimesMs[0]!).toBeGreaterThanOrEqual(1_000)
    expect(res.candidates).toHaveLength(1)
    expect(res.candidates[0]!.sourceUrl).toBe('https://images.openfoodfacts.org/bimoli-retry.jpg')

    // Also verify 429 and non-caller timeout AbortError retry, while caller AbortSignal aborts immediately
    let attempts429 = 0
    const off429 = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 200,
      minIntervalMs: 1_000,
      now: () => fakeNowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNowMs += ms
      },
      fetch: async () => {
        attempts429 += 1
        if (attempts429 === 1) {
          throw new DOMException('Timed out', 'AbortError')
        }
        return new Response(JSON.stringify({ products: [] }), { status: 200 })
      },
    })
    await off429.searchProductImages({ name: 'Gula Pasir', brand: 'Gulaku' })
    expect(attempts429).toBe(2)

    const callerAbort = new AbortController()
    let callerAbortFetchCalls = 0
    const offCallerAbort = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 100,
      minIntervalMs: 0,
      fetch: async () => {
        callerAbortFetchCalls += 1
        callerAbort.abort(new DOMException('Caller cancelled', 'AbortError'))
        throw new DOMException('Caller cancelled', 'AbortError')
      },
    })
    await expect(
      offCallerAbort.searchProductImages(
        { name: 'Beras', brand: 'Ramos' },
        { signal: callerAbort.signal }
      )
    ).rejects.toThrow(/Caller cancelled/)
    expect(callerAbortFetchCalls).toBe(1)
  })

  it('does not retry non-429 4xx responses (404 / 400)', async () => {
    let calls404 = 0
    const off404 = createOpenFoodFactsClient({
      maxRetries: 2,
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => {
        calls404 += 1
        return new Response('Not Found', { status: 404 })
      },
    })
    await expect(off404.searchProductImages({ name: 'Missing', brand: null })).rejects.toThrow(
      /HTTP 404/
    )
    expect(calls404).toBe(1)

    let calls400 = 0
    const off400 = createOpenFoodFactsClient({
      maxRetries: 2,
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => {
        calls400 += 1
        return new Response('Bad Request', { status: 400 })
      },
    })
    await expect(off400.searchProductImages({ name: 'Bad', brand: null })).rejects.toThrow(
      /HTTP 400/
    )
    expect(calls400).toBe(1)
  })

  it('cancels non-OK HTTP response bodies in Open Food Facts before retrying or throwing', async () => {
    const cancelReasons: unknown[] = []

    const makeBody = () =>
      new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancelReasons.push(reason)
        },
      })

    let attempts = 0
    const off503 = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 0,
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => {
        attempts += 1
        if (attempts === 1) {
          return new Response(makeBody(), { status: 503 })
        }
        return new Response(JSON.stringify({ products: [] }), { status: 200 })
      },
    })
    await off503.searchProductImages({ name: 'Beras', brand: 'Ramos' })
    expect(cancelReasons).toHaveLength(1)

    const off404 = createOpenFoodFactsClient({
      maxRetries: 1,
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => new Response(makeBody(), { status: 404 }),
    })
    await expect(off404.searchProductImages({ name: 'Missing', brand: null })).rejects.toThrow(
      /HTTP 404/
    )
    expect(cancelReasons).toHaveLength(2)
  })

  it('opens circuit breaker after circuitBreakerThreshold consecutive 503 failures and closes after cooldown + 200', async () => {
    let fakeNowMs = 100_000
    let fetchCalls = 0
    let shouldFail = true

    const off = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 100,
      minIntervalMs: 0,
      circuitBreakerThreshold: 3,
      circuitBreakerCooldownMs: 60_000,
      now: () => fakeNowMs,
      sleep: async (ms) => {
        fakeNowMs += ms
      },
      fetch: async () => {
        fetchCalls += 1
        if (shouldFail) {
          return new Response('Service Unavailable', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            products: [
              {
                brands: 'Bango',
                image_front_url: 'https://images.openfoodfacts.org/bango-recovered.jpg',
              },
            ],
          }),
          { status: 200 }
        )
      },
    })

    // 3 consecutive failed searchProductImages calls (each does 1 initial + 1 retry = 2 fetches)
    await expect(off.searchProductImages({ name: 'Item 1', brand: null })).rejects.toThrow(
      /HTTP 503/
    )
    await expect(off.searchProductImages({ name: 'Item 2', brand: null })).rejects.toThrow(
      /HTTP 503/
    )
    await expect(off.searchProductImages({ name: 'Item 3', brand: null })).rejects.toThrow(
      /HTTP 503/
    )
    expect(fetchCalls).toBe(6)

    // Circuit is now open: 4th call short-circuits immediately without hitting fetch
    await expect(off.searchProductImages({ name: 'Item 4', brand: null })).rejects.toBeInstanceOf(
      OpenFoodFactsCircuitOpenError
    )
    await expect(off.searchProductImages({ name: 'Item 5', brand: null })).rejects.toThrow(
      /Open Food Facts circuit breaker open/
    )
    expect(fetchCalls).toBe(6)

    // Advance past cooldown -> half-open probe still fails -> circuit re-opens immediately
    fakeNowMs += 60_000
    await expect(off.searchProductImages({ name: 'Probe fail', brand: null })).rejects.toThrow(
      /HTTP 503/
    )
    expect(fetchCalls).toBe(8)
    await expect(
      off.searchProductImages({ name: 'Reopened short-circuit', brand: null })
    ).rejects.toThrow(/Open Food Facts circuit breaker open/)
    expect(fetchCalls).toBe(8)

    // Advance past cooldown again and recover with 200 -> resets failure counter & closes circuit
    fakeNowMs += 60_000
    shouldFail = false
    const recovered = await off.searchProductImages({ name: 'Kecap', brand: 'Bango' })
    expect(fetchCalls).toBe(9)
    expect(recovered.candidates).toHaveLength(1)

    // Subsequent call works without cooldown
    const nextCall = await off.searchProductImages({ name: 'Kecap 2', brand: 'Bango' })
    expect(fetchCalls).toBe(10)
    expect(nextCall.candidates).toHaveLength(1)
  })
})

describe('D2 Gemini Google Search grounding fallback & orchestrator', () => {
  it('skips Gemini grounding when OFF returns valid candidates', async () => {
    let groundingSdkCalls = 0
    const guard = createBudgetGuard({ maxCalls: 10, maxSpendUsd: 1 })
    const pngBytes = makeSyntheticPng(600, 600)

    const off = createOpenFoodFactsClient({
      sleep: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            products: [
              {
                brands: 'Bango',
                image_front_url: 'https://images.openfoodfacts.org/bango.png',
              },
            ],
          }),
          { status: 200 }
        ),
    })

    const grounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      client: {
        interactions: {
          async create() {
            groundingSdkCalls += 1
            return {
              id: 'int-unused',
              status: 'completed',
              output_text: '{"candidates":[]}',
            } as never
          },
        },
      },
    })

    const result = await enrichProductImages(
      { name: 'Kecap Manis 520ml', brand: 'Bango' },
      {
        openFoodFacts: off,
        groundingProvider: grounding,
        downloadOptions: {
          dnsLookup: publicDns,
          fetch: async () => bytesResponse(pngBytes, { status: 200 }),
        },
      }
    )

    expect(groundingSdkCalls).toBe(0)
    expect(result.usedGroundingFallback).toBe(false)
    expect(result.groundingSkippedReason).toBe('off_had_candidates')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]!.mimeType).toBe('image/png')
    expect(result.candidates[0]!.sha256Hex).toBe(
      createHash('sha256').update(pngBytes).digest('hex')
    )
  })

  it('falls back to Gemini grounding when OFF candidate URLs all fail download or validation', async () => {
    const guard = createBudgetGuard({ maxCalls: 5, maxSpendUsd: 1 })
    const validPng = makeSyntheticPng(500, 500)
    let groundingCalls = 0

    const offWithBadUrls = createOpenFoodFactsClient({
      sleep: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            products: [
              {
                brands: 'Bango',
                image_front_url: 'https://images.openfoodfacts.org/missing-404.png',
              },
              {
                brands: 'Bango',
                image_front_url: 'https://127.0.0.1/ssrf-blocked.png',
              },
            ],
          }),
          { status: 200 }
        ),
    })

    const grounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      client: {
        interactions: {
          async create() {
            groundingCalls += 1
            return {
              id: 'int-off-fallback',
              status: 'completed',
              output_text: JSON.stringify({
                candidates: [
                  {
                    url: 'https://cdn.example.id/bango-520ml.png',
                    sourceBrand: 'Bango',
                    attribution: 'Bango Official',
                  },
                ],
              }),
              usage: {
                total_input_tokens: 100,
                total_output_tokens: 25,
                total_thought_tokens: 0,
                total_cached_tokens: 0,
                total_tokens: 125,
              },
            } as never
          },
        },
      },
    })

    const result = await enrichProductImages(
      { name: 'Kecap Manis 520ml', brand: 'Bango' },
      {
        openFoodFacts: offWithBadUrls,
        groundingProvider: grounding,
        downloadOptions: {
          dnsLookup: publicDns,
          fetch: async (url) => {
            if (url.includes('missing-404')) {
              return new Response(null, { status: 404 })
            }
            return bytesResponse(validPng, { status: 200 })
          },
        },
      }
    )

    expect(groundingCalls).toBe(1)
    expect(result.usedGroundingFallback).toBe(true)
    expect(result.groundingSkippedReason).toBeNull()
    expect(result.rejectedCandidates).toHaveLength(2)
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]!.source).toBe('gemini_search_grounding')
    expect(result.candidates[0]!.sourceUrl).toBe('https://cdn.example.id/bango-520ml.png')
    expect(result.candidates[0]!.mimeType).toBe('image/png')
  })

  it('runs Gemini interactions.create google_search grounding with gemini-4-hydrogen, low thinking, JSON schema, BudgetGuard, and maxImageGroundingCalls', async () => {
    const capturedParams: Array<{ params: Record<string, unknown>; options?: unknown }> = []
    const guard = createBudgetGuard({ maxCalls: 5, maxSpendUsd: 1 })
    const jpegBytes = makeSyntheticJpeg(500, 500)

    expect(DEFAULT_GEMINI_GROUNDING_MODEL).toBe('gemini-4-hydrogen')
    expect(DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL).toBe('low')

    const brandedPrompt = buildImageGroundingPrompt({ name: 'Mi Goreng 85g', brand: 'Indomie' })
    expect(brandedPrompt).toContain('actually observed in Google Search results')
    expect(brandedPrompt).toContain('NEVER return HTML product pages')

    const emptyOff = createOpenFoodFactsClient({
      sleep: async () => {},
      fetch: async () => new Response(JSON.stringify({ products: [] }), { status: 200 }),
    })

    const fakeSdk: GoogleImageGroundingSdkClient = {
      interactions: {
        async create(params, options) {
          capturedParams.push({ params: params as unknown as Record<string, unknown>, options })
          const promptText = String(params.input)
          if (promptText.includes('Brand="Indomie"')) {
            return {
              id: 'int-indomie',
              status: 'completed',
              output_text: JSON.stringify({
                candidates: [
                  {
                    url: 'https://retail.example.id/mie-sedaap.jpg',
                    sourceBrand: 'Mie Sedaap',
                    attribution: 'Retail ID',
                  },
                  {
                    url: 'https://retail.example.id/indomie-goreng.jpg',
                    sourceBrand: 'Indomie',
                    attribution: 'Indofood Official',
                  },
                ],
              }),
              usage: {
                total_input_tokens: 150,
                total_output_tokens: 40,
                total_thought_tokens: 20,
                total_cached_tokens: 10,
                total_tokens: 210,
              },
            } as never
          }
          // Verify steps model_output fallback when output_text is absent
          return {
            id: 'int-unbranded',
            status: 'completed',
            steps: [
              {
                type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: '```json\n{"candidates":[{"url":"https://fresh.example.id/salmon.jpg","sourceBrand":null,"attribution":"Fresh Market"}]}\n```',
                  },
                ],
              },
            ],
            usage: {
              total_input_tokens: 120,
              total_output_tokens: 30,
              total_thought_tokens: 0,
              total_cached_tokens: 0,
              total_tokens: 150,
            },
          } as never
        },
      },
    }

    const grounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      maxImageGroundingCalls: 2,
      client: fakeSdk,
    })

    const brandedRes = await enrichProductImages(
      { name: 'Mi Goreng 85g', brand: 'Indomie' },
      {
        openFoodFacts: emptyOff,
        groundingProvider: grounding,
        downloadOptions: {
          dnsLookup: publicDns,
          fetch: async () => bytesResponse(jpegBytes, { status: 200 }),
        },
      }
    )

    expect(brandedRes.usedGroundingFallback).toBe(true)
    expect(brandedRes.candidates).toHaveLength(1)
    expect(brandedRes.candidates[0]!.sourceUrl).toBe('https://retail.example.id/indomie-goreng.jpg')
    expect(brandedRes.candidates[0]!.imageKind).toBe('exact_packshot')
    expect(brandedRes.candidates[0]!.brandMatchStatus).toBe('matched')
    expect(brandedRes.groundingTelemetry?.model).toBe('gemini-4-hydrogen')
    expect(brandedRes.groundingTelemetry?.thinkingLevel).toBe('low')
    expect(brandedRes.groundingTelemetry?.externalInteractionId).toBe('int-indomie')
    expect(brandedRes.groundingTelemetry?.providerCall.inputTokens).toBe(150)
    expect(brandedRes.groundingTelemetry?.providerCall.thinkingTokens).toBe(20)
    expect(brandedRes.groundingTelemetry?.providerCall.cachedInputTokens).toBe(10)
    expect(brandedRes.groundingTelemetry?.providerCall.estimatedCostUsd).toBeGreaterThan(0)

    const unbrandedRes = await enrichProductImages(
      { name: 'Ikan Salmon Fillet Segar', brand: null },
      {
        openFoodFacts: emptyOff,
        groundingProvider: grounding,
        downloadOptions: {
          dnsLookup: publicDns,
          fetch: async () => bytesResponse(jpegBytes, { status: 200 }),
        },
      }
    )
    expect(unbrandedRes.usedGroundingFallback).toBe(true)
    expect(unbrandedRes.candidates).toHaveLength(1)
    expect(unbrandedRes.candidates[0]!.imageKind).toBe('illustrative_placeholder')
    expect(unbrandedRes.candidates[0]!.brandMatchStatus).toBe('unbranded_illustrative')

    // Verify interactions.create shape: model, store:false, tools:[{type:'google_search'}], generation_config, response_format, signal.
    const firstCall = capturedParams[0]!
    expect(firstCall.params.model).toBe('gemini-4-hydrogen')
    expect(firstCall.params.store).toBe(false)
    expect(firstCall.params.tools).toEqual([{ type: 'google_search' }])
    expect(firstCall.params.generation_config).toEqual({
      thinking_level: 'low',
      temperature: 0,
    })
    expect(firstCall.params.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema: GROUNDING_RESPONSE_JSON_SCHEMA,
    })
    expect((firstCall.options as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal)

    // 3rd call hits maxImageGroundingCalls=2: orchestrator skips without invoking SDK.
    const cappedRes = await enrichProductImages(
      { name: 'Ayam Fillet', brand: null },
      {
        openFoodFacts: emptyOff,
        groundingProvider: grounding,
      }
    )
    expect(cappedRes.usedGroundingFallback).toBe(false)
    expect(cappedRes.groundingSkippedReason).toBe('max_grounding_calls_reached')
    expect(capturedParams).toHaveLength(2)

    // Direct call beyond cap throws ImageGroundingLimitError.
    await expect(
      grounding.findProductImages({ product: { name: 'Ayam Fillet', brand: null } })
    ).rejects.toBeInstanceOf(ImageGroundingLimitError)

    // BudgetGuard exhausted fails closed before SDK call.
    const exhaustedGuard = createBudgetGuard({ maxCalls: 0, maxSpendUsd: 1 })
    const guardedProvider = createGeminiImageGroundingProvider({
      budgetGuard: exhaustedGuard,
      client: fakeSdk,
    })
    await expect(
      guardedProvider.findProductImages({ product: { name: 'Susu UHT', brand: 'Ultra Milk' } })
    ).rejects.toBeInstanceOf(BudgetExceededError)
    expect(capturedParams).toHaveLength(2)
  })

  it('records BudgetGuard usage BEFORE checking failed/cancelled/incomplete interaction status and degrades gracefully', async () => {
    const emptyOff = createOpenFoodFactsClient({
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => new Response(JSON.stringify({ products: [] }), { status: 200 }),
    })

    const guard = createBudgetGuard({ maxCalls: 5, maxSpendUsd: 1 })
    const failedInteractionGrounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      thinkingLevel: 'minimal',
      client: {
        interactions: {
          async create(params) {
            expect(params.generation_config?.thinking_level).toBe('minimal')
            return {
              id: 'int-failed-status',
              status: 'failed',
              errors: [{ message: 'google_search internal error' }],
              usage: {
                total_input_tokens: 200,
                total_output_tokens: 10,
                total_thought_tokens: 5,
                total_cached_tokens: 0,
                total_tokens: 215,
              },
            } as never
          },
        },
      },
    })

    const degraded = await enrichProductImages(
      { name: 'Gula Pasir 1kg', brand: 'Gulaku' },
      {
        openFoodFacts: emptyOff,
        groundingProvider: failedInteractionGrounding,
      }
    )
    expect(guard.summary().callsUsed).toBe(1)
    expect(guard.summary().spendUsd).toBeGreaterThan(0)
    expect(degraded.candidates).toEqual([])
    expect(degraded.usedGroundingFallback).toBe(true)
    expect(degraded.groundingTelemetry).toBeNull()
    expect(degraded.rejectedCandidates).toEqual([
      {
        sourceUrl: 'gemini:google_search_grounding',
        reason:
          'grounding_error: Gemini grounding interaction ended with status "failed": google_search internal error',
      },
    ])
  })

  it('propagates caller AbortSignal immediately inside collectValidatedCandidates without downloading remaining candidates', async () => {
    const callerAbort = new AbortController()
    let downloadFetchCalls = 0

    const off = createOpenFoodFactsClient({
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            products: [
              { brands: 'Bango', image_front_url: 'https://cdn.example.id/1.jpg' },
              { brands: 'Bango', image_front_url: 'https://cdn.example.id/2.jpg' },
            ],
          }),
          { status: 200 }
        ),
    })

    await expect(
      enrichProductImages(
        { name: 'Kecap Manis', brand: 'Bango' },
        {
          openFoodFacts: off,
          signal: callerAbort.signal,
          downloadOptions: {
            dnsLookup: publicDns,
            fetch: async () => {
              downloadFetchCalls += 1
              callerAbort.abort(new DOMException('Caller cancelled download', 'AbortError'))
              throw new DOMException('Caller cancelled download', 'AbortError')
            },
          },
        }
      )
    ).rejects.toThrow(/Caller cancelled download/)
    expect(downloadFetchCalls).toBe(1)
  })

  it('degrades gracefully when OFF throws 503, falls back to groundingProvider, and validates grounding image', async () => {
    const guard = createBudgetGuard({ maxCalls: 5, maxSpendUsd: 1 })
    const validPng = makeSyntheticPng(500, 500)
    let groundingCalls = 0

    const failingOff = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 0,
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => new Response('Service Unavailable', { status: 503 }),
    })

    const grounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      client: {
        interactions: {
          async create() {
            groundingCalls += 1
            return {
              id: 'int-off-503-fallback',
              status: 'completed',
              output_text: JSON.stringify({
                candidates: [
                  {
                    url: 'https://cdn.example.id/bimoli-grounding.png',
                    sourceBrand: 'Bimoli',
                    attribution: 'Bimoli Retail',
                  },
                ],
              }),
              usage: {
                total_input_tokens: 80,
                total_output_tokens: 20,
                total_tokens: 100,
              },
            } as never
          },
        },
      },
    })

    const product = { name: 'Minyak Goreng 2L', brand: 'Bimoli' }
    const result = await enrichProductImages(product, {
      openFoodFacts: failingOff,
      groundingProvider: grounding,
      downloadOptions: {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(validPng, { status: 200 }),
      },
    })

    expect(groundingCalls).toBe(1)
    expect(result.usedGroundingFallback).toBe(true)
    expect(result.groundingSkippedReason).toBeNull()
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]!.source).toBe('gemini_search_grounding')
    expect(result.candidates[0]!.sourceUrl).toBe('https://cdn.example.id/bimoli-grounding.png')
    expect(result.rejectedCandidates).toEqual([
      {
        sourceUrl: buildOpenFoodFactsSearchUrl(product),
        reason: 'off_error: Open Food Facts search failed with HTTP 503',
      },
    ])
  })

  it('degrades gracefully when grounding throws transient error while still rethrowing BudgetExceededError fail-closed', async () => {
    const emptyOff = createOpenFoodFactsClient({
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async () => new Response(JSON.stringify({ products: [] }), { status: 200 }),
    })

    const guard = createBudgetGuard({ maxCalls: 5, maxSpendUsd: 1 })
    const transientGrounding = createGeminiImageGroundingProvider({
      budgetGuard: guard,
      client: {
        interactions: {
          async create() {
            throw new Error('Gemini 503 upstream timeout')
          },
        },
      },
    })

    const degraded = await enrichProductImages(
      { name: 'Gula Pasir 1kg', brand: 'Gulaku' },
      {
        openFoodFacts: emptyOff,
        groundingProvider: transientGrounding,
      }
    )
    expect(degraded.candidates).toEqual([])
    expect(degraded.usedGroundingFallback).toBe(true)
    expect(degraded.groundingSkippedReason).toBeNull()
    expect(degraded.groundingTelemetry).toBeNull()
    expect(degraded.rejectedCandidates).toEqual([
      {
        sourceUrl: 'gemini:google_search_grounding',
        reason: 'grounding_error: Gemini 503 upstream timeout',
      },
    ])

    // BudgetExceededError MUST still propagate fail-closed!
    const exhaustedGuard = createBudgetGuard({ maxCalls: 0, maxSpendUsd: 1 })
    const budgetGrounding = createGeminiImageGroundingProvider({
      budgetGuard: exhaustedGuard,
      client: {
        interactions: {
          async create() {
            throw new Error('should not be called')
          },
        },
      },
    })
    await expect(
      enrichProductImages(
        { name: 'Gula Pasir 1kg', brand: 'Gulaku' },
        {
          openFoodFacts: emptyOff,
          groundingProvider: budgetGrounding,
        }
      )
    ).rejects.toBeInstanceOf(BudgetExceededError)
  })
})

describe('D2 SSRF-safe image downloader & negative matrix (zero real network calls)', () => {
  it('blocks all RFC1918, loopback, link-local, CGNAT, ULA, unspecified, and IPv4-mapped IPv6 ranges', () => {
    const blocked = [
      '0.0.0.0',
      '0.10.20.30',
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '169.254.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fe80::1',
      'febf::1234',
      'fc00::1',
      'fd12:3456:789a::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      'fe80::1%eth0',
    ]
    for (const ip of blocked) {
      expect({ ip, blocked: isBlockedIpAddress(ip) }).toEqual({ ip, blocked: true })
    }

    const allowed = [
      '93.184.216.34',
      '1.1.1.1',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '2606:4700:4700::1111',
    ]
    for (const ip of allowed) {
      expect({ ip, blocked: isBlockedIpAddress(ip) }).toEqual({ ip, blocked: false })
    }
  })

  it('rejects insecure schemes, userinfo, non-443 ports, and DNS resolving to private/internal IPs', async () => {
    await expect(
      assertSafeRemoteImageUrl('http://cdn.example.com/a.jpg', publicDns)
    ).rejects.toMatchObject({
      name: 'SsrfImageError',
      reason: 'insecure_scheme',
    })
    await expect(assertSafeRemoteImageUrl('file:///etc/passwd', publicDns)).rejects.toMatchObject({
      reason: 'insecure_scheme',
    })
    await expect(
      assertSafeRemoteImageUrl('https://user:pass@cdn.example.com/a.jpg', publicDns)
    ).rejects.toMatchObject({
      reason: 'userinfo_forbidden',
    })
    await expect(
      assertSafeRemoteImageUrl('https://cdn.example.com:8443/a.jpg', publicDns)
    ).rejects.toMatchObject({
      reason: 'disallowed_port',
    })
    await expect(
      assertSafeRemoteImageUrl('https://[::ffff:127.0.0.1]/a.jpg', publicDns)
    ).rejects.toMatchObject({
      reason: 'blocked_ip',
    })
    await expect(
      assertSafeRemoteImageUrl('https://internal.service.local/a.jpg', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.42', family: 4 },
      ])
    ).rejects.toMatchObject({
      reason: 'blocked_ip',
    })
    await expect(
      assertSafeRemoteImageUrl('https://empty.example.com/a.jpg', async () => [])
    ).rejects.toMatchObject({
      reason: 'dns_resolution_failed',
    })
    await expect(
      assertSafeRemoteImageUrl('https://cdn.example.com:443/a.jpg', publicDns)
    ).resolves.toBeInstanceOf(URL)
  })

  it('re-validates every manual redirect hop (max 3 hops) and blocks SSRF redirects', async () => {
    const webpBytes = makeSyntheticWebp(400, 600)

    // 3 safe redirects -> succeeds on 4th response, sending Accept and User-Agent headers.
    let hopCalls = 0
    let seenHeaders: Headers | null = null
    const validRedirectRes = await downloadAndValidateProductImage(
      'https://cdn1.example.com/start.webp',
      {
        dnsLookup: publicDns,
        fetch: async (url, init) => {
          hopCalls += 1
          seenHeaders = new Headers(init?.headers)
          if (hopCalls <= 3) {
            return new Response(null, {
              status: 302,
              headers: { location: `https://cdn${hopCalls + 1}.example.com/hop.webp` },
            })
          }
          expect(url).toBe('https://cdn4.example.com/hop.webp')
          return bytesResponse(webpBytes, {
            status: 200,
            headers: { 'content-type': 'text/plain' }, // ignored because magic bytes are WebP!
          })
        },
      }
    )
    expect(seenHeaders!.get('accept')).toBe('image/jpeg, image/png, image/webp;q=0.9')
    expect(seenHeaders!.get('user-agent')).toBe(DEFAULT_OFF_USER_AGENT)
    expect(validRedirectRes.mimeType).toBe('image/webp')
    expect(validRedirectRes.width).toBe(400)
    expect(validRedirectRes.height).toBe(600)
    expect(validRedirectRes.finalUrl).toBe('https://cdn4.example.com/hop.webp')

    // 4th redirect exceeds max 3 hops.
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/loop.webp', {
        dnsLookup: publicDns,
        fetch: async () =>
          new Response(null, {
            status: 301,
            headers: { location: 'https://cdn.example.com/next.webp' },
          }),
      })
    ).rejects.toMatchObject({ reason: 'too_many_redirects' })

    // Redirect to metadata/private IP is blocked before fetching the redirect target.
    let fetchedTarget = false
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/start.jpg', {
        dnsLookup: async (host) =>
          host === 'metadata.internal'
            ? [{ address: '169.254.169.254', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
        fetch: async (url) => {
          if (url.includes('metadata.internal')) {
            fetchedTarget = true
          }
          return new Response(null, {
            status: 302,
            headers: { location: 'https://metadata.internal/latest/meta-data/' },
          })
        },
      })
    ).rejects.toBeInstanceOf(SsrfImageError)
    expect(fetchedTarget).toBe(false)
  })

  it('enforces 2 KiB..5 MiB size bounds, magic bytes, 200..4096 dimensions, and 0.33..3.0 aspect ratio', async () => {
    // Below 2 KiB
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/tiny.png', {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(makeSyntheticPng(300, 300, 100), { status: 200 }),
      })
    ).rejects.toMatchObject({ reason: 'size_out_of_bounds' })

    // Above 5 MiB via Content-Length
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/huge.png', {
        dnsLookup: publicDns,
        fetch: async () =>
          bytesResponse(makeSyntheticPng(300, 300), {
            status: 200,
            headers: { 'content-length': String(5 * 1024 * 1024 + 1) },
          }),
      })
    ).rejects.toMatchObject({ reason: 'size_out_of_bounds' })

    // Non-image magic bytes masquerading as image/jpeg
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/fake.jpg', {
        dnsLookup: publicDns,
        fetch: async () =>
          new Response(new TextEncoder().encode('<svg>'.repeat(600)), {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          }),
      })
    ).rejects.toMatchObject({ reason: 'invalid_magic_bytes' })

    // Dimensions below 200px
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/small.png', {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(makeSyntheticPng(199, 300), { status: 200 }),
      })
    ).rejects.toMatchObject({ reason: 'invalid_dimensions' })

    // Dimensions above 4096px
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/oversize.png', {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(makeSyntheticPng(4097, 500), { status: 200 }),
      })
    ).rejects.toMatchObject({ reason: 'invalid_dimensions' })

    // Aspect ratio < 0.33
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/tall.png', {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(makeSyntheticPng(200, 700), { status: 200 }),
      })
    ).rejects.toMatchObject({ reason: 'aspect_ratio_out_of_bounds' })

    // Aspect ratio > 3.0
    await expect(
      downloadAndValidateProductImage('https://cdn.example.com/wide.png', {
        dnsLookup: publicDns,
        fetch: async () => bytesResponse(makeSyntheticPng(700, 200), { status: 200 }),
      })
    ).rejects.toMatchObject({ reason: 'aspect_ratio_out_of_bounds' })
  })
})
