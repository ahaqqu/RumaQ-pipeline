// Fetch ladder tests: Tier-1 headers/retries/cookie jar + the tier dispatch
// for browser stores (port of the behavior in haqita base_scraper.py).
// Fetcher methods are Effects — driven through Effect.runPromise.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import { challengeHtml, exitError, f5BlockHtml, fakeBrowserLauncher } from '../helpers.js'
import type { BrowserLauncher } from '../../src/fetch/browser.js'

import {
  createFetcher,
  createStoreFetcher,
  DEFAULT_HEADERS,
  type StoreFetcher,
} from '../../src/fetch/strategy.js'
import {
  AntiBotChallenge,
  BrowserTierRequired,
  DocumentTooLarge,
  FetchHttpStatus,
  FetchTransport,
  NotPdfContent,
} from '../../src/fetch/errors.js'
import { apifyProxyUrl, loadConfig, storeBySlug, storeProxyUrl } from '../../src/config.js'
import type { StoreConfig } from '../../src/config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const plainStore: StoreConfig = {
  slug: 'superindo',
  name: 'Superindo',
  kind: 'brochure',
  strategy: 'plain',
  region: 'jakarta',
  maxPages: 40,
  proxyEnv: 'SUPERINDO_PROXY_URL',
}

const browserStore: StoreConfig = { ...plainStore, slug: 'lotte-mart', strategy: 'browser' }

function htmlResponse(html: string, headers: Record<string, string> = {}): Response {
  return new Response(html, { status: 200, headers })
}

describe('createFetcher', () => {
  it('sends realistic Chrome headers', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse('<html></html>')
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    await Effect.runPromise(fetcher.fetchHtml('https://www.superindo.co.id/promosi/'))
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers['User-Agent']).toBe(DEFAULT_HEADERS['User-Agent'])
    expect(headers['Accept-Language']).toBe('id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7')
  })

  it('applies per-store header overrides on both the html and image tiers', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit & { proxy?: string }) =>
      _url.endsWith('.jpg')
        ? new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        : htmlResponse('<html></html>')
    )
    // haqita lotte.py: en-US Accept-Language on every plain request.
    const lotte: StoreConfig = {
      ...browserStore,
      headerOverrides: { 'Accept-Language': 'en-US,en;q=0.5' },
    }
    const fetcher = createFetcher(lotte, { fetch: fetchMock, sleep: async () => {} })
    await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    const htmlHeaders = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(htmlHeaders['Accept-Language']).toBe('en-US,en;q=0.5')
    expect(htmlHeaders['User-Agent']).toBe(DEFAULT_HEADERS['User-Agent'])
    // The per-request Accept (html) is untouched by the override mechanism.
    expect(htmlHeaders['Accept']).toBe(DEFAULT_HEADERS['Accept'])

    await Effect.runPromise(fetcher.fetchBytes('https://www.lottemart.co.id/assets/promo.jpg'))
    const imageHeaders = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(imageHeaders['Accept-Language']).toBe('en-US,en;q=0.5')
    expect(imageHeaders['Accept']).toBe('*/*')
  })

  it('retries with exponential backoff and succeeds', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      if (calls < 3) return new Response('nope', { status: 500 })
      return htmlResponse('<html>ok</html>')
    })
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://example.com/'))
    expect(html).toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('gives up after retries and fails with the last HTTP error', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 503 }))
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep: async () => {},
      retries: 2,
      backoffMs: 1,
    })
    await expect(Effect.runPromise(fetcher.fetchHtml('https://example.com/'))).rejects.toThrow(
      'HTTP 503'
    )
    expect(fetchMock).toHaveBeenCalledTimes(3) // 1 initial + 2 retries
  })

  it('fails fast on permanent 4xx without burning the retry ladder', async () => {
    const fetchMock = vi.fn(async () => new Response('gone', { status: 404 }))
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    await expect(Effect.runPromise(fetcher.fetchHtml('https://example.com/'))).rejects.toThrow(
      'HTTP 404'
    )
    expect(fetchMock).toHaveBeenCalledTimes(1) // 404 can never succeed on retry
    expect(sleep).not.toHaveBeenCalled()
  })

  it('still retries 429 — it is a backoff signal, not a permanent failure', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      return calls < 2
        ? new Response('slow down', { status: 429 })
        : htmlResponse('<html>ok</html>')
    })
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://example.com/'))
    expect(html).toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('still retries 408 — a request timeout is transient, not permanent', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      return calls < 2 ? new Response('timeout', { status: 408 }) : htmlResponse('<html>ok</html>')
    })
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://example.com/'))
    expect(html).toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(2) // one transient 408 must not kill the store's run
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('times out stalled peers as a retryable transport error', async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    )
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep,
      timeoutMs: 5,
      retries: 2,
      backoffMs: 1,
    })
    await expect(Effect.runPromise(fetcher.fetchHtml('https://example.com/'))).rejects.toThrow(
      'Fetch failed'
    )
    // Timeout aborts surface as FetchTransport (not a defect) — retried with a
    // fresh signal per attempt.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('persists cookies from responses into subsequent requests', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'set-cookie': 'session=abc123; Path=/; HttpOnly' },
        })
      }
      return htmlResponse('<html></html>')
    })
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    await Effect.runPromise(fetcher.fetchHtml('https://example.com/first'))
    await Effect.runPromise(fetcher.fetchHtml('https://example.com/second'))
    const secondHeaders = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(secondHeaders.Cookie).toBe('session=abc123')
  })

  it('raises a typed AntiBotChallenge when a 200 body is a bot-challenge interstitial (issue #417)', async () => {
    // The Yogya regression: the Trend Micro TSP interstitial arrives as
    // HTTP 200 and used to flow into the parser as "valid" HTML, whose
    // zero-campaign read wore the misleading ScrapeStructureError disguise.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse(challengeHtml())
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const exit = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    const error = exitError(exit) as AntiBotChallenge
    expect(error._tag).toBe('AntiBotChallenge')
    expect(error.message).toContain('bot-challenge interstitial')
    expect(error.message).toContain('Trend Micro TSP')
    expect(error.message).toContain('not a site structure change')
    // Fatal by construction: a challenge verdict never burns the retry ladder.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('serves a healthy hub untouched by the challenge sniff (issue #417 false-positive guard)', async () => {
    // The real hub fixture (captured clean 2026-11-03) carries no TSP
    // markers — the sniff must pass it through unharmed.
    const homeHtml = readFileSync(path.join(__dirname, '../fixtures/yogya/home.html'), 'utf8')
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => htmlResponse(homeHtml))
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(html).toContain('katalog_promosi')
  })

  it('serves a TITLED page carrying the TSP markers — one shape gate for both tiers (issue #12 A1)', async () => {
    // A healthy titled page can embed the TSP beacon in its detection mode;
    // the browser tier has always served that shape. The plain tier used to
    // sniff markers alone, so this exact body became an AntiBotChallenge —
    // a needs-proxy skip no proxy config resolves (sticky: the sniff still
    // fires through the proxy). Both fetch tiers now read ONE gate.
    const titled =
      '<html><head><title>Katalog Promosi</title></head><body>' +
      '<div id="katalog_promosi"></div><script>window["bobcmn"]="1";</script>/TSPD/</body></html>'
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => htmlResponse(titled))
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(html).toContain('katalog_promosi')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('raises a typed AntiBotChallenge when a 200 body is an F5 policy block (issue #13)', async () => {
    // The 2026-11-05 drift: the edge escalated from the TSP challenge to
    // serving its fixed "Request Rejected" block page over HTTP 200 — a
    // TITLED page the TSP shape gate cannot catch, so the conjunction of
    // its template markers is the plain-tier verdict evidence.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse(f5BlockHtml())
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const exit = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    const error = exitError(exit) as AntiBotChallenge
    expect(error._tag).toBe('AntiBotChallenge')
    expect(error.message).toContain('Request Rejected')
    expect(error.message).toContain('policy-block page')
    expect(error.message).toContain('not a site structure change')
    // Fatal by construction: a block verdict never burns the retry ladder.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not flag a page carrying only ONE F5 marker (issue #13 conjunction guard)', async () => {
    // PR #11 review A1's plain-tier false-positive lesson: a lone
    // "Request Rejected" mention (form errors, copy) must never park a
    // store in a needs-proxy skip — only the full template conjunction is
    // verdict-grade.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse(
        '<html><head><title>Form error</title></head><body>Request Rejected</body></html>'
      )
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://example.com/'))
    expect(html).toContain('Request Rejected')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('serves a large page quoting the F5 template — the A2 size bound caps the conjunction', async () => {
    // Issue #15 A2: a benign page quoting the complete F5 verdict template
    // verbatim (a help/FAQ page) grows with its page; the ~246-byte verdict
    // template does not. Above the 4096-char bound the conjunction is page
    // copy, not the verdict — served, never a sticky needs-proxy skip.
    const quotingCopy =
      '<html><head><title>Help — why was Request Rejected shown?</title></head><body>' +
      '<p>The edge block page reads verbatim: "The requested URL was rejected. Please ' +
      'consult with your administrator. Your support ID is: 123456."</p>' +
      '<p>' +
      'lorem ipsum dolor sit amet '.repeat(500) +
      '</p></body></html>'
    expect(quotingCopy.length).toBeGreaterThan(4096)
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => htmlResponse(quotingCopy))
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://example.com/faq'))
    expect(html).toContain('support ID is: 123456')
    // Fatal-by-construction verdicts never burn the ladder — serving the
    // page re-requests nothing either: exactly one fetch happened.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('routes browser stores through the Tier-2 ladder, not plain fetches', async () => {
    const fetchMock = vi.fn(async () => htmlResponse('<html></html>'))
    const lotteBrowser = fakeBrowserLauncher('<html><body>listing</body></html>')
    const fetcher = createStoreFetcher(browserStore, {
      fetch: fetchMock,
      launcher: lotteBrowser.launcher,
      sleep: async () => {},
    })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(html).toBe('<html><body>listing</body></html>')
    expect(fetchMock).not.toHaveBeenCalled()
    await fetcher.close()
    expect(lotteBrowser.state.closed).toBe(true)
  })

  it('still downloads browser-store images over the plain tier (unblocked CDNs)', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        })
    )
    const fetcher = createStoreFetcher(browserStore, { fetch: fetchMock, sleep: async () => {} })
    const downloaded = await Effect.runPromise(
      fetcher.fetchBytes('https://cdn.example.com/img.jpg')
    )
    expect(Array.from(downloaded.bytes)).toEqual([1, 2, 3])
    expect(downloaded.contentType).toBe('image/jpeg')
    await fetcher.close()
  })

  it('fetchBytes rejects a non-image content-type without retrying', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response('<html>blocked</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    await expect(
      Effect.runPromise(fetcher.fetchBytes('https://example.com/img.jpg'))
    ).rejects.toThrow('Non-image content-type "text/html"')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fetchBytes accepts image, octet-stream, and missing content-types', async () => {
    for (const contentType of ['image/jpeg', 'application/octet-stream', null]) {
      const headers: Record<string, string> = {}
      if (contentType) headers['content-type'] = contentType
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response(new Uint8Array([9]), { status: 200, headers })
      )
      const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
      const downloaded = await Effect.runPromise(
        fetcher.fetchBytes('https://cdn.example.com/img.jpg')
      )
      expect(Array.from(downloaded.bytes)).toEqual([9])
      expect(downloaded.contentType).toBe(contentType)
    }
  })

  it('fetchDocument rejects a 200 HTML challenge page as a typed NotPdfContent', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response('<html>Just a moment...</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.indomaret.co.id/wp-content/uploads/brochure.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as NotPdfContent
    expect(error._tag).toBe('NotPdfContent')
    expect(error.message).toContain('Not a PDF')
    expect(error.message).toContain('text/html')
    expect(error.message).toContain('3c 68 74 6d 6c') // "<html" — names what was received
    // Fatal by construction: a wrong-content response never retries.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fetchDocument accepts a body by its %PDF magic even when mislabeled, and fails an empty one', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    let calls = 0
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      calls++
      return calls === 1
        ? new Response(pdf, { status: 200, headers: { 'content-type': 'text/html' } })
        : new Response('', { status: 200 })
    })
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    // A real PDF behind a wrong content-type header still renders.
    const doc = await Effect.runPromise(
      fetcher.fetchDocument('https://www.indomaret.co.id/wp-content/uploads/brochure.pdf')
    )
    expect(Array.from(doc.bytes)).toEqual(Array.from(pdf))
    // An empty 200 body is not a PDF either.
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.indomaret.co.id/wp-content/uploads/brochure.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as NotPdfContent
    expect(error._tag).toBe('NotPdfContent')
    expect(error.message).toContain('Not a PDF')
  })

  it('routes through the store proxy when the env var is set', async () => {
    process.env.SUPERINDO_PROXY_URL = 'http://proxy:8080'
    try {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit & { proxy?: string }) =>
        htmlResponse('<html></html>')
      )
      const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
      await Effect.runPromise(fetcher.fetchHtml('https://example.com/'))
      const init = fetchMock.mock.calls[0]![1] as RequestInit & { proxy?: string }
      expect(init.proxy).toBe('http://proxy:8080')
    } finally {
      delete process.env.SUPERINDO_PROXY_URL
    }
  })
})

// Issue #218: the document body budget. The 2026-11-22 nightly lost the first
// lotte-grosir-promosi fetch to `FetchTransport: Body read failed …
// TimeoutError: The operation timed out.` — the plain tier's 30 s
// AbortSignal.timeout governs the BODY READ too (issue #190's finding), and a
// 10 MiB brochure PDF is slower than that all-in. The fix bounds the document
// attempt with its own budget (stall window re-armed per chunk, whole-attempt
// total, byte cap) and puts the WHOLE attempt inside the bounded retry
// ladder. The mocks below simulate the runtime faithfully: the stream errors
// with the signal's reason on abort and the server-side drip stops, exactly
// the production teardown Bun showed (verified on 1.4.0, the prod runtime).
describe('fetchDocument document body budget (issue #218)', () => {
  const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]

  function pdfChunk(size: number): Uint8Array {
    const chunk = new Uint8Array(size)
    chunk.set(PDF_MAGIC)
    return chunk
  }

  /**
   * A 200 PDF response whose body drips `chunks` chunks `delayMs` apart. The
   * stream honors the request's abort signal as the runtime does: an aborted
   * attempt errors the stream with the signal's reason (the read rejects —
   * the production shape) and the drip stops (the server sees the teardown).
   */
  function drippingPdf(chunks: number, delayMs: number, bytesPerChunk: number) {
    return (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((resolve) => {
        let stopped = false
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              'abort',
              () => {
                stopped = true
                try {
                  controller.error(
                    init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted')
                  )
                } catch {
                  /* already closed */
                }
              },
              { once: true }
            )
            void (async () => {
              for (let i = 0; i < chunks; i++) {
                if (stopped) return
                await new Promise((resolve) => setTimeout(resolve, delayMs))
                if (stopped) return
                try {
                  controller.enqueue(pdfChunk(bytesPerChunk))
                } catch {
                  return // the stream was torn down mid-drip
                }
              }
              try {
                controller.close()
              } catch {
                /* torn down */
              }
            })()
          },
          cancel() {
            stopped = true
          },
        })
        resolve(
          new Response(stream, { status: 200, headers: { 'content-type': 'application/pdf' } })
        )
      })
  }

  /** A 200 PDF response that sends ONE %PDF chunk and then goes silent — the genuinely stalled body. */
  function stalledPdf() {
    return (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((resolve) => {
        let stopped = false
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(pdfChunk(16 * 1024))
            init?.signal?.addEventListener(
              'abort',
              () => {
                stopped = true
                try {
                  controller.error(
                    init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted')
                  )
                } catch {
                  /* already closed */
                }
              },
              { once: true }
            )
            void (async () => {
              while (!stopped) await new Promise((resolve) => setTimeout(resolve, 10))
            })()
          },
          cancel() {
            stopped = true
          },
        })
        resolve(
          new Response(stream, { status: 200, headers: { 'content-type': 'application/pdf' } })
        )
      })
  }

  /** A response whose HEADERS never arrive — rejects when the attempt aborts. */
  function hungHeaders() {
    return (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true }
        )
      })
  }

  it('a slow-but-progressing document body succeeds under the sized budget', async () => {
    // 40 chunks 10 ms apart ≈ 400 ms TOTAL — deliberately LONGER than the
    // 300 ms stall window while every inter-chunk gap stays far under it.
    // This shape is load-bearing (mutation-pinned): it passes only when the
    // per-chunk stall.touch() re-arm inside readDocumentBody works — delete
    // that call and the one-shot timer fires at ~300 ms mid-drip and THIS
    // pin reddens (the other four #218 pins stay green under that mutation,
    // which is why they cannot protect it). Without the re-arm the fix
    // silently regresses to a 30 s TOTAL budget — fatal for the production
    // shape: 13.19 MiB at the ≥170 KiB/s floor takes ~79 s ≫ the stall
    // window. The OLD all-in bound (timeoutMs 150) would cut this body
    // mid-read and fail the store — that is the #218 production shape; the
    // new budget only reacts to stalls.
    const fetchMock = vi.fn(drippingPdf(40, 10, 16 * 1024))
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep: async () => {},
      timeoutMs: 150, // the old all-in bound — deliberately ignored on this path
      documentBudget: { stallMs: 300, totalMs: 5000 },
    })
    const doc = await Effect.runPromise(
      fetcher.fetchDocument('https://www.lottemart.co.id/media/2314/e87fd17a2353d2bc/orig.pdf')
    )
    expect(doc.bytes.byteLength).toBe(40 * 16 * 1024)
    expect(Array.from(doc.bytes.slice(0, 4))).toEqual(PDF_MAGIC)
    expect(fetchMock).toHaveBeenCalledTimes(1) // progress is never a retry
  })

  it('a genuinely stalled body fails typed and the retry bound holds', async () => {
    const fetchMock = vi.fn(stalledPdf())
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep,
      documentBudget: { stallMs: 200, totalMs: 5000 },
    })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.lottemart.co.id/media/2314/e87fd17a2353d2bc/orig.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as FetchTransport
    expect(error._tag).toBe('FetchTransport')
    expect(error.message).toContain('Document body read timed out')
    expect(error.message).toContain('stall window 200ms')
    // The cause detail names the actual trigger — the stall timer's own
    // abort reason rides the message verbatim.
    expect(error.message).toContain('no progress for 200ms')
    // The whole attempt rides the bounded ladder: 1 initial + 3 retries, then
    // the typed failure — never an unbounded wait on a frozen peer.
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(sleep).toHaveBeenCalledTimes(3)
  })

  it('a slow-drip body that outlives the total attempt cap fails typed on that cap', async () => {
    // 60 chunks 20 ms apart ≈ 1.2 s of continuous progress; the 300 ms total
    // cap ends each attempt first. stallMs 500 > totalMs 300 guarantees the
    // total cap (not the stall) owns the cut — the detail names it.
    const fetchMock = vi.fn(drippingPdf(60, 20, 16 * 1024))
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep: async () => {},
      documentBudget: { stallMs: 500, totalMs: 300 },
    })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.lottemart.co.id/media/2314/e87fd17a2353d2bc/orig.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as FetchTransport
    expect(error._tag).toBe('FetchTransport')
    expect(error.message).toContain('Document body read timed out')
    expect(error.message).toContain('attempt budget 300ms')
    // The cause detail names which bound fired: the total cap's abort reason
    // ("aborted due to timeout" on Bun 1.4.0 / Node ≥18, "The operation timed
    // out" on Bun's fetch-teardown shape) — never the stall wording, which
    // would claim a stall that did not happen.
    expect(error.message).toMatch(/aborted due to timeout|operation timed out/)
    expect(error.message).not.toContain('no progress for')
    expect(fetchMock).toHaveBeenCalledTimes(4) // bounded, like every transport failure
  })

  it('a body past the byte cap fails typed DocumentTooLarge without burning the ladder', async () => {
    // 4 × 512 B against a 1024 B cap: the third chunk crosses it.
    const fetchMock = vi.fn(drippingPdf(4, 5, 512))
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep,
      documentBudget: { stallMs: 1000, totalMs: 5000, maxBytes: 1024 },
    })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.lottemart.co.id/media/2314/e87fd17a2353d2bc/orig.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as DocumentTooLarge
    expect(error._tag).toBe('DocumentTooLarge')
    expect(error.bytes).toBe(1536)
    expect(error.maxBytes).toBe(1024)
    expect(error.message).toContain('1536') // names what was read
    // A bigger body never shrinks on retry — fatal by construction.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('the stall timer bounds the headers phase too — a hung peer never waits out the window', async () => {
    const fetchMock = vi.fn(hungHeaders())
    const fetcher = createFetcher(plainStore, {
      fetch: fetchMock,
      sleep: async () => {},
      documentBudget: { stallMs: 200, totalMs: 5000 },
    })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchDocument('https://www.lottemart.co.id/media/2314/e87fd17a2353d2bc/orig.pdf')
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as FetchTransport
    expect(error._tag).toBe('FetchTransport')
    expect(error.message).toContain('Document body read timed out')
    expect(error.message).toContain('no progress for 200ms')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

// Issue #25: the Next.js server-action POST (order.lottemart.co.id). One
// optional capability on the plain tier riding the SAME machinery as
// fetchHtml — the tests below pin the exact wire shape, the jar/proxy
// ride-along, the retry and challenge semantics, and the browser tier's
// deliberate omission (the escape hatch is deliberately unbuilt).
describe('fetchAction (issue #25: Next.js server-action POST)', () => {
  const body = JSON.stringify(['U2FsdGVkX1+capturedEnvelope=='])

  it('sends the exact Next-Action wire shape on the POST', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse('0:["$@1",["build",null]]', { 'content-type': 'text/x-component' })
    )
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const text = await Effect.runPromise(
      fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
        actionId: '1824716dcdb994f7b4b884ce14283133893cd982',
        body,
      })
    )
    expect(text).toContain('$@1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('https://order.lottemart.co.id/promo-detail/harga-spesial')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(body)
    const headers = init.headers as Record<string, string>
    // The action-specific headers, exactly as the server action contract wants.
    expect(headers['Next-Action']).toBe('1824716dcdb994f7b4b884ce14283133893cd982')
    expect(headers['Content-Type']).toBe('text/plain;charset=UTF-8')
    expect(headers['Accept']).toBe('text/x-component')
    // The realistic-Chrome defaults still ride along under the action headers.
    expect(headers['User-Agent']).toBe(DEFAULT_HEADERS['User-Agent'])
    expect(headers['Accept-Language']).toBe('id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7')
  })

  it('forwards the cookie jar the preceding GET warmed (the incap cookie handoff)', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'set-cookie': 'visid_incap_1=abc; Path=/; Domain=.lottemart.co.id' },
        })
      }
      return htmlResponse('0:["$@1"]', { 'content-type': 'text/x-component' })
    })
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    await Effect.runPromise(
      fetcher.fetchHtml('https://order.lottemart.co.id/promo-detail/harga-spesial')
    )
    await Effect.runPromise(
      fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
        actionId: 'a'.repeat(40),
        body,
      })
    )
    const postHeaders = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >
    expect(postHeaders.Cookie).toBe('visid_incap_1=abc')
  })

  it('rides the store proxy like every other plain-tier request', async () => {
    process.env.LOTTE_PROXY_URL = 'http://residential-proxy.example:8080'
    try {
      const lotteGrosir: StoreConfig = {
        ...plainStore,
        slug: 'lotte-grosir',
        proxyEnv: 'LOTTE_PROXY_URL',
      }
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit & { proxy?: string }) =>
        htmlResponse('0:["$@1"]', { 'content-type': 'text/x-component' })
      )
      const fetcher = createFetcher(lotteGrosir, { fetch: fetchMock, sleep: async () => {} })
      await Effect.runPromise(
        fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
          actionId: 'a'.repeat(40),
          body,
        })
      )
      const init = fetchMock.mock.calls[0]![1] as RequestInit & { proxy?: string }
      expect(init.proxy).toBe('http://residential-proxy.example:8080')
    } finally {
      delete process.env.LOTTE_PROXY_URL
    }
  })

  it('retries transient 500s on the POST and succeeds', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      return calls < 2 ? new Response('nope', { status: 500 }) : htmlResponse('0:["$@1"]')
    })
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    const text = await Effect.runPromise(
      fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
        actionId: 'a'.repeat(40),
        body,
      })
    )
    expect(text).toContain('$@1')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('fails fast on a fatal 404 — a rotated action id burns no ladder', async () => {
    const fetchMock = vi.fn(async () => new Response('gone', { status: 404 }))
    const sleep = vi.fn(async () => {})
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep, retries: 3, backoffMs: 1 })
    await expect(
      Effect.runPromise(
        fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
          actionId: 'a'.repeat(40),
          body,
        })
      )
    ).rejects.toThrow('HTTP 404')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('raises a typed AntiBotChallenge when a 200 body is a challenge — access, never structure', async () => {
    const fetchMock = vi.fn(async () => htmlResponse(challengeHtml()))
    const fetcher = createFetcher(plainStore, { fetch: fetchMock, sleep: async () => {} })
    const exit = await Effect.runPromiseExit(
      fetcher.fetchAction!('https://order.lottemart.co.id/promo-detail/harga-spesial', {
        actionId: 'a'.repeat(40),
        body,
      })
    )
    const error = exitError(exit) as AntiBotChallenge
    expect(error._tag).toBe('AntiBotChallenge')
    expect(error.message).toContain('not a site structure change')
    // Fatal by construction: a challenge verdict never burns the retry ladder.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the browser tier OMITS the capability — the escape hatch is deliberately unbuilt', async () => {
    const fetchMock = vi.fn(async () => htmlResponse('<html></html>'))
    const lotteBrowser = fakeBrowserLauncher('<html><body>listing</body></html>')
    const fetcher = createStoreFetcher(browserStore, {
      fetch: fetchMock,
      launcher: lotteBrowser.launcher,
      sleep: async () => {},
    })
    expect(fetcher.fetchAction).toBeUndefined()
    await fetcher.close()
  })
})

// Issue #130: the hari-hari egress rides Apify Proxy residential through the
// storeProxyUrl seam (the composed URL in init.proxy — Bun's fetch parses the
// userinfo credentials). A proxy auth failure (401/407) must fail the store
// the same clean typed way any access failure does (#169 isolation): both are
// permanent client statuses, so the ladder is not burned and neither the
// composed credential nor the typed failure carries the key.
describe('proxy auth failure mapping (issue #130)', () => {
  const FAKE_KEY = 'fake-apify-key-harihari'
  const apifyStore: StoreConfig = {
    ...plainStore,
    slug: 'hari-hari',
    proxyEnv: 'HARIHARI_PROXY_URL',
    apifyKeyEnv: 'HARIHARI_APIFY_KEY',
  }

  function setApifyEnv(): void {
    process.env.HARIHARI_APIFY_KEY = FAKE_KEY
    delete process.env.HARIHARI_PROXY_URL
  }

  function restoreEnv(): void {
    delete process.env.HARIHARI_APIFY_KEY
    delete process.env.HARIHARI_PROXY_URL
  }

  it('composes the proxy onto the request and maps a 407 to the typed status, failing fast', async () => {
    setApifyEnv()
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit & { proxy?: string }) =>
          new Response('proxy auth required', { status: 407 })
      )
      const sleep = vi.fn(async () => {})
      const fetcher = createFetcher(apifyStore, {
        fetch: fetchMock,
        sleep,
        retries: 3,
        backoffMs: 1,
      })
      const exit = await Effect.runPromiseExit(fetcher.fetchHtml('https://x.com/hariharips'))
      const error = exitError(exit) as FetchHttpStatus
      expect(error._tag).toBe('FetchHttpStatus')
      expect(error.status).toBe(407)
      // 407 can never succeed on retry: one attempt, no backoff — a bad key
      // fails the store cleanly instead of storming the proxy.
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
      // The composed proxy rides the request init (the fake key is a fixture;
      // the session is per-run and charset-safe).
      const init = fetchMock.mock.calls[0]![1] as RequestInit & { proxy?: string }
      expect(init.proxy).toContain('groups-RESIDENTIAL,session-')
      expect(init.proxy).toContain('@proxy.apify.com:8000')
      expect(init.proxy).toContain(encodeURIComponent(FAKE_KEY))
      // The typed failure names the target, never the proxy credential.
      expect(error.message).toContain('https://x.com/hariharips')
      expect(error.message).not.toContain(FAKE_KEY)
      expect(error.message).not.toContain('proxy.apify.com')
    } finally {
      restoreEnv()
    }
  })

  it('maps a 401 the same way — one attempt, typed, no credential in the failure', async () => {
    setApifyEnv()
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit & { proxy?: string }) =>
          new Response('unauthorized', { status: 401 })
      )
      const sleep = vi.fn(async () => {})
      const fetcher = createFetcher(apifyStore, {
        fetch: fetchMock,
        sleep,
        retries: 3,
        backoffMs: 1,
      })
      const exit = await Effect.runPromiseExit(
        fetcher.fetchHtml('https://cdn.syndication.twimg.com/tweet-result')
      )
      const error = exitError(exit) as FetchHttpStatus
      expect(error._tag).toBe('FetchHttpStatus')
      expect(error.status).toBe(401)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
      expect(error.message).not.toContain(FAKE_KEY)
    } finally {
      restoreEnv()
    }
  })
})

// Issue #179: yogya's Tier-3 egress (YOGYA_APIFY_KEY > YOGYA_PROXY_URL >
// direct) rides ONLY the challenge-gated HTML surface — the browser tier the
// dispatch hands every fetchHtml/fetchRendered to. The CDN catalogue-image
// and document downloads ride the plain tier, and the proxyHtmlOnly scope
// guard keeps that tier DIRECT: the mno.yogyagroup.com JPGs (~19 MB/run) must
// not ride the ~$8/GB residential proxy (the CDN is not challenge-gated).
describe('yogya image tier stays direct (issue #179 scope guard)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  // The real yogya config entry (browser strategy, apifyKeyEnv +
  // proxyHtmlOnly — pinned in yogya.test.ts).
  function yogya(): StoreConfig {
    return storeBySlug(loadConfig(), 'yogya')!
  }

  function setYogyaEnv(): void {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  function restoreEnv(): void {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  it('the image and document tiers resolve NO proxy even when the Apify key is set', async () => {
    setYogyaEnv()
    try {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit & { proxy?: string }) =>
        _url.endsWith('.pdf')
          ? new Response('%PDF-1.4 test', { status: 200 })
          : new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      )
      const fetcher = createStoreFetcher(yogya(), {
        fetch: fetchMock,
        launcher: fakeBrowserLauncher('<html><body>hub</body></html>').launcher,
        sleep: async () => {},
      })
      const initOf = (call: number) =>
        (fetchMock.mock.calls[call]![1] ?? {}) as RequestInit & { proxy?: string }
      // The catalogue JPGs go out DIRECT — no init.proxy, the ~19 MB/run
      // volume never reaches the residential proxy.
      await Effect.runPromise(
        fetcher.fetchBytes('https://mno.yogyagroup.com/production/digital-catalogue/47/p1.jpg')
      )
      expect(initOf(0).proxy).toBeUndefined()
      // Documents too (same plain tier, same scope).
      await Effect.runPromise(
        fetcher.fetchDocument('https://mno.yogyagroup.com/production/digital-catalogue/47/p2.pdf')
      )
      expect(initOf(1).proxy).toBeUndefined()
      await fetcher.close()
    } finally {
      restoreEnv()
    }
  })

  it('the control: hari-hari (no proxyHtmlOnly) keeps its media tier on the composed proxy (#130)', async () => {
    // The SAME dispatch, hari-hari's real entry (no proxyHtmlOnly): its
    // X-facing media rides the composed proxy as #130 shipped it. The
    // directness above is the yogya flag's decision, not a dispatch-wide
    // behavior change.
    process.env.HARIHARI_APIFY_KEY = 'fake-apify-key-harihari'
    delete process.env.HARIHARI_PROXY_URL
    try {
      const hariHari = storeBySlug(loadConfig(), 'hari-hari')!
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit & { proxy?: string }) =>
          new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      )
      const fetcher = createStoreFetcher(hariHari, {
        fetch: fetchMock,
        launcher: fakeBrowserLauncher('<html><body>profile</body></html>').launcher,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchBytes('https://pbs.twimg.com/media/abc?format=jpg'))
      const init = fetchMock.mock.calls[0]![1] as RequestInit & { proxy?: string }
      expect(init.proxy).toContain('groups-RESIDENTIAL,session-hari_hari')
      expect(init.proxy).toContain('@proxy.apify.com:8000')
      await fetcher.close()
    } finally {
      delete process.env.HARIHARI_APIFY_KEY
      delete process.env.HARIHARI_PROXY_URL
    }
  })

  it('a persisting challenge still escalates typed, and no key material reaches the failure or logs', async () => {
    // The Tier-2 ladder's shape is untouched (#130 shipped the wiring): with
    // the Apify key configured the browser navigations ride the composed
    // residential URL (playwrightLauncher receives storeProxyUrl), and the
    // escalation covers exactly the challenge that persists THROUGH it —
    // typed BrowserTierRequired, one navigation, no retry storm (#417).
    setYogyaEnv()
    try {
      const logs: string[] = []
      const { launcher, state } = fakeBrowserLauncher(challengeHtml())
      const fetcher = createStoreFetcher(yogya(), {
        fetch: vi.fn(),
        launcher,
        retries: 3,
        backoffMs: 1,
        sleep: async () => {},
        log: (message) => logs.push(message),
      })
      const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure)
      expect(error).toBeInstanceOf(BrowserTierRequired)
      // The verdict is a Tier-3 decision, not a retry: one navigation even
      // though the settle window polled the page (the challenge persisted
      // through every read the fake served).
      expect(state.navigations.length).toBe(1)
      // The typed failure names the target and the tier verdict — never the
      // composed credential (env-name-only discipline, #133).
      const message = (error as Error).message
      expect(message).toContain('https://www.yogyagroup.com/')
      expect(message).not.toContain(FAKE_KEY)
      expect(message).not.toContain('proxy.apify.com')
      expect(message).not.toContain('groups-RESIDENTIAL')
      // The settle/escalation logs scrub the same way.
      const logged = logs.join('\n')
      expect(logged).not.toContain(FAKE_KEY)
      expect(logged).not.toContain('proxy.apify.com')
      await fetcher.close()
    } finally {
      restoreEnv()
    }
  })

  it('the composed proxy reaches the browser tier through the unchanged #130 wiring', () => {
    // The browser tier's proxy is `playwrightLauncher({ proxyUrl:
    // storeProxyUrl(store) })` inside createBrowserFetcher — unchanged by
    // this PR — and the fake launcher makes the launch URL unobservable. The
    // two contract halves the wiring composes are pinned separately (the
    // composition in config.test.ts, the Chromium split in browser.test.ts);
    // here the yogya-shaped store's effective Tier-3 URL is re-pinned as the
    // shared composer's output so a forked composition cannot slip in
    // unnoticed between those layers.
    setYogyaEnv()
    try {
      const composed = storeProxyUrl(yogya())!
      const session = /session-([^:@]+):/.exec(composed)![1]!
      expect(composed).toBe(apifyProxyUrl({ key: FAKE_KEY, session }))
      expect(session.startsWith('yogya_')).toBe(true)
    } finally {
      restoreEnv()
    }
  })
})

// Issue #179: the 401/407 machinery mirror (#130's proven mapping) on the
// real yogya store shape. In production yogya's plain tier is DIRECT (the
// scope guard above), so a proxy auth failure surfaces on the HTML tier as a
// Chromium navigation error — a bounded, credential-free FetchTransport; the
// test rides the explicit proxyUrl override (the CreateFetcherOptions test
// seam) to pin that ANY proxied request on this store still maps proxy auth
// failures to the fast typed status: one attempt, no retry storm, no key
// material in the failure (#169 per-store isolation).
describe('proxy auth failure mapping for yogya (issue #179)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'

  function yogya(): StoreConfig {
    return storeBySlug(loadConfig(), 'yogya')!
  }

  function restoreEnv(): void {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  function authFailureFetcher(
    fetchMock: (url: string, init?: RequestInit & { proxy?: string }) => Promise<Response>,
    sleep: (ms: number) => Promise<void>
  ): StoreFetcher {
    return createFetcher(yogya(), {
      fetch: fetchMock,
      sleep,
      retries: 3,
      backoffMs: 1,
      // Explicit composed override (the test seam) — the plain tier the
      // dispatch builds for yogya is direct; the machinery under test is the
      // shared request() path any proxied tier rides.
      proxyUrl: apifyProxyUrl({ key: FAKE_KEY, session: 'yogya_test' }),
    })
  }

  it('maps a 407 to the typed status — one attempt, no backoff, no credential', async () => {
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit & { proxy?: string }) =>
          new Response('proxy auth required', { status: 407 })
      )
      const sleep = vi.fn(async () => {})
      const fetcher = authFailureFetcher(fetchMock, sleep)
      const exit = await Effect.runPromiseExit(
        fetcher.fetchHtml('https://promo.yogyagroup.com/promo?id=47')
      )
      const error = exitError(exit) as FetchHttpStatus
      expect(error._tag).toBe('FetchHttpStatus')
      expect(error.status).toBe(407)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
      // The composed proxy rides the request init (fixture key; session is
      // the explicit test one).
      const init = fetchMock.mock.calls[0]![1] as RequestInit & { proxy?: string }
      expect(init.proxy).toContain('groups-RESIDENTIAL,session-yogya_test')
      expect(init.proxy).toContain('@proxy.apify.com:8000')
      // The typed failure names the target, never the proxy credential.
      expect(error.message).toContain('https://promo.yogyagroup.com/promo?id=47')
      expect(error.message).not.toContain(FAKE_KEY)
      expect(error.message).not.toContain('proxy.apify.com')
    } finally {
      restoreEnv()
    }
  })

  it('maps a 401 the same way — one attempt, typed, no credential in the failure', async () => {
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit & { proxy?: string }) =>
          new Response('unauthorized', { status: 401 })
      )
      const sleep = vi.fn(async () => {})
      const fetcher = authFailureFetcher(fetchMock, sleep)
      const exit = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
      const error = exitError(exit) as FetchHttpStatus
      expect(error._tag).toBe('FetchHttpStatus')
      expect(error.status).toBe(401)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
      expect(error.message).not.toContain(FAKE_KEY)
      expect(error.message).not.toContain('proxy.apify.com')
    } finally {
      restoreEnv()
    }
  })
})

// Issue #179 follow-up (yogya hub navigation timeouts): the DISPATCH hands
// the browser tier an escalation launcher, so a hub navigation that times out
// through the primary session gets ONE bounded Tier-3 attempt and the run
// progresses on the escalated DOM — the yogya-shaped end-to-end of the
// browser-layer suite. Fake key: a fixture, never a secret.
describe('yogya dispatch escalation on hub transport timeouts (issue #179 follow-up)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  const HUB = 'https://www.yogyagroup.com/'

  function yogya(): StoreConfig {
    return storeBySlug(loadConfig(), 'yogya')!
  }

  it('a timed-out hub navigation escalates once and the store progresses with the labeled evidence', async () => {
    const apifyBackup = process.env.YOGYA_APIFY_KEY
    const proxyBackup = process.env.YOGYA_PROXY_URL
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
    try {
      const gotoTimeout = (): Error => {
        const error = new Error('goto: Timeout 30000ms exceeded')
        error.name = 'TimeoutError'
        return error
      }
      let primaryGotos = 0
      const primaryLauncher: BrowserLauncher = {
        launch: async () => ({
          newPage: async () => ({
            goto: async () => {
              primaryGotos++
              throw gotoTimeout()
            },
            waitFor: async () => {},
            content: async () => '<html><body>unreachable</body></html>',
            close: async () => {},
          }),
          close: async () => {},
        }),
      }
      const escalation = fakeBrowserLauncher(
        '<html><body>hub served through the Tier-3 session</body></html>'
      )
      const logs: string[] = []
      const fetcher = createStoreFetcher(yogya(), {
        fetch: vi.fn(),
        launcher: primaryLauncher,
        escalationLauncher: escalation.launcher,
        retries: 1,
        backoffMs: 1,
        sleep: async () => {},
        log: (message) => logs.push(message),
      })
      const html = await Effect.runPromise(fetcher.fetchHtml(HUB))
      // The escalation saved the hub fetch — the run progresses.
      expect(html).toContain('hub served through the Tier-3 session')
      expect(primaryGotos).toBe(2)
      expect(escalation.state.navigations.length).toBe(1)
      // The evidence names the env var in effect, by NAME only.
      const logged = logs.join('\n')
      expect(logged).toContain('[proxy=per-store (YOGYA_APIFY_KEY)]')
      expect(logged).toContain('Tier-3 escalation navigation succeeded')
      expect(logged).not.toContain(FAKE_KEY)
      expect(logged).not.toContain('proxy.apify.com')
      expect(logged).not.toContain('groups-RESIDENTIAL')
      await fetcher.close()
    } finally {
      if (apifyBackup === undefined) delete process.env.YOGYA_APIFY_KEY
      else process.env.YOGYA_APIFY_KEY = apifyBackup
      if (proxyBackup === undefined) delete process.env.YOGYA_PROXY_URL
      else process.env.YOGYA_PROXY_URL = proxyBackup
    }
  })
})
