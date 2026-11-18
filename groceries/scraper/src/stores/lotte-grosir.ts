// Lotte Grosir (order.lottemart.co.id) — the first server-action catalog store
// (issue #25). The promo pages are a Next.js App Router client shell: the HTML
// renders only a spinner, and the item list is fetched by a Next.js SERVER
// ACTION — a POST carrying an AES-encrypted payload under a per-deploy
// `Next-Action` id, answered by an RSC flight whose item blob is itself
// AES-encrypted. Probed live 2026-11-16 (research + this branch's fixtures):
//
//   GET  /promo-detail/harga-spesial      → 200 text/html ~19.8 KB (spinner +
//                                           the page chunk's <script src>)
//   GET  /_next/static/chunks/app/promo-detail/%5Bpromo_id%5D/page-<hash>.js
//                                         → the chunk quoting the action id
//   POST /promo-detail/harga-spesial      → 200 text/x-component (flight);
//     Next-Action: <40-hex id>              the item blob rides `2:T<hexlen>,`
//     Content-Type: text/plain;charset=UTF-8
//     Accept: text/x-component
//     Body: ["<AES envelope>"]
//
// The wire crypto is CryptoJS passphrase mode (OpenSSL Salted__ envelope,
// EVP_BytesToKey MD5 → AES-256-CBC) — see util/cryptojs-aes.ts, pinned
// byte-exactly against a captured blob. The key is a PUBLIC client-bundle
// constant (`NEXT_PUBLIC_SECRET_KEY`); the outlet rides the payload itself
// (`str_cd`), so reads are credential-free.
//
// Self-healing (PM F3): every run re-resolves the action id from the page
// chunk and the AES key from the chunk that actually carries it — 2–3 GETs —
// falling back to the pinned constants on any resolution failure (a warning,
// never a failure). Validation IS the page-1 POST: a pair is accepted iff its
// flight decrypts to the expected shape. Both runtime and pinned values
// failing page 1 is typed structure churn taken EARLY (degenerate ≥-half
// churn case — burning 39 more doomed POSTs would be waste with identical
// semantics). No state cache: 2–3 GETs per run is the whole cost.
//
// BUILD SHAPE (probe 2026-11-16): the promo page chunk quotes the action id;
// the AES key + its `NEXT_PUBLIC_SECRET_KEY is not set!` marker live in a
// SHARED api-client chunk (`9853-<hash>.js`). That chunk is referenced in the
// page HTML's initial <script> list (Next.js loads every chunk the page's
// client bundle needs — structural, not incidental), so the ladder's third
// GET resolves the key from it and a healthy night carries NO resolution
// warning. When the shared-chunk reference disappears or its GET fails HTTP,
// key resolution degrades to the pinned constant with ONE explanatory warning
// (F3 case 2); `extractAesKey` stays pinned by tests (key-chunk.js fixture)
// so a build that inlines the key into the page chunk heals without the
// third GET. The action id — the value that actually rotates per redeploy —
// heals from the page chunk.
//
// Chunk GETs are best-effort RESOLUTION steps: a non-200 on a static asset
// (stale HTML after a redeploy, a rotated asset) is a resolution failure —
// warn + pinned values, and the page-1 POST arbitrates (both-fail → typed
// churn). A challenge or a spent transport ladder on a chunk GET propagates
// typed — access/outage is never eaten as a resolution failure.
//
// Mapping (PM X1/X2/F2): price = sale_prc (the rendered number IS the real
// selling price; wholesale basis, outlet-scoped label); originalPrice =
// normal_prc only when it DIFFERS (equal → null — SC2's active rule);
// memberPrice/promoLabels/period null (the 2023→2099 offer window is
// program-level, not a promo period); brand/unit null (sizes are name-borne);
// bblm rows (tiered pricing) → typed `bblm_tier_pricing` reject, never a
// guessed price. Page URLs are page-DISTINCT (`?page=N`) so pages.found is
// honest and each action page stages one outbox batch. NO uploadEvidence
// calls — plain tier, URL-only evidence (Tip Top precedent).

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import {
  MaxPagesExceeded,
  ScrapeStructureError,
  type FetchError,
  FetchHttpStatus,
} from '../fetch/errors.js'
import { parseIdrValue } from '../ocr/parse.js'
import { decryptCryptoJsAes, encryptCryptoJsAes } from '../util/cryptojs-aes.js'
import type { CatalogItem, CatalogStorePlugin, FetchContext } from './types.js'

/** The probe's working sequence, pinned: outlet Alam Sutera (owner X1). */
export const STR_CD = '06007'
/** The one v1 promo slug — a single const, not a 1-element array (§11.8). */
export const PROMO_SLUG = 'harga-spesial'
export const PROMO_URL = `https://order.lottemart.co.id/promo-detail/${PROMO_SLUG}`
/** The page-chunk GET is same-origin; the chunk URL comes out root-relative. */
export const PROMO_ORIGIN = 'https://order.lottemart.co.id'

/**
 * Pinned fallbacks (probe 2026-11-16). Id and key are pinned INDEPENDENTLY —
 * a redeploy rotates the id per build while the key only moves when Lotte's
 * `NEXT_PUBLIC_SECRET_KEY` env changes, so a runtime-resolved value may
 * legally pair with a pinned one (see buildCandidates).
 */
export const PINNED_ACTION_ID = '1824716dcdb994f7b4b884ce14283133893cd982'
export const PINNED_AES_KEY = 'Hd1LmPhf4yb24ziVKB7A1vGJbQ0pVPEjF30G4K0L0TuTVQ5KP4'

/**
 * Candidate-attempt cap for page-1 validation (manager decision on architect
 * §10: 3, as designed). Each candidate costs one page-1 POST; 3 bounds a
 * broken-resolution night to 3 doomed POSTs before the typed churn verdict
 * while still reaching every useful pair combination (see buildCandidates).
 */
export const MAX_CANDIDATE_ATTEMPTS = 3

/** The action's page size, from the probe (`totalItems 790` across 40 pages). */
export const PAGE_SIZE = 20

/** The page chunk's URL grammar in the promo-detail HTML (probe evidence). */
const CHUNK_URL_PATTERN =
  /\/_next\/static\/chunks\/app\/promo-detail\/%5Bpromo_id%5D\/page-[a-f0-9]+\.js/

/**
 * The shared api-client chunk's URL grammar in the promo-detail HTML (probe
 * 2026-11-16): the AES key + its marker live in webpack chunk `9853` (the
 * api-client module), which the page HTML references in its initial
 * `<script src>` list. The chunk NUMBER is a webpack module-graph id — far
 * more stable than the per-deploy content hash — but it still rotates when
 * the module graph changes; null then, and key resolution degrades to the
 * pinned constant (warn+pin, F3 case 2). Scanning every script src for the
 * marker would cost ~20 GETs; the pinned chunk number costs ONE.
 */
const KEY_CHUNK_URL_PATTERN = /\/_next\/static\/chunks\/9853-[a-f0-9]+\.js/

/**
 * The AES key's neighbour marker in the client bundle (probe evidence). The
 * key literal sits ~80 chars before it in the api-client chunk.
 */
const AES_KEY_MARKER = 'NEXT_PUBLIC_SECRET_KEY is not set!'

/** Scan window around the marker for the nearest key-literal candidate. */
const AES_KEY_WINDOW_CHARS = 2000

/**
 * The action id's exact shape: 40 HEX chars (the research doc's "<32-hex>" was
 * off by measurement — the probe id is 40). Used both to EXTRACT ids and to
 * EXCLUDE id-shaped literals from key extraction (a key is mixed-case alnum;
 * a pure-hex-40 literal is an action id, never the key).
 */
const ACTION_ID_PATTERN = /"([0-9a-f]{40})"/g
const ACTION_ID_SHAPED = /^[0-9a-f]{40}$/
const KEY_LITERAL_PATTERN = /"([A-Za-z0-9]{40,64})"/g

// ---------------------------------------------------------------------------
// Pure functions (fixture-tested)
// ---------------------------------------------------------------------------

/** The action payload, exactly the three keys the server reads (fixed order). */
export function buildActionPayload(strCd: string, slug: string, page: number): string {
  return JSON.stringify({ str_cd: strCd, slug, page })
}

/**
 * The wire-ready request body: a JSON array with one string arg — the AES
 * envelope CryptoJS produced. A fresh random salt per envelope (the wire
 * direction); the server decrypts either, nothing compares ciphertexts.
 */
export function encryptActionPayload(key: string, payload: string): string {
  return JSON.stringify([encryptCryptoJsAes(key, payload)])
}

/** The promo-detail HTML's page-chunk URL, or null (a resolution failure). */
export function extractChunkUrl(html: string): string | null {
  return html.match(CHUNK_URL_PATTERN)?.[0] ?? null
}

/**
 * The promo-detail HTML's shared api-client chunk URL (the AES key's home on
 * the probed build — see the module header), or null (a resolution failure
 * the ladder degrades to warn+pin on).
 */
export function extractKeyChunkUrl(html: string): string | null {
  return html.match(KEY_CHUNK_URL_PATTERN)?.[0] ?? null
}

/** All quoted 40-hex action-id literals in the chunk, order-stable, deduped. */
export function extractActionIds(chunkJs: string): string[] {
  return [...new Set([...chunkJs.matchAll(ACTION_ID_PATTERN)].map((match) => match[1]!))]
}

/**
 * The AES key candidate from a chunk: the quoted [A-Za-z0-9]{40,64} literal
 * NEAREST the `NEXT_PUBLIC_SECRET_KEY is not set!` marker (±2000 chars), with
 * pure-hex-40 literals excluded everywhere (those are action ids — on the
 * real page chunk the first alnum literal IS the action id, and a fallback
 * that picked it would "resolve" a key that is actually an id). No marker or
 * no candidate in the window → the first non-id-shaped literal in the chunk;
 * only id-shaped literals → null (a resolution failure, warn+pin upstream).
 */
export function extractAesKey(chunkJs: string): string | null {
  const keyLiterals = [...chunkJs.matchAll(KEY_LITERAL_PATTERN)]
    .map((match) => ({ literal: match[1]!, index: match.index! }))
    .filter((candidate) => !ACTION_ID_SHAPED.test(candidate.literal))
  if (keyLiterals.length === 0) return null
  const markerIndex = chunkJs.indexOf(AES_KEY_MARKER)
  if (markerIndex !== -1) {
    const inWindow = keyLiterals
      .filter((candidate) => Math.abs(candidate.index - markerIndex) <= AES_KEY_WINDOW_CHARS)
      .sort(
        (a, b) =>
          Math.abs(a.index - markerIndex) - Math.abs(b.index - markerIndex) || a.index - b.index
      )
    if (inWindow.length > 0) return inWindow[0]!.literal
  }
  return keyLiterals[0]!.literal
}

/** One product record as the decrypted flight carries it (loose, defensive). */
export interface GrosirProductRecord {
  prod_nm?: string
  sale_prc?: string | number
  normal_prc?: string | number
  bblm_flag?: boolean
}

/** The decrypted flight's shape the smoke rule keys on (§Q3 step 5). */
interface FlightEnvelope {
  status?: boolean
  data?: { product?: { totalItems?: number; data?: GrosirProductRecord[] } }
}

/** One page's parse outcome — the three churn classes the sentinel counts. */
export type FlightParse =
  | { ok: true; totalItems: number; records: GrosirProductRecord[] }
  | { ok: false; reason: 'no-blob' | 'decrypt-failed' | 'bad-shape' }

/**
 * Parse one RSC flight text: find every `N:T<hexlen>,` chunk (the item blob
 * rides one of them; a future flight could carry unrelated string chunks),
 * cut each to EXACTLY hexLen chars (the probe's first parse failed until the
 * cut was exact — the length is in HEX), rejoin any wrapped lines, decrypt
 * with the key and JSON-parse. The first chunk yielding the expected envelope
 * shape wins; none → the ok:false reason the churn counter records
 * ('no-blob': no T chunk at all / 'decrypt-failed': a blob existed but no key
 * decrypted it / 'bad-shape': something decrypted+parsed but not the expected
 * envelope — the flight format moved).
 */
export function parseFlightResponse(text: string, key: string): FlightParse {
  const chunkMatches = [...text.matchAll(/(\d+):T([0-9a-f]+),/g)]
  let sawBlob = false
  let sawShapeMiss = false
  for (const match of chunkMatches) {
    const hexLen = parseInt(match[2]!, 16)
    // Gather EXACTLY hexLen non-whitespace chars from the chunk head: the
    // probe's first parse failed until the cut was exact (the length is in
    // HEX), and a wrapped blob's newlines must not shift the cut.
    let blob = ''
    let cursor = match.index! + match[0].length
    while (blob.length < hexLen && cursor < text.length) {
      const char = text[cursor]!
      if (!/\s/.test(char)) blob += char
      cursor++
    }
    if (blob.length !== hexLen) continue
    sawBlob = true
    let plaintext: string
    try {
      plaintext = decryptCryptoJsAes(key, blob)
    } catch {
      continue
    }
    let envelope: FlightEnvelope
    try {
      envelope = JSON.parse(plaintext) as FlightEnvelope
    } catch {
      continue
    }
    const product = envelope.data?.product
    if (
      envelope.status !== true ||
      typeof product?.totalItems !== 'number' ||
      !Array.isArray(product.data)
    ) {
      sawShapeMiss = true
      continue
    }
    return { ok: true, totalItems: product.totalItems, records: product.data }
  }
  if (sawShapeMiss) return { ok: false, reason: 'bad-shape' }
  return { ok: false, reason: sawBlob ? 'decrypt-failed' : 'no-blob' }
}

/** The record → item mapping outcome: an item, or a typed plugin-level reject. */
export type ParsedRecord =
  | { kind: 'item'; item: CatalogItem }
  | {
      kind: 'reject'
      reason: 'bblm_tier_pricing' | 'price_invalid' | 'name_too_short'
      name: string | null
    }

/**
 * One decrypted record → a CatalogItem. The reject cases (never guessed, never
 * published — §11.3/§11.5):
 *   - `bblm_flag: true` → `bblm_tier_pricing`: the real selling price of a
 *     Beli-Banyak-Lebih-Murah item is a SCHEDULE (buy-2 = X, buy-3 = Y), not
 *     one number; collapsing a tier is an editorial guess (PM F2).
 *   - unusable sale_prc → `price_invalid` (drop at parse, same bucket
 *     validateProduct would use; the histogram keeps meaning "rows we saw and
 *     refused").
 *   - missing/blank name → `name_too_short` (validateProduct's own class).
 *
 * Mapping rules (the PM's price/period semantics, made exact): price =
 * sale_prc via the repo's IDR grammar (parseIdrValue — the wire carries raw
 * strings today, but a future "1.700" formatting must not read as 1);
 * originalPrice = normal_prc ONLY when it parses AND differs from price
 * (equal → null: SC2's "never equal" is an active rule, not an expectation);
 * memberPrice/promoLabels/period/brand/unit null — sizes stay name-borne and
 * the 2023→2099 offer window is program-level, not a promo period.
 */
export function toCatalogItem(record: GrosirProductRecord, pageUrl: string): ParsedRecord {
  const name = typeof record.prod_nm === 'string' ? record.prod_nm.replace(/\s+/g, ' ').trim() : ''
  if (name.length < 3) return { kind: 'reject', reason: 'name_too_short', name: name || null }
  if (record.bblm_flag === true) {
    return { kind: 'reject', reason: 'bblm_tier_pricing', name }
  }
  const price = parseIdrValue(record.sale_prc ?? null)
  if (price === null || price <= 0) {
    return { kind: 'reject', reason: 'price_invalid', name }
  }
  const originalValue = parseIdrValue(record.normal_prc ?? null)
  const originalPrice = originalValue !== null && originalValue !== price ? originalValue : null
  return {
    kind: 'item',
    item: {
      name,
      brand: null,
      unit: null,
      price,
      originalPrice,
      promoLabels: null,
      period: null,
      pageUrl,
    },
  }
}

/** One (actionId, key) pair worth one page-1 validation POST. */
export interface ActionPair {
  actionId: string
  key: string
}

/**
 * Page-1 candidate pairs, runtime-resolved values first and the pinned pair
 * LAST (the last resort must always be reachable inside the attempt cap —
 * a naive runtime×pinned cross product slices the pinned pair off first).
 * Order: (runtime id, runtime key) → (runtime id, pinned key) → (pinned id,
 * pinned key). Only the FIRST runtime id distinct from the pin is tried: the
 * page chunk quotes one id per build, and the cap spends attempts on key
 * variants of the same id rather than a second id that (per the chunk
 * grammar) does not exist. A runtime KEY with no runtime id pairs with the
 * pinned id ahead of the full pinned pair (a key-only rotation self-heals on
 * attempt 1). Deduped; capped at MAX_CANDIDATE_ATTEMPTS.
 */
export function buildCandidates(
  runtimeIds: readonly string[],
  runtimeKey: string | null
): ActionPair[] {
  const runtimeId = runtimeIds.find((id) => id !== PINNED_ACTION_ID)
  const runtimeKeyUsable = runtimeKey !== null && runtimeKey !== PINNED_AES_KEY
  const candidates: ActionPair[] = []
  if (runtimeId !== undefined && runtimeKeyUsable) {
    candidates.push({ actionId: runtimeId, key: runtimeKey! })
  }
  if (runtimeId !== undefined) {
    candidates.push({ actionId: runtimeId, key: PINNED_AES_KEY })
  }
  if (runtimeId === undefined && runtimeKeyUsable) {
    candidates.push({ actionId: PINNED_ACTION_ID, key: runtimeKey! })
  }
  candidates.push({ actionId: PINNED_ACTION_ID, key: PINNED_AES_KEY })
  const seen = new Set<string>()
  return candidates
    .filter((pair) => {
      const id = `${pair.actionId}:${pair.key}`
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    .slice(0, MAX_CANDIDATE_ATTEMPTS)
}

// ---------------------------------------------------------------------------
// The plugin
// ---------------------------------------------------------------------------

/** Per-page pageUrl: page-DISTINCT so pages.found is honest (§11.2). */
function pageUrlFor(page: number): string {
  return `${PROMO_URL}?page=${page}`
}

export function createLotteGrosirPlugin(config: StoreConfig): CatalogStorePlugin {
  return {
    config,
    listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError> {
      return Effect.gen(function* () {
        // The capability contract: lotte-grosir is plain-strategy, so the
        // pipeline ALWAYS hands the server-action POST (the browser dispatch
        // omits it, but this store never rides that tier). A context without
        // one is a programming error and dies loudly instead of pretending
        // to fetch — the fullFetchContext tripwire pattern.
        const postAction = ctx.fetchAction
        if (!postAction) {
          return yield* Effect.die(
            new Error(
              'fetchAction capability missing in this context — a plain-tier ' +
                'server-action store cannot run without it (issue #25)'
            )
          )
        }
        // Resolution GET 1/3: the promo page — the chunk-URL source AND the
        // incap-cookie warmer for every POST (the probe's exact working
        // sequence). Rides fetchMs via processCatalogStore's fetch span.
        const html = yield* ctx.fetchHtml(PROMO_URL)

        // Resolution GET 2/3: the page chunk quoting the action id. A static
        // asset failing HTTP (a rotated asset, a stale HTML after a redeploy)
        // is a RESOLUTION failure — warning + pinned values (PM F3 case 2 —
        // degraded, not dead), never a counter or a store failure; the page-1
        // POST arbitrates the pins. A challenge or a spent transport ladder
        // propagates typed — access/outage is never eaten as a resolution
        // failure.
        const chunkUrl = extractChunkUrl(html)
        let chunkJs: string | null = null
        if (chunkUrl === null) {
          ctx.warn(
            `lotte-grosir: no page-chunk URL in the promo-detail HTML (Next.js grammar ` +
              `changed?) — proceeding with the pinned action id ${PINNED_ACTION_ID}`
          )
        } else {
          const fetched = yield* Effect.result(ctx.fetchHtml(`${PROMO_ORIGIN}${chunkUrl}`))
          if (fetched._tag === 'Failure') {
            if (fetched.failure instanceof FetchHttpStatus) {
              ctx.warn(
                `lotte-grosir: the page chunk GET failed (${fetched.failure.message}) — ` +
                  `proceeding with the pinned action id ${PINNED_ACTION_ID}`
              )
            } else {
              return yield* fetched.failure
            }
          } else {
            chunkJs = fetched.success
          }
        }
        const runtimeIds = chunkJs !== null ? extractActionIds(chunkJs) : []
        const pageChunkKey = chunkJs !== null ? extractAesKey(chunkJs) : null
        if (chunkJs !== null && runtimeIds.length === 0) {
          ctx.warn(
            'lotte-grosir: no action-id candidate in the promo page chunk — proceeding ' +
              `with the pinned action id ${PINNED_ACTION_ID}`
          )
        }

        // Resolution GET 3/3 (only when the page chunk carried no key — a
        // build that inlines the key skips it): the shared api-client chunk
        // the HTML references, where the probed build keeps the AES key + its
        // marker. Same failure semantics as the page chunk above.
        let resolvedKey = pageChunkKey
        let keyResolutionNote: string | null = null
        if (resolvedKey === null) {
          const keyChunkUrl = extractKeyChunkUrl(html)
          if (keyChunkUrl === null) {
            keyResolutionNote = 'no shared api-client chunk reference in the HTML either'
          } else {
            const fetched = yield* Effect.result(ctx.fetchHtml(`${PROMO_ORIGIN}${keyChunkUrl}`))
            if (fetched._tag === 'Failure') {
              if (fetched.failure instanceof FetchHttpStatus) {
                keyResolutionNote = `the shared api-client chunk GET failed (${fetched.failure.message})`
              } else {
                return yield* fetched.failure
              }
            } else {
              resolvedKey = extractAesKey(fetched.success)
              if (resolvedKey === null) {
                keyResolutionNote = 'the shared api-client chunk carried no key candidate'
              }
            }
          }
        }
        if (resolvedKey === null) {
          ctx.warn(
            `lotte-grosir: no AES-key candidate in the promo page chunk (${keyResolutionNote}) ` +
              '— proceeding with the pinned key'
          )
        }
        const candidates = buildCandidates(runtimeIds, resolvedKey)

        // Page-1 validation IS the first page fetch (the winning pair serves
        // every later page). A candidate is REJECTED by a 404 on the action
        // route (a rotated id — the design's own example) or by a
        // non-challenge 200 whose flight does not decrypt/parse (a wrong
        // key). Every other typed failure propagates: a challenge is access
        // (blocked/needsProxy), a spent transport ladder is an external
        // outage — never structure churn, never another candidate's problem.
        let winner: { pair: ActionPair; page1: FlightParse & { ok: true } } | null = null
        for (const pair of candidates) {
          const attempted = yield* Effect.result(
            postAction(PROMO_URL, {
              actionId: pair.actionId,
              body: encryptActionPayload(pair.key, buildActionPayload(STR_CD, PROMO_SLUG, 1)),
            })
          )
          if (attempted._tag === 'Failure') {
            const error = attempted.failure
            // A 404 on the action route is a rotated id — the design's own
            // candidate-rejection example. Every OTHER failure propagates:
            // a challenge is access (blocked/needsProxy), a spent transport
            // ladder is an external outage, any other status is the store's
            // typed failure — never structure churn, never another
            // candidate's problem.
            if (error instanceof FetchHttpStatus && error.status === 404) continue
            return yield* error
          }
          const parsed = parseFlightResponse(attempted.success, pair.key)
          if (parsed.ok) {
            winner = { pair, page1: parsed }
            break
          }
        }
        if (winner === null) {
          // Both-fail: the churn sentinel's degenerate case (100% of the one
          // attempted page failed) taken EARLY — F3 ladder case 3, typed
          // structure churn → 'other' → the store reddens, the run exits 1
          // after the healthy stores publish.
          return yield* new ScrapeStructureError({
            url: PROMO_URL,
            message:
              `lotte-grosir: action id/key rejected on page 1 with runtime + pinned ` +
              `values (${candidates.length} candidate${candidates.length === 1 ? '' : 's'} ` +
              'tried) — Lotte build rotated? Run scripts/check-lotte-order.ts, diff the ' +
              'chunk, update the pins (issue #25 F3 case 3)',
          })
        }
        const { pair, page1 } = winner

        // An empty listing on page 1 of a 790-item program is the FetchContext
        // contract's "empty listing" churn signature (types.ts): red with the
        // evidence, never a silent zero.
        if (page1.records.length === 0) {
          return yield* new ScrapeStructureError({
            url: PROMO_URL,
            message:
              `lotte-grosir: page 1 returned zero items (totalItems ${page1.totalItems}) ` +
              '— the promo ended or the flight shape changed (issue #25 sentinel)',
          })
        }

        const items: CatalogItem[] = []
        const mapRecords = (records: GrosirProductRecord[], page: number): number => {
          const url = pageUrlFor(page)
          const tally = new Map<string, number>()
          let mapped = 0
          for (const record of records) {
            const parsed = toCatalogItem(record, url)
            if (parsed.kind === 'item') {
              items.push(parsed.item)
              mapped++
            } else {
              tally.set(parsed.reason, (tally.get(parsed.reason) ?? 0) + 1)
            }
          }
          // Plugin-level item rejects ride the reject histogram (§11.3) —
          // ONE call per reason per page. Page-level anomalies (decrypt/
          // parse/empty) do NOT: they refused no rows, they ride churn.
          for (const [reason, count] of tally) ctx.recordReject?.(reason, count)
          return mapped
        }
        const page1Mapped = mapRecords(page1.records, 1)

        const totalPages = Math.ceil(page1.totalItems / PAGE_SIZE)
        if (totalPages > config.maxPages) {
          // Issue #176 (owner decision): growth past the cap FAILS the store
          // typed instead of warn-and-truncating the tail — the 2026-11-18
          // nightly skipped a 27-item tail under the old warn-and-continue
          // rule, and a partial snapshot that looks healthy is worse than a
          // failed night (the re-ingest repairs; the drop does not). The
          // verdict fires before page 2 so no doomed POSTs burn: page 1
          // already disclosed the full total.
          return yield* new MaxPagesExceeded({
            url: PROMO_URL,
            message:
              `lotte-grosir: ${PROMO_SLUG} holds ${page1.totalItems} items across ` +
              `${totalPages} pages — maxPages ${config.maxPages} covers the first ` +
              `${config.maxPages * PAGE_SIZE}; raise maxPages to cover the tail ` +
              '(issue #176: overflow fails the store, never a truncated publish)',
          })
        }

        // Page 1's items are already in hand; if it mapped NOTHING (every row
        // rejected — e.g. the whole page flipped to bblm) that is not churn
        // (the rows were seen and refused) but it is worth a warning.
        if (page1Mapped === 0) {
          ctx.warn(
            `lotte-grosir: page 1 mapped zero publishable items from ` +
              `${page1.records.length} records (all rejected) — check the reject histogram`
          )
        }

        const postPage = (page: number) =>
          postAction(PROMO_URL, {
            actionId: pair.actionId,
            body: encryptActionPayload(pair.key, buildActionPayload(STR_CD, PROMO_SLUG, page)),
          })

        const churnedPages: number[] = []
        let attemptedPages = 1
        for (let page = 2; page <= totalPages; page++) {
          attemptedPages++
          // Mid-loop failures propagate typed: a challenge is access
          // (blocked/needsProxy semantics), a spent transport ladder is an
          // outage; neither is churn, and neither is the winner pair's fault.
          const flight = yield* postPage(page)
          const parsed = parseFlightResponse(flight, pair.key)
          if (!parsed.ok) {
            churnedPages.push(page)
            ctx.warn(
              `lotte-grosir: page ${page} yielded nothing (${parsed.reason}) — counted ` +
                'toward the churn sentinel'
            )
            continue
          }
          if (parsed.records.length === 0) {
            churnedPages.push(page)
            ctx.warn(
              `lotte-grosir: page ${page} returned zero items — counted toward the churn sentinel`
            )
            continue
          }
          mapRecords(parsed.records, page)
        }

        // The churn sentinel (tiptop precedent): ≥ half the POSTed pages
        // yielding nothing is structural — publish nothing (a half-empty
        // snapshot that looks healthy is worse than none). Below the
        // threshold: publish the healthy pages' items with the typed warning.
        if (churnedPages.length * 2 >= attemptedPages) {
          return yield* new ScrapeStructureError({
            url: PROMO_URL,
            message:
              `lotte-grosir: ${churnedPages.length}/${attemptedPages} action pages yielded ` +
              'nothing (decrypt/parse/empty) — the site structure changed (issue #25 ' +
              `sentinel: never a silent zero; churned pages: ${churnedPages.join(', ')})`,
          })
        }
        if (churnedPages.length > 0) {
          ctx.warn(
            `lotte-grosir: ${churnedPages.length} of ${attemptedPages} action pages yielded ` +
              'nothing (decrypt/parse) — partial snapshot published; pages: ' +
              churnedPages.join(', ')
          )
        }
        return items
      })
    },
  }
}
