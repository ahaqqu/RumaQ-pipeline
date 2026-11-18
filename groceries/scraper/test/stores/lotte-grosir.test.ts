// Lotte Grosir catalog plugin tests (issue #25). Fixtures were captured from
// the live host 2026-11-16 (promo-page.html, page-chunk.js, key-chunk.js
// excerpt, page-1-flight.txt + its decrypted page-1-items.json and the
// byte-exact crypto-vector.json); the flight/item negative variants are
// reproduced. Fake fetchAction servers build REAL encrypted flights with the
// pinned key, so every listItems test exercises the decrypt path the wire
// uses.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  buildActionPayload,
  buildCandidates,
  createLotteGrosirPlugin,
  encryptActionPayload,
  extractActionIds,
  extractAesKey,
  extractChunkUrl,
  extractKeyChunkUrl,
  MAX_CANDIDATE_ATTEMPTS,
  PAGE_SIZE,
  parseFlightResponse,
  PINNED_ACTION_ID,
  PINNED_AES_KEY,
  PROMO_URL,
  toCatalogItem,
  type GrosirProductRecord,
} from '../../src/stores/lotte-grosir.js'
import {
  AntiBotChallenge,
  FetchHttpStatus,
  MaxPagesExceeded,
  ScrapeStructureError,
  type FetchError,
} from '../../src/fetch/errors.js'
import { decryptCryptoJsAes, encryptCryptoJsAes } from '../../src/util/cryptojs-aes.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { exitError, fullFetchContext } from '../helpers.js'
import type { FetchContext } from '../../src/stores/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/lotte-grosir', name), 'utf8')
}

const promoPageHtml = loadFixture('promo-page.html')
const pageChunkJs = loadFixture('page-chunk.js')
const keyChunkJs = loadFixture('key-chunk.js')
const page1Flight = loadFixture('page-1-flight.txt')
const page1Records = (
  JSON.parse(loadFixture('page-1-items.json')) as {
    data: { product: { data: GrosirProductRecord[] } }
  }
).data.product.data

/** A plugin under test, built from the (order-mode) config entry. */
function plugin() {
  return createLotteGrosirPlugin(storeBySlug(loadConfig(), 'lotte-grosir')!)
}

/**
 * The degraded key-resolution warning's stable prefix (fires when BOTH the
 * page chunk and the shared api-client chunk yield no key candidate).
 */
const EXPECTED_NO_KEY_WARNING = 'no AES-key candidate in the promo page chunk'

/**
 * Build a REAL flight text for a fake page: the envelope is encrypted with
 * the given key (the pinned one by default) and rides `2:T<hexlen>,` exactly
 * as the server's does.
 */
function fakeFlight(
  records: GrosirProductRecord[],
  totalItems: number,
  key: string = PINNED_AES_KEY
): string {
  const envelope = {
    status: true,
    message: 'Request successful',
    data: { product: { totalItems, data: records } },
  }
  const blob = encryptCryptoJsAes(key, JSON.stringify(envelope))
  return `0:["$@1",["build",null]]\n2:T${blob.length.toString(16)},${blob}\n`
}

/** Wrap a raw blob into the flight's `2:T<hexlen>,` line shape. */
function flightTextFor(blob: string): string {
  return `2:T${blob.length.toString(16)},${blob}\n`
}

function record(name: string, sale: string, normal: string): GrosirProductRecord {
  return { prod_nm: name, sale_prc: sale, normal_prc: normal, bblm_flag: false }
}

/** A scripted fetchAction: keyed by page number (parsed from the request body). */
interface ScriptedAction {
  calls: { actionId: string; body: string; page: number }[]
  respond: (
    page: number,
    call: { actionId: string; body: string }
  ) => Effect.Effect<string, FetchError>
}

function scriptedFetchAction(
  respond: ScriptedAction['respond'],
  options: { keys?: readonly string[] } = {}
): {
  fetchAction: NonNullable<FetchContext['fetchAction']>
  calls: ScriptedAction['calls']
} {
  const keys = options.keys ?? [PINNED_AES_KEY]
  const calls: ScriptedAction['calls'] = []
  const fetchAction: NonNullable<FetchContext['fetchAction']> = (url, opts) =>
    Effect.suspend(() => {
      // The fake server decrypts the request envelope exactly like the real
      // one (the page number rides the encrypted payload, not the wire), trying
      // each key it knows. A candidate whose body was encrypted with a FOREIGN
      // key cannot be read here — page 0 marks "the fake could not decrypt
      // this request", which is itself true to the wire (a server decrypts
      // with its own key).
      let page = 0
      for (const key of keys) {
        try {
          page = (
            JSON.parse(decryptCryptoJsAes(key, JSON.parse(opts.body)[0] as string)) as {
              page: number
            }
          ).page
          break
        } catch {
          // Not this key — try the next (page 0 when none decrypt).
        }
      }
      const call = { actionId: opts.actionId, body: opts.body, page }
      calls.push(call)
      return respond(call.page, opts)
    })
  return { fetchAction, calls }
}

/** The happy-path context: captured GET fixtures + a fully-served fake action. */
function happyContext(
  options: {
    totalItems?: number
    maxPages?: number
    onAction?: (page: number) => Effect.Effect<string, FetchError> | undefined
  } = {}
) {
  const totalItems = options.totalItems ?? 790
  const scripted = scriptedFetchAction((page) => {
    const forced = options.onAction?.(page)
    if (forced) return forced
    const first = page === 1 ? page1Records[0]! : record(`PROD P${page} 100 GR`, '1700', '2100')
    return Effect.succeed(
      fakeFlight([first, record(`PROD P${page} B 200 GR`, '10000', '12000')], totalItems)
    )
  })
  const ctx = fullFetchContext({
    runStartedAt: '2026-11-16T00:00:00Z',
    fetchHtml: (url: string) => {
      if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
      if (url.includes('page-')) return Effect.succeed(pageChunkJs)
      if (url.includes('9853-')) return Effect.succeed(keyChunkJs)
      return Effect.die(new Error(`unexpected fetchHtml(${url})`))
    },
    fetchAction: scripted.fetchAction,
  })
  return { ctx, scripted }
}

describe('buildActionPayload / encryptActionPayload', () => {
  it('builds the exact three-key payload the server action reads', () => {
    expect(buildActionPayload('06007', 'harga-spesial', 1)).toBe(
      '{"str_cd":"06007","slug":"harga-spesial","page":1}'
    )
  })

  it('wraps the AES envelope in the one-element JSON array the wire carries', () => {
    const payload = buildActionPayload('06007', 'harga-spesial', 1)
    const body = encryptActionPayload(PINNED_AES_KEY, payload)
    const parsed = JSON.parse(body) as [string]
    expect(parsed).toHaveLength(1)
    // The envelope decrypts back to the payload — the server's view.
    expect(decryptCryptoJsAes(PINNED_AES_KEY, parsed[0]!)).toBe(payload)
  })
})

describe('extractChunkUrl', () => {
  it('finds the page-chunk URL in the CAPTURED promo page', () => {
    expect(extractChunkUrl(promoPageHtml)).toBe(
      '/_next/static/chunks/app/promo-detail/%5Bpromo_id%5D/page-7d0d6fe0d431e05c.js'
    )
  })

  it('returns null for a page without the chunk grammar', () => {
    expect(extractChunkUrl('<html><body>spinner</body></html>')).toBeNull()
  })
})

describe('extractKeyChunkUrl — the shared api-client chunk the HTML references', () => {
  it('finds the 9853 chunk URL in the CAPTURED promo page (the key-chunk GET source)', () => {
    // Probe 2026-11-16: the AES key + its marker live in webpack chunk 9853
    // (the api-client module); the page HTML's initial <script> list carries
    // its URL, so ONE extra GET resolves the key at runtime.
    expect(extractKeyChunkUrl(promoPageHtml)).toBe('/_next/static/chunks/9853-1432e197ba8a1cfb.js')
  })

  it('returns null for a page without the 9853 grammar (degrades to warn+pin)', () => {
    expect(extractKeyChunkUrl('<html><body>spinner</body></html>')).toBeNull()
  })
})

describe('extractActionIds', () => {
  it('finds the pinned action id in the CAPTURED page chunk', () => {
    expect(extractActionIds(pageChunkJs)).toEqual([PINNED_ACTION_ID])
  })

  it('keeps order, dedupes, and ignores non-40-hex literals', () => {
    const chunk =
      `"${PINNED_ACTION_ID}" "zzzz" "${PINNED_ACTION_ID}" "aabbccddeeff00112233445566778899aabbccdd" ` +
      '"aabbccddeeff00112233445566778899aabbccd" '
    expect(extractActionIds(chunk)).toEqual([
      PINNED_ACTION_ID,
      'aabbccddeeff00112233445566778899aabbccdd',
    ])
  })
})

describe('extractAesKey', () => {
  it('finds the key next to the marker in the CAPTURED api-client chunk excerpt', () => {
    expect(extractAesKey(keyChunkJs)).toBe(PINNED_AES_KEY)
  })

  it('returns null on the CAPTURED page chunk — the disclosed build shape', () => {
    // The promo page chunk quotes the action id but carries NO key and NO
    // marker (the key lives in the shared api-client chunk on this build) —
    // the plugin warns and pins instead of mistaking the action id for a key.
    expect(extractAesKey(pageChunkJs)).toBeNull()
  })

  it('never mistakes a pure-hex action id for the key', () => {
    const chunk =
      `"${PINNED_ACTION_ID}" "NEXT_PUBLIC_SECRET_KEY is not set!" ` + `"${PINNED_AES_KEY}"`
    expect(extractAesKey(chunk)).toBe(PINNED_AES_KEY)
  })

  it('prefers the literal nearest the marker inside the window', () => {
    const decoy = 'Kk1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPZ'
    const near = 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    const chunk = `"${decoy}" ${'x'.repeat(3000)} "NEXT_PUBLIC_SECRET_KEY is not set!" ${'y'.repeat(50)} "${near}"`
    expect(extractAesKey(chunk)).toBe(near)
  })
})

describe('parseFlightResponse', () => {
  it('decrypts the CAPTURED page-1 flight to 790 items across 20 records', () => {
    const parsed = parseFlightResponse(page1Flight, PINNED_AES_KEY)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.totalItems).toBe(790)
    expect(parsed.records).toHaveLength(20)
    expect(parsed.records[0]!.prod_nm).toContain('BUKRIM')
  })

  it('rejoins a line-wrapped blob (the reproduced wrapped fixture)', () => {
    const parsed = parseFlightResponse(loadFixture('flight-wrapped-blob.txt'), PINNED_AES_KEY)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.records).toHaveLength(20)
  })

  it('classifies a flight with no T chunk as no-blob (churn, not a throw)', () => {
    expect(parseFlightResponse(loadFixture('flight-missing-blob.txt'), PINNED_AES_KEY)).toEqual({
      ok: false,
      reason: 'no-blob',
    })
  })

  it('classifies a non-envelope T chunk as decrypt-failed', () => {
    expect(parseFlightResponse(loadFixture('flight-bad-blob.txt'), PINNED_AES_KEY)).toEqual({
      ok: false,
      reason: 'decrypt-failed',
    })
  })

  it('classifies a valid envelope of the wrong shape as bad-shape', () => {
    const wrong = encryptCryptoJsAes(PINNED_AES_KEY, JSON.stringify({ status: false }))
    const flight = `2:T${wrong.length.toString(16)},${wrong}\n`
    expect(parseFlightResponse(flight, PINNED_AES_KEY)).toEqual({
      ok: false,
      reason: 'bad-shape',
    })
  })

  it('walks EVERY T chunk — a decoy chunk before the item blob does not stop it', () => {
    // The parser's contract (the disclosed deviation): the first
    // decrypt+shape match wins, so an unrelated or undecryptable T chunk
    // ahead of the item blob is walked past, not fatal.
    const decoy = Buffer.from('this is not an openssl envelope at all').toString('base64')
    const real = encryptCryptoJsAes(
      PINNED_AES_KEY,
      JSON.stringify({
        status: true,
        data: { product: { totalItems: 1, data: [record('WALKED PAST 100 GR', '1700', '2100')] } },
      })
    )
    const flight =
      `2:T${decoy.length.toString(16)},${decoy}\n` + `3:T${real.length.toString(16)},${real}\n`
    const parsed = parseFlightResponse(flight, PINNED_AES_KEY)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.records).toHaveLength(1)
    expect(parsed.records[0]!.prod_nm).toContain('WALKED PAST')
  })

  it('the empty-data variant parses ok with zero records (the plugin churns it)', () => {
    const envelope = JSON.parse(loadFixture('empty-data.json')) as Record<string, unknown>
    const blob = encryptCryptoJsAes(PINNED_AES_KEY, JSON.stringify(envelope))
    const parsed = parseFlightResponse(`2:T${blob.length.toString(16)},${blob}\n`, PINNED_AES_KEY)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.records).toHaveLength(0)
    expect(parsed.totalItems).toBe(0)
  })
})

describe('toCatalogItem — the record → CatalogItem mapping', () => {
  it('maps the first CAPTURED record: price, differing originalPrice, page URL', () => {
    const parsed = toCatalogItem(page1Records[0]!, `${PROMO_URL}?page=1`)
    expect(parsed.kind).toBe('item')
    if (parsed.kind !== 'item') return
    expect(parsed.item).toEqual({
      name: 'BUKRIM CREAM DET JERUK NIPIS 140 GR',
      brand: null,
      unit: null,
      price: 1700,
      originalPrice: 2100,
      promoLabels: null,
      period: null,
      pageUrl: `${PROMO_URL}?page=1`,
    })
  })

  it('never emits originalPrice equal to price (SC2, the active rule)', () => {
    const parsed = toCatalogItem(record('X 100 GR', '1700', '1700'), `${PROMO_URL}?page=2`)
    expect(parsed.kind).toBe('item')
    if (parsed.kind !== 'item') return
    expect(parsed.item.price).toBe(1700)
    expect(parsed.item.originalPrice).toBeNull()
  })

  it('an unusable normal_prc degrades originalPrice to null, never rejects the row', () => {
    const parsed = toCatalogItem(
      { prod_nm: 'X 100 GR', sale_prc: '1700', normal_prc: 'n/a', bblm_flag: false },
      `${PROMO_URL}?page=2`
    )
    expect(parsed.kind).toBe('item')
    if (parsed.kind !== 'item') return
    expect(parsed.item.originalPrice).toBeNull()
  })

  it('a non-numeric sale_prc is a typed price_invalid reject, dropped at parse', () => {
    const parsed = toCatalogItem(
      { prod_nm: 'X 100 GR', sale_prc: '', normal_prc: '2100', bblm_flag: false },
      `${PROMO_URL}?page=2`
    )
    expect(parsed).toEqual({ kind: 'reject', reason: 'price_invalid', name: 'X 100 GR' })
  })

  it('thousand-separated price strings still parse (IDR grammar, not parseInt)', () => {
    const parsed = toCatalogItem(record('X 100 GR', '1.700', '2.100'), `${PROMO_URL}?page=2`)
    expect(parsed.kind).toBe('item')
    if (parsed.kind !== 'item') return
    expect(parsed.item.price).toBe(1700)
    expect(parsed.item.originalPrice).toBe(2100)
  })

  it('a bblm record is the typed bblm_tier_pricing reject — never a guessed price', () => {
    const bblm = JSON.parse(loadFixture('bblm-item.json')) as GrosirProductRecord
    const parsed = toCatalogItem(bblm, `${PROMO_URL}?page=2`)
    expect(parsed).toEqual({
      kind: 'reject',
      reason: 'bblm_tier_pricing',
      name: 'SAMPLE GROSIR TIERED BUY 2 3 140 GR',
    })
  })

  it('a record without a usable name is name_too_short', () => {
    expect(toCatalogItem({ sale_prc: '1700' }, `${PROMO_URL}?page=2`)).toEqual({
      kind: 'reject',
      reason: 'name_too_short',
      name: null,
    })
  })
})

describe('buildCandidates — runtime first, pinned pair last, cap 3', () => {
  it('healthy resolution: one candidate, one attempt', () => {
    expect(buildCandidates([PINNED_ACTION_ID], null)).toEqual([
      { actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY },
    ])
  })

  it('today’s build shape: key unresolved → runtime id + pinned key, then the pinned pair', () => {
    const candidates = buildCandidates(['a'.repeat(40)], null)
    expect(candidates).toEqual([
      { actionId: 'a'.repeat(40), key: PINNED_AES_KEY },
      { actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY },
    ])
  })

  it('rotated build: runtime pair first, pinned pair reachable within the cap', () => {
    const candidates = buildCandidates(
      ['b'.repeat(40)],
      'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    )
    expect(candidates).toEqual([
      { actionId: 'b'.repeat(40), key: 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ' },
      { actionId: 'b'.repeat(40), key: PINNED_AES_KEY },
      { actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY },
    ])
    expect(candidates).toHaveLength(MAX_CANDIDATE_ATTEMPTS)
  })

  it('ids unresolved but key resolved: pinned id pairs with the runtime key first', () => {
    const key = 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    expect(buildCandidates([], key)).toEqual([
      { actionId: PINNED_ACTION_ID, key },
      { actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY },
    ])
  })

  it('total resolution failure: the pinned pair alone', () => {
    expect(buildCandidates([], null)).toEqual([{ actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY }])
  })
})

// ---------------------------------------------------------------------------
// listItems — the resolution ladder, the page loop, the churn sentinel
// ---------------------------------------------------------------------------

describe('listItems — happy path (runtime resolution + captured fixtures)', () => {
  it('resolves id AND key from the captured chunks, serves every page up to the cap', async () => {
    // totalItems 40 → exactly 2 pages, the configured cap: the loop walks
    // every page and nothing truncates.
    const { ctx, scripted } = happyContext({ totalItems: 40 })
    const config = { ...plugin().config, maxPages: 2 }
    const items = await Effect.runPromise(createLotteGrosirPlugin(config).listItems(ctx))
    // 3 GETs (page + page chunk + the shared key chunk the HTML references)
    // + 2 POSTs (page 1 + page 2).
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.calls[0]!.actionId).toBe(PINNED_ACTION_ID)
    expect(scripted.calls[0]!.page).toBe(1)
    expect(scripted.calls[1]!.page).toBe(2)
    // Page 1 from the CAPTURED records + page 2 from the fake.
    expect(items).toHaveLength(2 + 2)
    expect(items[0]!.name).toContain('BUKRIM')
    expect(items[1]!.pageUrl).toBe(`${PROMO_URL}?page=1`)
    expect(items[2]!.pageUrl).toBe(`${PROMO_URL}?page=2`)
    // A healthy night carries NO warning at all — the key heals from the
    // shared api-client chunk (9853) and the source fits the cap.
    expect(ctx.warnings).toEqual([])
  })

  it('the page-1 POST carries the encrypted payload under the Next-Action header', async () => {
    const { ctx, scripted } = happyContext({ totalItems: 20 })
    const config = { ...plugin().config, maxPages: 1 }
    await Effect.runPromise(createLotteGrosirPlugin(config).listItems(ctx))
    const first = JSON.parse(scripted.calls[0]!.body) as [string]
    expect(decryptCryptoJsAes(PINNED_AES_KEY, first[0]!)).toBe(
      '{"str_cd":"06007","slug":"harga-spesial","page":1}'
    )
  })
})

describe('listItems — resolution failures degrade to warn + pinned values (F3 case 2)', () => {
  it('a chunk without ids/key warns for each and proceeds on the pinned pair', async () => {
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL
          ? Effect.succeed(promoPageHtml)
          : Effect.succeed('const x = 1; // no literals here'),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(ctx.warnings).toHaveLength(2)
    expect(ctx.warnings[0]).toContain('no action-id candidate')
    expect(ctx.warnings[0]).toContain(PINNED_ACTION_ID)
    expect(ctx.warnings[1]).toContain(EXPECTED_NO_KEY_WARNING)
    expect(ctx.warnings[1]).toContain('the shared api-client chunk carried no key candidate')
  })

  it('a missing chunk URL (grammar change) warns for id AND key and pins both', async () => {
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: () => Effect.succeed('<html>spinner only, no chunk script</html>'),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(ctx.warnings).toHaveLength(2)
    expect(ctx.warnings[0]).toContain('no page-chunk URL')
    expect(ctx.warnings[1]).toContain(EXPECTED_NO_KEY_WARNING)
    expect(ctx.warnings[1]).toContain('no shared api-client chunk reference in the HTML either')
    // Neither chunk GET happened — one GET total, the POSTs still ran.
    expect(scripted.calls).toHaveLength(1)
  })

  it('a key-chunk GET failing HTTP is a resolution failure, not a store failure', async () => {
    // The rotated-asset case: the HTML still references the shared chunk but
    // the CDN 404s it (stale HTML after a redeploy). The pinned key proceeds
    // and the POSTs arbitrate — the night is NOT thrown away as 'other'.
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) => {
        if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
        if (url.includes('page-')) return Effect.succeed(pageChunkJs)
        if (url.includes('9853-'))
          return Effect.fail(
            new FetchHttpStatus({
              url,
              status: 404,
              statusText: 'Not Found',
              message: 'HTTP 404 Not Found',
            })
          )
        return Effect.die(new Error(`unexpected fetchHtml(${url})`))
      },
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(ctx.warnings).toHaveLength(1)
    expect(ctx.warnings[0]).toContain(EXPECTED_NO_KEY_WARNING)
    expect(ctx.warnings[0]).toContain('the shared api-client chunk GET failed (HTTP 404')
    expect(scripted.calls).toHaveLength(1)
    expect(scripted.calls[0]!.actionId).toBe(PINNED_ACTION_ID)
  })

  it('a page-chunk GET failing HTTP warns + pins the id while the key still heals', async () => {
    // The stale-HTML case for the OTHER chunk: the page chunk 404s (the
    // runtime id is unreachable) but the shared key chunk resolves from the
    // same HTML, so the night proceeds on the pinned id.
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) => {
        if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
        if (url.includes('page-'))
          return Effect.fail(
            new FetchHttpStatus({
              url,
              status: 404,
              statusText: 'Not Found',
              message: 'HTTP 404 Not Found',
            })
          )
        if (url.includes('9853-')) return Effect.succeed(keyChunkJs)
        return Effect.die(new Error(`unexpected fetchHtml(${url})`))
      },
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(ctx.warnings).toHaveLength(1)
    expect(ctx.warnings[0]).toContain('the page chunk GET failed (HTTP 404')
    expect(ctx.warnings[0]).toContain(`pinned action id ${PINNED_ACTION_ID}`)
    // The key healed from the shared chunk — no no-key warning.
    expect(ctx.warnings[0]).not.toContain('AES-key')
    expect(scripted.calls).toHaveLength(1)
  })

  it('a challenge on a chunk GET propagates typed — access is never eaten as resolution failure', async () => {
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) => {
        if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
        if (url.includes('page-')) return Effect.succeed(pageChunkJs)
        if (url.includes('9853-'))
          return Effect.fail(
            new AntiBotChallenge({
              url,
              message: 'HTTP 200 for the URL is an Imperva Incapsula challenge interstitial',
            })
          )
        return Effect.die(new Error(`unexpected fetchHtml(${url})`))
      },
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    expect(exitError(exit)?._tag).toBe('AntiBotChallenge')
    // The resolution failure path never ran — no warn+pin noise on access.
    expect(ctx.warnings).toEqual([])
    expect(scripted.calls).toHaveLength(0)
  })

  it('the AES key heals END-TO-END from the shared chunk (rotated id + rotated key)', async () => {
    // The full self-healing proof: both values rotate, both resolve at
    // runtime (id from the page chunk, key from the shared chunk via the
    // marker), and candidate 1 wins on the first POST — no warnings.
    const rotatedId = 'b'.repeat(40)
    const rotatedKey = 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    const scripted = scriptedFetchAction(
      (page) =>
        Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20, rotatedKey)),
      { keys: [rotatedKey, PINNED_AES_KEY] }
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) => {
        if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
        if (url.includes('page-')) return Effect.succeed(`"${rotatedId}"`)
        if (url.includes('9853-'))
          return Effect.succeed(`"NEXT_PUBLIC_SECRET_KEY is not set!" "${rotatedKey}"`)
        return Effect.die(new Error(`unexpected fetchHtml(${url})`))
      },
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(scripted.calls).toHaveLength(1)
    expect(scripted.calls[0]!.actionId).toBe(rotatedId)
    expect(ctx.warnings).toEqual([])
  })
})

describe('listItems — page-1 validation and the both-fail ladder (F3 case 3)', () => {
  it('a rotated id: the runtime candidate 404s, the pinned pair wins on attempt 2', async () => {
    const rotated = 'c'.repeat(40)
    const scripted = scriptedFetchAction((page, call) =>
      call.actionId === rotated
        ? Effect.fail(
            new FetchHttpStatus({
              url: PROMO_URL,
              status: 404,
              statusText: 'Not Found',
              message: 'HTTP 404',
            })
          )
        : Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(`"${rotated}"`),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.calls[0]!.actionId).toBe(rotated)
    expect(scripted.calls[1]!.actionId).toBe(PINNED_ACTION_ID)
    // The chunk carried an id but no key — the disclosed build shape.
    expect(ctx.warnings).toEqual([expect.stringContaining(EXPECTED_NO_KEY_WARNING)])
  })

  it('a wrong key: the runtime pair decrypts to garbage, the pinned pair wins', async () => {
    const rotatedKey = 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    const rotatedId = 'd'.repeat(40)
    const respond = (page: number) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 20))
    const calls: ScriptedAction['calls'] = []
    // The runtime id's flight decrypts to garbage under every key the
    // plugin holds for it (the server-side key moved; the chunk still quotes
    // the pinned key literal) — the candidate is rejected on the parse and
    // the pinned pair wins. Models the architect's "fake ctx.fetchAction
    // that rejects the runtime pair and accepts the pinned one" seam for the
    // DECRYPT-garbage rejection class (the 404 class has its own test).
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) => {
        if (url === PROMO_URL) return Effect.succeed(promoPageHtml)
        return Effect.succeed(`"${rotatedId}" "${PINNED_AES_KEY}"`)
      },
      fetchAction: (url, opts) => {
        const page = JSON.parse(
          decryptCryptoJsAes(PINNED_AES_KEY, JSON.parse(opts.body)[0] as string)
        ) as { page: number }
        calls.push({ actionId: opts.actionId, body: opts.body, page: page.page })
        if (opts.actionId === rotatedId) {
          return Effect.succeed(
            flightTextFor(encryptCryptoJsAes(rotatedKey, JSON.stringify({ status: false })))
          )
        }
        return respond(page.page)
      },
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items).toHaveLength(1)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.actionId).toBe(rotatedId)
    expect(calls[1]!.actionId).toBe(PINNED_ACTION_ID)
    expect(ctx.warnings).toEqual([])
  })

  it('every candidate rejected (404s) is IMMEDIATE structure churn — no 39 doomed POSTs', async () => {
    // A chunk with a runtime id + runtime key gives the full 3-candidate
    // list (runtime pair, runtime id + pinned key, pinned pair).
    const rotatedId = 'c'.repeat(40)
    const rotatedKey = 'Qq1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KPQ'
    const scripted = scriptedFetchAction(() =>
      Effect.fail(
        new FetchHttpStatus({
          url: PROMO_URL,
          status: 404,
          statusText: 'Not Found',
          message: 'HTTP 404',
        })
      )
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL
          ? Effect.succeed(promoPageHtml)
          : Effect.succeed(`"${rotatedId}" "${rotatedKey}"`),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('rejected on page 1')
    expect(error.message).toContain('3 candidates tried')
    expect(error.message).toContain('build rotated?')
    // The candidate cap bounds the burn: page-1 attempts only (page 0 marks
    // a request the fake could not decrypt — a foreign-key envelope).
    expect(scripted.calls).toHaveLength(MAX_CANDIDATE_ATTEMPTS)
    expect(scripted.calls.every((call) => call.page === 0 || call.page === 1)).toBe(true)
    expect(scripted.calls.map((call) => call.actionId)).toEqual([
      rotatedId,
      rotatedId,
      PINNED_ACTION_ID,
    ])
  })

  it('an AntiBotChallenge on the page-1 POST propagates — access, never churn', async () => {
    const scripted = scriptedFetchAction(() =>
      Effect.fail(
        new AntiBotChallenge({
          url: PROMO_URL,
          message: 'HTTP 200 for the URL is an Imperva Incapsula challenge interstitial',
        })
      )
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    const error = exitError(exit) as AntiBotChallenge
    expect(error._tag).toBe('AntiBotChallenge')
    expect(error.message).toContain('Incapsula')
    expect(scripted.calls).toHaveLength(1)
  })

  it('an empty page-1 listing is the empty-listing churn signature', async () => {
    const scripted = scriptedFetchAction(() => Effect.succeed(fakeFlight([], 0)))
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('zero items')
  })
})

describe('listItems — the churn sentinel over the page loop (§Q6)', () => {
  it('a churned page below half: partial snapshot publishes with the typed warning', async () => {
    // 4 pages (totalItems 80, PAGE_SIZE 20); page 3 churns.
    const scripted = scriptedFetchAction((page) =>
      page === 3
        ? Effect.succeed('0:["$@1",["build",null]]\n1:["$","div",null,{}]\n')
        : Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 80))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    // Pages 1, 2, 4 each map one item (page 1 uses the captured record).
    expect(items).toHaveLength(3)
    const churnWarning = ctx.warnings.find((warning) => warning.includes('action pages yielded'))
    expect(churnWarning).toContain('1 of 4 action pages yielded nothing')
    expect(churnWarning).toContain('pages: 3')
    // The disclosed build shape's warning rides along.
    expect(ctx.warnings.some((warning) => warning.includes(EXPECTED_NO_KEY_WARNING))).toBe(true)
  })

  it('≥ half the pages churning is typed structure churn — nothing publishes', async () => {
    // 4 pages; pages 2, 3, 4 churn (3/4).
    const scripted = scriptedFetchAction((page) =>
      page === 1
        ? Effect.succeed(fakeFlight([record(`P1 100 GR`, '1700', '2100')], 80))
        : Effect.succeed('not a flight at all')
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('3/4 action pages yielded nothing')
    expect(error.message).toContain('churned pages: 2, 3, 4')
  })

  it('a challenge mid-loop propagates immediately as access (not churn)', async () => {
    const scripted = scriptedFetchAction((page) =>
      page === 3
        ? Effect.fail(
            new AntiBotChallenge({ url: PROMO_URL, message: 'challenge interstitial (Incapsula)' })
          )
        : Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 80))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    expect(exitError(exit)?._tag).toBe('AntiBotChallenge')
    // Pages 1-2 attempted, page 3 raised: no page 4.
    expect(scripted.calls.map((call) => call.page)).toEqual([1, 2, 3])
  })
})

describe('listItems — overflow past maxPages fails the store (issue #176)', () => {
  it('growth past maxPages fails typed — no truncated publish, no doomed POSTs', async () => {
    // 1300 items → 65 pages against the shipped maxPages 60: page 1
    // discloses the total, the overflow verdict fires, and pages 2+ are
    // never POSTed (the old warn-and-truncate rule dropped the tail nightly
    // instead).
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 1300))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const exit = await Effect.runPromiseExit(plugin().listItems(ctx))
    const error = exitError(exit) as MaxPagesExceeded
    expect(error._tag).toBe('MaxPagesExceeded')
    expect(error.url).toBe(PROMO_URL)
    expect(error.message).toContain('holds 1300 items across 65 pages')
    expect(error.message).toContain('maxPages 60 covers the first 1200')
    expect(error.message).toContain('raise maxPages to cover the tail')
    // Nothing rode past page 1: one POST total, zero items published.
    expect(scripted.calls).toHaveLength(1)
    expect(scripted.calls[0]!.page).toBe(1)
  })

  it('exactly maxPages pages publishes everything and warns nothing beyond the disclosed shape', async () => {
    // 1200 items → 60 pages == maxPages: in-cap, the full loop runs.
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(fakeFlight([record(`P${page} 100 GR`, '1700', '2100')], 1200))
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(scripted.calls).toHaveLength(60)
    expect(items).toHaveLength(60)
    expect(ctx.warnings).toEqual([expect.stringContaining(EXPECTED_NO_KEY_WARNING)])
  })
})

describe('listItems — plugin-level rejects ride the recordReject channel (§11.3)', () => {
  it('bblm rows tally into the histogram; healthy rows publish; page anomalies do not count', async () => {
    // Page 1: 2 healthy + 2 bblm + 1 bad price (the captured first record
    // opens the page). Page 2: 1 nameless + 1 healthy.
    const scripted = scriptedFetchAction((page) =>
      Effect.succeed(
        fakeFlight(
          page === 1
            ? [
                page1Records[0]!,
                {
                  prod_nm: 'BBLM ONE 100 GR',
                  sale_prc: '1700',
                  normal_prc: '2100',
                  bblm_flag: true,
                },
                {
                  prod_nm: 'BBLM TWO 200 GR',
                  sale_prc: '5000',
                  normal_prc: '6000',
                  bblm_flag: true,
                },
                { prod_nm: 'BAD PRICE 300 GR', sale_prc: '', normal_prc: '6000', bblm_flag: false },
                record('GOOD ONE 400 GR', '8000', '9000'),
              ]
            : [
                { prod_nm: 'AB', sale_prc: '1700', normal_prc: '2100', bblm_flag: false },
                record('GOOD TWO 500 GR', '9000', '11000'),
              ],
          40
        )
      )
    )
    const ctx = fullFetchContext({
      runStartedAt: '2026-11-16T00:00:00Z',
      fetchHtml: (url: string) =>
        url === PROMO_URL ? Effect.succeed(promoPageHtml) : Effect.succeed(pageChunkJs),
      fetchAction: scripted.fetchAction,
    })
    const items = await Effect.runPromise(plugin().listItems(ctx))
    expect(items.map((item) => item.name)).toEqual([
      'BUKRIM CREAM DET JERUK NIPIS 140 GR',
      'GOOD ONE 400 GR',
      'GOOD TWO 500 GR',
    ])
    // The plugin-level tally: one key per reason, counts summed per page.
    expect(ctx.rejects).toEqual({ bblm_tier_pricing: 2, price_invalid: 1, name_too_short: 1 })
  })
})

describe('plugin configuration', () => {
  it('registers from the order-mode config entry', () => {
    const config = plugin().config
    expect(config.slug).toBe('lotte-grosir')
    expect(config.name).toBe('Lotte Grosir Alam Sutera')
    expect(config.kind).toBe('catalog')
    expect(config.strategy).toBe('plain')
    expect(config.maxPages).toBe(60)
    expect(config.proxyEnv).toBe('LOTTE_PROXY_URL')
    expect(config.family).toBe('lotte')
  })

  it('keeps the page size the wire serves (totalItems 790 / 40 pages)', () => {
    expect(PAGE_SIZE).toBe(20)
    expect(Math.ceil(790 / PAGE_SIZE)).toBe(40)
  })
})
