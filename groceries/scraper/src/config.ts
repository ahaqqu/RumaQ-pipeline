// Port of haqita config.yaml + per-store strategy table
// (docs/plan/haqita-integration.md §6). Thresholds and gate flags are
// consumed by the matcher (match/); the strategy table drives the fetch
// ladder.

import { randomBytes } from 'node:crypto'

import {
  positiveIntEnv,
  resolveDeadlines,
  strictPositiveIntEnv,
  type RunDeadlines,
} from './deadlines.js'
import { allGates, type GateFlags } from './match/gates.js'
import { embeddingCacheModel } from './match/embedding.js'
import { DEFAULT_EMBEDDING_CACHE_MAX_MB } from './match/embedding-cache.js'

export type FetchStrategy = 'plain' | 'browser'
/**
 * 'hybrid' (issue #375, Hari-Hari): one source publishing prices in two
 * shapes — per-product text tweets ride the plain-text price path (catalog
 * semantics) while page scans ride the existing OCR path (brochure
 * semantics). Routed by isHybridPlugin, never by kind === 'catalog'.
 */
export type StoreKind = 'brochure' | 'catalog' | 'hybrid'

export interface StoreConfig {
  slug: string
  name: string
  kind: StoreKind
  /** Which rung of the fetch ladder this store needs (§2). */
  strategy: FetchStrategy
  region: string
  website?: string
  /**
   * The retail brand family this store belongs to (issue #25, owner X4): a
   * browsing key for a future grouping UI, carried on the wire as `family`
   * (contract ingestStoreSchema — nullish, 1–64 chars). Zero gates touch it:
   * matching stays evidence-based, family never boosts or filters. Unset on
   * every store outside a family → null on the wire (explicit-null payload
   * convention).
   */
  family?: string
  /**
   * Hard cap on pages fetched per run — vision quota guard (§9).
   *
   * Overflow rule (issue #176, owner decision): a source list larger than
   * this cap FAILS the store typed (`MaxPagesExceeded`, report code 'other')
   * instead of warn-and-truncating the tail — the next run re-ingests a red
   * night, while a silently dropped tail just disappears. Each store's page
   * loop enforces it on its own source shape; deferral-style budgets keep
   * their owner-approved warn-and-defer semantics instead (yogya's campaign
   * rotation, hari-hari's novelty window — their overflow rides a later
   * run, it does not drop the tail).
   */
  maxPages: number
  /** Optional per-store proxy (Tier 3), read from this env var when set. */
  proxyEnv?: string
  /**
   * Optional Apify Proxy key env var (issue #130): when set and non-empty, the
   * store's Tier-3 egress composes an Apify residential URL from it
   * (apifyProxyUrl) and takes PRECEDENCE over `proxyEnv` — the legacy URL
   * stays the fallback, direct egress the last resort. The key exists only as
   * the composed credential: it is never logged (env-name-only discipline).
   */
  apifyKeyEnv?: string
  /**
   * Issue #179 scope guard (cost): when true, the store's Tier-3 proxy rides
   * ONLY the HTML tier (the browser tier for a browser-strategy store — the
   * challenge-gated surface); the plain tier's image and document downloads
   * stay DIRECT. A browser-strategy store's image tier is the plain tier
   * (strategy.ts dispatch), so this is where CDN-heavy brochure stores keep
   * their catalogue JPGs (~19 MB/run for yogya) off the ~$8/GB residential
   * proxy while the hub + campaign pages still ride it. Unset (the default)
   * keeps every tier the store runs on the resolved proxy — hari-hari's
   * X-facing egress, media included (#130). A plain-strategy store must not
   * set it: its HTML surface IS the plain tier, so the flag would silently
   * disable the whole Tier-3.
   */
  proxyHtmlOnly?: boolean
  /**
   * Per-store header overrides merged over DEFAULT_HEADERS on the plain
   * tier (haqita's per-store HEADERS dicts). Accept stays per-request
   * (html vs image) and always wins.
   */
  headerOverrides?: Record<string, string>
}

export interface ScraperConfig {
  ocr: {
    /** The ONE model the OCR stage sends (OpenRouter wire id). */
    model: string
    /** The ONE model the match verifier sends (same id by default). */
    verifierModel: string
    /** Extra attempts after the first on the same id (retry ladder). */
    maxRetries: number
  }
  consolidation: {
    tokenJaccardMin: number
    embeddingAutoMatch: number
    embeddingAmbiguousLow: number
    unitTolerancePct: number
    priceRatioMax: number
    /**
     * The OpenRouter wire id of the embedding model replacing haqita's
     * sentence-transformers (§6), e.g. `qwen/qwen3-embedding-8b`.
     */
    embeddingModel: string
    /**
     * The on-disk cache's model identity, derived by `embeddingCacheModel`.
     * It follows the wire model id, so a model switch invalidates the cache by
     * design: vectors from different models are not comparable. The `google/`
     * prefix is still stripped so a rollback to
     * `google/gemini-embedding-001` resolves to the bare identity the
     * direct-Google era wrote — but the state dir keeps ONE `embeddings.json`,
     * and the first successful qwen run overwrites it, so that reuse is only
     * available before the switch has run once. After that a rollback
     * re-embeds, which costs one cache fill, not data.
     */
    embeddingCacheModel: string
    /**
     * Issue #63: the embedding cache's working-set ceiling in bytes
     * (`vectors × dims × 4`, the live Float32 matrix). The startup check and
     * the embed pass fail with `embedding_cache_too_large` before allocating
     * past it, so a cache that would not fit the box's cgroup is a clean run
     * failure instead of an OOM kill. Defaults to 256 MiB
     * (DEFAULT_EMBEDDING_CACHE_MAX_BYTES, derived from the box's
     * MemoryHigh=1536M); `EMBEDDING_CACHE_MAX_MB` overrides it.
     */
    embeddingCacheMaxBytes: number
    /** AI-verifier retries (config.yaml ai_verifier.max_retries). */
    verifierRetries: number
    /**
     * AI-verifier resilience (issue #418): per-run budget — at most this
     * many generateContent attempts and this much wall-clock for the whole
     * verifier sweep; past either, remaining pairs degrade to
     * flagged-for-review (never guessed). Defaults keep a healthy sweep
     * (~111 pairs x ≤4 attempts) comfortably inside and bound the stage far
     * below the ~45-min backoff cost the 2026-11-04 503 storm produced.
     */
    verifierMaxCalls: number
    verifierMaxMs: number
    /**
     * AI-verifier circuit breaker (issue #418): this many CONSECUTIVE
     * hard-failed pairs skip the remaining verifier sweep — a degraded model
     * stops burning quota immediately instead of one doomed ladder per pair.
     */
    verifierBreakerThreshold: number
    /** Per-gate feature flags — port of config.yaml `consolidation.gates`. */
    gates: GateFlags
  }
  novelty: {
    minImageSizeKb: number
    minDimensionPx: number
  }
  /**
   * Shadow-OCR audit (issue #367; honest counting + a run cap in the #373
   * review). The gate itself is RUMAQ_OCR_AUDIT (off by default); this is the
   * RUN-level sample cap the gate spends across all stores, so an all-mode
   * night cannot burn the audit budget on one store's page list (the #367
   * Indomaret-36 incident: 36 of 42 lifetime samples, all failed).
   */
  audit: {
    maxSamples: number
  }
  /**
   * Issue #54: the two wall-clock budgets that bound a run — one store's
   * FETCH leg (STORE_FETCH_TIMEOUT_MS, issue #64: OCR is outside it, and
   * issue #104: item-evidence upload time is outside it too) and the run's
   * fetching phase (RUN_DEADLINE_MS). Consumed by the pipeline's store loop;
   * the same runDeadlineMs is the stale-lock threshold the agent uses.
   * Resolved in deadlines.ts so the CLI, the agent and the pipeline cannot
   * drift.
   */
  deadlines: RunDeadlines
  stores: StoreConfig[]
}

const env = (name: string, fallback: string): string => process.env[name] ?? fallback

/**
 * A model-id env override: trimmed, and a blank/whitespace-only value counts
 * as unset (the `storeProxyUrl` rule) so a systemd `EnvironmentFile` line
 * like `OCR_MODEL=` cannot pin an empty id and kill every vision call.
 */
const modelEnv = (name: string, fallback: string): string => {
  const value = process.env[name]?.trim()
  return value || fallback
}

/**
 * The vision model — ONE id per surface, no fallback chain.
 *
 * The retired chain (issue #347: 3.8 → 3.7 → 3.6 → 3.5 → 3.5-lite) was written
 * for OpenRouter's free tier, where a 429 on the primary meant "try another
 * model or lose the night". Every call is paid now, and the owner's standing
 * rule is fail closed rather than produce less accurate data ("wrong data is
 * hard to fix, reingest is easier"). A silent degrade to a lite rung is the
 * measured failure mode: 3.5-flash-lite covered 76.4% (107/140) of the
 * baseline rows on the committed sample against 98.6% (138/140) for the 3.6
 * rung and 100% for the 3.8 baseline (`benchmarks/report.md` §Agreement), and
 * 3.1-flash-lite truncated names outright. So a retryable provider error
 * (429/5xx/timeout) is retried on THIS id with backoff; when the ladder is
 * spent the page, the store and the run fail visibly, and the next nightly
 * re-ingests. Changing the model is a deliberate act: `OCR_MODEL` (and
 * `OCR_VERIFIER_MODEL`) pin one id, validated against the OpenRouter chat
 * catalog by the post-deploy self-check.
 *
 * `google/gemini-3.8-flash` is the successor Google's own deprecation error
 * named (issue #306), reached through OpenRouter (owner decision 2026-11-08:
 * one AI access point, one billing/topup).
 */
export const DEFAULT_VISION_MODEL = 'google/gemini-3.8-flash'

/**
 * The embedding model's OpenRouter wire id. `qwen/qwen3-embedding-8b` was
 * chosen by the committed benchmark (`benchmarks/report.md`, samples v1): it
 * scored 98.8% recall@1 (26/26 hard) against `google/gemini-embedding-001`'s
 * 76.8% (21/26 hard), at ~1/11 the measured cost. `EMBEDDING_MODEL`
 * overrides it.
 *
 * The cache identity follows the model id, so the gemini-era vectors
 * self-invalidate: the first run after this switch re-embeds the cached names
 * once and then hits its own cache. No dual-write, no migration — vectors from
 * different models are not comparable.
 */
export const DEFAULT_EMBEDDING_MODEL = 'qwen/qwen3-embedding-8b'

/**
 * Gate-4 auto-match cutoff, re-derived for `qwen/qwen3-embedding-8b` from the
 * committed calibration (`benchmarks/report.md` §Cosine-cutoff calibration;
 * 82 items, 26 hard, 2,032 entries). Measured spreads:
 *
 *   positive (item → true entry)   min 0.804  p50 0.990  max 0.997
 *   negative (item → best wrong)   min 0.765  p50 0.954  max 0.983
 *
 *   cutoff     0.70   0.75   0.80   0.85   0.90
 *   recall     98.8   98.8   98.8   97.6   96.3   (of all 82, matched right)
 *   precision  98.8   98.8   98.8   98.8   98.8   (of auto-matches, right)
 *
 * The qwen scale is compressed and the two spreads overlap, so the cutoff is
 * NOT a precision lever: the matcher commits to its best candidate and is
 * right 81/82 at every cutoff above. The one miss is `Cap Lang Minyak Kayu
 * Putih 210 ml` scoring 0.958 against a `Cap Lang Minyak Kayu Putih Plus 30 ml`
 * entry, just over its own label's 0.953 — and gate 4's unit-VALUE check
 * refuses both sides of it (210 ml against 30 ml), so production founds a
 * separate 210 ml entry instead of attaching either: a recall miss, never a
 * wrong match, and no cutoff in the sweep removes it. That check is the real
 * guard here. Since issue #108 it also refuses one-sided evidence: a parseable
 * size on one side and none on the other is incompatible, never a wildcard,
 * so a sizeless stale entry cannot auto-match a sized item. Both sides sizeless
 * stays compatible (nothing to contradict), and a size carried only in the
 * name counts as evidence so Alfamart's name-borne sizes still match. The
 * third state — a size present but dropped or flattened by the parser
 * (`400 s`, `Pack 24 x 330 ml`) — is refused when BOTH sides carry raw
 * evidence and disagree (issue #119): two different real sizes no longer merge
 * at gate 3, while a one-sided raw token stays compatible (the canonical
 * one-sided rule above is the refusal). Since #135's RC2 scope the same size
 * check covers the whole score path: the 0.55–0.80 band reaches the verifier
 * only when the size evidence agrees, and a guard rejection emits no review
 * record — the split shows up as a solo/new entry in the run report and the
 * catalogue diff. `gates.test.ts` pins the rejection, the one-sided no-match
 * (auto band and verifier band), the both-sizeless match and the raw
 * third-state rejection.
 *
 * What the cutoff decides is how many items the embedding stage settles on its
 * own. 0.80 is the highest sweep cutoff at or below every measured positive
 * (floor 0.804) — the same relation the old 0.85 had to gemini's measured
 * 0.877 positive floor — so it keeps all 82 in the auto band; 0.85 would move
 * the 0.804 alias to the verifier for no precision gain, and 0.90 two items.
 * Candidates below the cutoff keep falling to the verifier band instead of
 * being guessed.
 */
export const EMBEDDING_AUTO_MATCH = 0.8

/**
 * Below this cosine the embedding stage abstains (`no_match` — the item founds
 * or attaches by the existing path); the [EMBEDDING_AMBIGUOUS_LOW,
 * EMBEDDING_AUTO_MATCH) band goes to the AI verifier — but only when the size
 * evidence agrees (#135 RC2): a size-refused pair is split at gate 4, before
 * the verifier. Unchanged by the qwen switch: it is a floor, not the match
 * cutoff, and qwen's negative spread sits mostly above it, so the verifier
 * still receives every size-compatible weak candidate.
 */
export const EMBEDDING_AMBIGUOUS_LOW = 0.55

/**
 * The Lotte source switch (issue #25, owner X4/X5): 'order' (the default)
 * scrapes the ordering site's wholesale catalog under `lotte-grosir` while
 * `lotte-mart` goes dormant — ABSENT from the run's store list (zero fetch
 * attempts, no status.json line, no run-report entry: absence is the by-design
 * representation of dormancy); 'site' is the revert lever, restoring the
 * mart entry verbatim (below) and dropping grosir. modelEnv strictness: trim,
 * and anything that is not exactly 'site' falls to 'order' — unset, empty,
 * whitespace, garbage and 'SITE' all mean the default. No lowercasing.
 */
export type LotteSource = 'order' | 'site'

export function lotteSourceFromEnv(): LotteSource {
  return process.env.LOTTE_SOURCE?.trim() === 'site' ? 'site' : 'order'
}

/**
 * QA-08 (OCR QA 2026-11-18): the slugs the Lotte source switch configured
 * OUT — dormant by design (issue #25). This is the existing dormancy surface,
 * read as data: 'order' runs the grosir catalog and benches the mart, 'site'
 * is the revert lever and benches grosir instead. The RUN-level representation
 * is still absence (zero fetch attempts, no status store entry, no run-report
 * entry); the monitoring block alone synthesizes an explicit `dormant` row
 * from this list so the monitor can tell a configured-out store from one that
 * quietly did nothing — the distinction the finding says the monitor lacks.
 */
export function dormantStoreSlugs(): string[] {
  return lotteSourceFromEnv() === 'order' ? ['lotte-mart'] : ['lotte-grosir']
}

/**
 * The dormant mart entry, VERBATIM (browser/brochure/en-US override/
 * LOTTE_PROXY_URL) so `LOTTE_SOURCE=site` is the exact pre-#25 behavior —
 * with ONE intentional delta binding per owner X4: `family: 'lotte'` (both
 * Lotte registrations carry it; the contract shipped the field in Wave 10).
 * `lotte.ts` and its registration are untouched; site mode is a revert
 * lever, not a maintained feature.
 */
const LOTTE_MART: StoreConfig = {
  // Lotte sits behind Imperva Incapsula → Tier-2 browser strategy.
  // Plugin lands in PR3; registered now for the reachability gate.
  // haqita's lotte.py overrode Accept-Language to en-US for every
  // plain-tier request (listing + images) — kept verbatim, though the
  // 2026-10-28 probe (see ARCHITECTURE.md) showed even the exact haqita
  // client+headers receives the Incapsula challenge from a Jakarta
  // residential IP today: the override is fidelity, not a bypass.
  slug: 'lotte-mart',
  name: 'Lotte Mart',
  kind: 'brochure',
  strategy: 'browser',
  region: 'jakarta',
  website: 'https://www.lottemart.co.id/',
  maxPages: 40,
  proxyEnv: 'LOTTE_PROXY_URL',
  headerOverrides: { 'Accept-Language': 'en-US,en;q=0.5' },
  family: 'lotte',
}

/**
 * The ordering-site catalog store (issue #25): order.lottemart.co.id's
 * harga-spesial wholesale list, fetched with the Next.js server-action POST
 * capability (fetchAction) over the plain tier — page GET (cookie warm) →
 * chunk GETs (action id from the page chunk, AES key from the shared
 * api-client chunk the HTML references; any resolution failure warns + pins)
 * → one encrypted POST per 20-item page, 40 pages ≈ 790 items. Imperva
 * fronts the host (Incapsula verdict row, issue #25) but gated nothing at
 * probe time from a residential IP; the box egress is untested, so
 * LOTTE_PROXY_URL is the sanctioned Tier-3 egress — SHARED with lotte-mart
 * (same WAF account, one credential pool; host-agnostic storeProxyUrl).
 * `family: 'lotte'` groups it with the dormant mart under one brand (X4).
 * The outlet rides the action payload (`str_cd '06007'` Alam Sutera —
 * outlet-scoped labeling, X1); there is no outlet field in the model.
 * maxPages 60 covers today's 827 items across 42 pages with headroom
 * (issue #176); growth past the cap now FAILS the store typed
 * (MaxPagesExceeded) instead of warn-and-truncating the tail — the
 * 2026-11-18 nightly silently skipped the 27-item tail under the old
 * warn-and-continue rule.
 */
const LOTTE_GROSIR: StoreConfig = {
  slug: 'lotte-grosir',
  name: 'Lotte Grosir Alam Sutera',
  kind: 'catalog',
  strategy: 'plain',
  region: 'jakarta',
  website: 'https://order.lottemart.co.id/',
  maxPages: 60,
  proxyEnv: 'LOTTE_PROXY_URL',
  family: 'lotte',
}

/**
 * The re-sourced LOTTE grosir store (issue #204) — supersedes `lotte-grosir`
 * (order.lottemart.co.id, decommissioned 2026-11-19 per issue #198: the
 * domain 301s to corporate). The old slug stays dormant AS-IS — never
 * deleted, never re-pointed — so the dead machinery's history stays readable
 * and the old snapshot series ends honestly at its last good publish. The
 * new source is the Wholesale/Grosir PROMO BROCHURE program on
 * www.lottemart.co.id/promosi: a server-rendered CodeIgniter hub listing 12
 * dated catalog cards (the grosir section carries 7, one shared with the
 * mart section), each with a /media/{id}/{hash}/orig.pdf whose embedded
 * TEXT LAYER carries the prices — a PDF-text catalog store, no OCR, no
 * browser tier (probed 2026-11-21: plain curl 200s, Imperva present but
 * unchallenged from this egress; the VPS-egress risk is the day-one caveat,
 * LOTTE_PROXY_URL is the sanctioned Tier-3 egress — shared WAF account with
 * the other lotte registrations). Kind stays 'catalog' (CatalogItem rows
 * straight to validation, alfamart/astro semantics); strategy 'plain' (text
 * layer + server-rendered hub need no JS). maxPages caps the orig.pdf
 * DOWNLOADS per run — the checkpoint (store-state.json, StoreCheckpoint)
 * keeps a nightly to 1 hub GET + only-new editions, and the biweekly
 * "Solusi Belanja" rotation turns over 6-7 editions at once, so 12 covers a
 * full rotation with headroom; growth past the cap fails typed
 * (MaxPagesExceeded, issue #176). Price-basis caveat carried from the #198
 * decision: this is the retail promo brochure printed in grosir units, not
 * the old first-party wholesale ordering price list.
 */
const LOTTE_GROSIR_PROMOSI: StoreConfig = {
  slug: 'lotte-grosir-promosi',
  name: 'Lotte Grosir Promosi',
  kind: 'catalog',
  strategy: 'plain',
  region: 'jakarta',
  website: 'https://www.lottemart.co.id/',
  maxPages: 12,
  proxyEnv: 'LOTTE_PROXY_URL',
  family: 'lotte',
}

export function loadConfig(): ScraperConfig {
  const embeddingModel = env('EMBEDDING_MODEL', DEFAULT_EMBEDDING_MODEL)
  const lotteSource = lotteSourceFromEnv()
  return {
    ocr: {
      // ONE id per vision surface (see DEFAULT_VISION_MODEL). `OCR_MODEL` /
      // `OCR_VERIFIER_MODEL` are the deliberate override — trimmed, and a
      // blank value means the shipped default (the storeProxyUrl rule). The
      // retired `OCR_MODEL_CHAIN` / `OCR_VERIFIER_MODEL_CHAIN` are NOT read:
      // a stale chain value in the box env changes nothing, which is exactly
      // the point — a chain can no longer be re-introduced by accident.
      model: modelEnv('OCR_MODEL', DEFAULT_VISION_MODEL),
      verifierModel: modelEnv('OCR_VERIFIER_MODEL', DEFAULT_VISION_MODEL),
      maxRetries: 2,
    },
    consolidation: {
      tokenJaccardMin: 0.3,
      embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
      embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
      unitTolerancePct: 15,
      priceRatioMax: 3.0,
      embeddingModel,
      embeddingCacheModel: embeddingCacheModel(embeddingModel),
      // Issue #63: the working-set ceiling. Positive MB only; a garbage or
      // non-positive value keeps the shipped default (an unbounded cache is
      // the incident this knob exists to end).
      embeddingCacheMaxBytes:
        positiveIntEnv('EMBEDDING_CACHE_MAX_MB', DEFAULT_EMBEDDING_CACHE_MAX_MB) * 1024 * 1024,
      verifierRetries: 3,
      verifierMaxCalls: positiveIntEnv('RUMAQ_VERIFIER_MAX_CALLS', 400),
      verifierMaxMs: positiveIntEnv('RUMAQ_VERIFIER_MAX_MS', 30 * 60 * 1000),
      verifierBreakerThreshold: positiveIntEnv('RUMAQ_VERIFIER_BREAKER_THRESHOLD', 5),
      // allGates() is the single all-on source — a new gate flag must never
      // be remembered here AND in gates.ts separately.
      gates: allGates(),
    },
    novelty: {
      minImageSizeKb: 50,
      minDimensionPx: 300,
    },
    audit: {
      // 12 shadow calls/night over the stores in scope is enough to measure a
      // 1,000-row night without doubling its vision-call cost; a 429/503 storm
      // stops spending at the same bound (failures spend a slot too).
      maxSamples: positiveIntEnv('RUMAQ_OCR_AUDIT_MAX_SAMPLES', 12),
    },
    deadlines: resolveDeadlines(),
    stores: [
      {
        slug: 'superindo',
        name: 'Superindo',
        kind: 'brochure',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://www.superindo.co.id/',
        maxPages: 40,
        proxyEnv: 'SUPERINDO_PROXY_URL',
      },
      // Issue #25: exactly one legacy Lotte entry per mode. 'order' (the
      // default) runs the grosir catalog store; 'site' restores the dormant
      // mart verbatim (LOTTE_MART above). Scoping interaction: `--stores
      // lotte-mart` while dormant filters to empty → scopedPlugins returns
      // [] → the pipeline's typed "no matching stores" failure before any
      // IO — a scope request for a dormant slug fails fast and typed; it
      // never silently scrapes nothing. Issue #204: the re-sourced
      // promosi store rides BESIDE the legacy switch — it is a different
      // instrument (the /promosi brochure program, not the order-site
      // price list) with its own slug and snapshot series; the dead
      // lotte-grosir stays on the legacy switch untouched until the owner
      // decommissions it (issue #198 follow-up).
      ...(lotteSource === 'order' ? [LOTTE_GROSIR] : [LOTTE_MART]),
      LOTTE_GROSIR_PROMOSI,
      {
        // Astro (astronauts.id) — the first catalog store: category pages
        // server-render the inventory JSON, so Tier-1 plain fetch needs no
        // OCR and no API headers. maxPages caps category pages, not images.
        slug: 'astro',
        name: 'Astro',
        kind: 'catalog',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://www.astronauts.id/',
        maxPages: 10,
      },
      {
        // Hypermart promo-koran — plain WordPress/Elementor page; the weekly
        // koran is ~11 full-page JPGs directly in the static HTML (superindo
        // shape, no PDF step). Zero anti-bot observed 2026-10-30. Filenames
        // (JAWA-N.jpg) are refreshed in place weekly → novelty keys on the
        // content MD5 (fetch/state.ts), never on the URL (cache-control
        // max-age=604800).
        slug: 'hypermart',
        name: 'Hypermart',
        kind: 'brochure',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://www.hypermart.co.id/',
        maxPages: 40,
        proxyEnv: 'HYPERMART_PROXY_URL',
      },
      {
        // Indomaret promosi — server-rendered WordPress hub; ~10 weekly
        // brochure PDFs behind per-brochure static pages (pdfUrl in the
        // Real3D-Flipbook config). Pages render to 150 DPI PNGs via poppler's
        // pdftoppm (util/pdf.ts) and feed the unchanged OCR flow; maxPages
        // clamps at render time in hub document order (design-arch §1.2).
        // Cloudflare-fronted but unchallenged 2026-10-30; EU-DC IP untested →
        // proxyEnv ready (by-design skip until configured).
        slug: 'indomaret',
        name: 'Indomaret',
        kind: 'brochure',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://www.indomaret.co.id/',
        maxPages: 40,
        proxyEnv: 'INDOMARET_PROXY_URL',
      },
      {
        // Alfamart (alfagift.id) — Nuxt shell + fingerprint-gated gateway;
        // nothing serves to plain fetch, but an anonymous headless browser
        // renders structured promo product cards (catalog semantics: no
        // OCR, no R2, no novelty state). First catalog+browser combination —
        // maxPages caps campaign detail-page visits (Chromium budget =
        // 1 + maxPages navigations/cycle, design-arch §5). Gateway API out
        // of scope (FingerprintJS).
        slug: 'alfamart',
        name: 'Alfamart',
        kind: 'catalog',
        strategy: 'browser',
        region: 'jakarta',
        website: 'https://alfagift.id/',
        maxPages: 40,
        proxyEnv: 'ALFAMART_PROXY_URL',
      },
      {
        // Tip Top (tiptop.co.id, issue #375 wave-2) — plain-fetch catalog
        // store over the site's own promo product cards: the biweekly
        // /promo-products/katalog and the weekly /promo-products/jsm share
        // one server-rendered template whose cards carry the discounted
        // price directly in the HTML (no OCR; period header rides parsePeriod
        // → validFrom/validUntil). Card sample ≤ 12/period; the full catalog
        // also ships as a per-period PDF (future brochure path if deeper
        // coverage is ever needed). Zero anti-bot observed 2026-11-03, and
        // the template is unchanged across the 2025-02 → 2026-11 Wayback
        // snapshots; no original/strikethrough price exists in the observed
        // grammar (see stores/tiptop.ts). maxPages caps the two promo pages.
        slug: 'tip-top',
        name: 'Tip Top',
        kind: 'catalog',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://www.tiptop.co.id/',
        maxPages: 10,
      },
      {
        // Hari-Hari (issue #375 wave-2, owner-approved X source) — the first
        // hybrid store: no live first-party website (harihari.co.id has
        // served an under-construction page site-wide since 2020), so the
        // official X account @hariharips is the source. One browser-tier
        // profile fetch/day (x-state.json gates the spend — an attempt is a
        // spend, a blocked day is a skipped day, no same-day retry), then
        // per-tweet embed JSON via cdn.syndication.twimg.com (no auth):
        // per-product price tweets ("Promo Kentang Granola Rp. 1.999/100g,
        // Periode 31 Oktober – 06 November 2026") ride the plain-text price
        // path, catalog page scans (PAS "Halaman 1–3" captions) ride the
        // existing OCR path at ?format=jpg&name=large. Snowflake watermark +
        // window-gap detector live in the pipeline (processHybridStore).
        // Platform caveat owner-accepted 2026-11-01: x.com robots.txt
        // disallows all automation; the content is the store's own public
        // posts at ~6 requests/day. Proxy is expected on the VPS (X
        // hard-gates datacenter ranges); owner decision 2026-11-19 (issue
        // #130): the X-facing egress rides Apify Proxy residential —
        // HARIHARI_APIFY_KEY (composed by storeProxyUrl, one per-run session
        // so the profile fetch and the embed calls share one residential IP)
        // → HARIHARI_PROXY_URL (the legacy fallback) → direct, and with
        // neither set the by-design needs-proxy skip applies (lotte
        // pattern). maxPages caps the
        // embed fetches AND the OCR-queued media pages (enforced clamp).
        // Viability threshold (review A3): the guest window is ~5 tweets
        // and the cadence is nightly, so the design covers a posting rate
        // of up to ~5/day; the account's observed rate is ~2.5/day (owner
        // ok 2026-11-03). Above ~5/day the gap warning fires nightly (true
        // positives) and operation becomes routinely manual — the monitor
        // makes that visible rather than the design silently degrading.
        slug: 'hari-hari',
        name: 'Hari-Hari',
        kind: 'hybrid',
        strategy: 'browser',
        region: 'jakarta',
        website: 'https://x.com/hariharips',
        maxPages: 10,
        proxyEnv: 'HARIHARI_PROXY_URL',
        apifyKeyEnv: 'HARIHARI_APIFY_KEY',
      },
      {
        // Yogya (yogyagroup.com, issue #375 wave-2) — brochure store over
        // the group's own digital-catalogue pages: the homepage's
        // #katalog_promosi section links the active campaigns
        // (promo.yogyagroup.com/promo?id=N, DOM order = freshness
        // contract), each campaign page server-renders its full-page
        // catalogue JPGs in a static swiper carousel (mno.yogyagroup.com
        // /digital-catalogue/, UI icons excluded by the /configuration/
        // path). Probed clean 2026-11-03 (1080x1527 JPEGs ~475 KB/page, no
        // PDF step); on 2026-11-04 the hub began serving a Trend Micro TSP
        // bot-challenge interstitial over HTTP 200 to the VPS egress
        // (issue #417) — moved plain → browser (the lotte-mart pattern:
        // the challenge usually self-resolves under real JS, and a
        // persisting challenge escalates to the Tier-3 decision). The
        // challenge is IP-triggered, so clean-IP probes stay green while
        // the VPS is gated. Tier-3 egress (issue #179, owner decision
        // 2026-11-19, under the #411 Apify umbrella): YOGYA_APIFY_KEY
        // composes the Apify residential URL through the shared #130
        // helper (apifyProxyUrl, precedence written once in
        // resolveStoreProxy) and rides ONLY the challenge-gated HTML
        // surface (hub + campaign pages, the browser tier) —
        // YOGYA_PROXY_URL stays the legacy fallback, direct the last
        // resort; with neither set the by-design needs-proxy skip applies
        // (lotte pattern). proxyHtmlOnly keeps the mno.yogyagroup.com CDN
        // image fetches DIRECT: the CDN is not challenge-gated (probe
        // 2026-11-19: hub, campaign page and catalogue JPEG all clean, no
        // markers), and the ~19 MB/run image volume must not ride the
        // ~$8/GB residential proxy — HTML-only proxying is negligible.
        // yogya.co.id serves
        // a stale *.pel.co.id certificate (a misconfigured domain, not
        // Yogya's infra) — yogyagroup.com is the real first-party surface.
        // maxPages clamps the flattened page list over a campaign order
        // that ROTATES by the run's epoch day (review A1: a fixed hub
        // order clamps the same tail every run — live 2026-11-03: 5
        // concurrent campaigns carry 81 pages against this budget, so
        // rotation + MD5 novelty is what gets every campaign's pages OCR'd
        // across consecutive runs; any truncation/deferral warns). Cost
        // decision: maxPages stays 40 (owner flag, not raised here).
        slug: 'yogya',
        name: 'Yogya',
        kind: 'brochure',
        strategy: 'browser',
        region: 'yogyakarta',
        website: 'https://www.yogyagroup.com/',
        maxPages: 40,
        proxyEnv: 'YOGYA_PROXY_URL',
        apifyKeyEnv: 'YOGYA_APIFY_KEY',
        proxyHtmlOnly: true,
      },
    ],
  }
}

export function storeBySlug(config: ScraperConfig, slug: string): StoreConfig | undefined {
  return config.stores.find((store) => store.slug === slug)
}

/**
 * The Apify Proxy connection endpoint (docs.apify.com/proxy): one host, one
 * port, authentication entirely in the userinfo — the username carries
 * comma-separated parameters, the password is the proxy key. The scheme is
 * verified against the current docs at implementation time (issue #130) and
 * not configurable per store.
 */
const APIFY_PROXY_HOST = 'proxy.apify.com'
const APIFY_PROXY_PORT = 8000

/**
 * The Apify Proxy connection string (issue #130):
 * `http://groups-<group>,session-<session>:<key>@proxy.apify.com:8000`.
 * The session pins one residential IP for its lifetime, so the store's
 * profile fetch and its per-tweet calls share one egress; the key is
 * percent-encoded because userinfo credentials are decoded by every URL
 * parser on both fetch tiers (Bun's fetch proxy, Playwright's
 * chromiumProxyOptions) and a raw key could carry characters the URL grammar
 * reserves. Exported for the sibling Apify-backed store (issue #179): the
 * composition is generic, only the env wiring is per store.
 */
export function apifyProxyUrl(options: { key: string; group?: string; session?: string }): string {
  const params = [`groups-${options.group ?? 'RESIDENTIAL'}`]
  if (options.session) params.push(`session-${options.session}`)
  // The username composes from checked parameters (group name, session id —
  // both charset-safe below); only the key is external input.
  return (
    `http://${params.join(',')}:${encodeURIComponent(options.key)}` +
    `@${APIFY_PROXY_HOST}:${APIFY_PROXY_PORT}`
  )
}

/**
 * One Apify session id per slug, memoized for the process (issue #130): one
 * process is one nightly run, so every composition within the run — the
 * pipeline's needs-proxy check, the plain fetcher, the browser launcher, the
 * evidence label — sees the SAME session and rides ONE residential IP, while
 * the next night starts fresh (no run inherits the last one's IP reputation).
 * Slugs are host-grammar (`hari-hari`); Apify session ids admit
 * [0-9a-zA-Z._~] only, 50 chars max — non-conforming characters fold to '_'.
 *
 * The `escalation` kind (issue #179 follow-up: transport-timeout escalation)
 * memoizes under a DISTINCT per-slug key, so the browser tier's escalation
 * session composes a session id that differs from the primary's — a fresh
 * residential IP for the same key, which is the whole point of an escalation
 * that re-attempts a page whose primary-session navigation timed out. Still
 * one id per run (every escalated page shares it), still fresh next run.
 */
const apifySessions = new Map<string, string>()

function apifySessionId(slug: string, kind: 'primary' | 'escalation' = 'primary'): string {
  const memoKey = kind === 'escalation' ? `${slug}:escalation` : slug
  const existing = apifySessions.get(memoKey)
  if (existing) return existing
  const id = `${memoKey.replace(/[^0-9a-zA-Z._~]/g, '_')}_${randomBytes(8).toString('hex')}`
  apifySessions.set(memoKey, id)
  return id
}

/**
 * The store's Tier-3 source, precedence written ONCE (issue #130): the Apify
 * key env var (residential egress, composed) when set, the legacy per-store
 * URL env var when set, direct egress otherwise. `storeProxyUrl` (the URL the
 * fetch tiers ride) and `storeProxyEnvName` (the env NAME the evidence
 * labels carry) are projections of this one resolution, so the transport and
 * its logs cannot disagree about which credential is in effect. The `session`
 * kind only reshapes the APIFY composition's session id (primary vs
 * escalation, above) — the env precedence and the legacy URL are identical
 * for both.
 */
function resolveStoreProxy(
  store: StoreConfig,
  session: 'primary' | 'escalation' = 'primary'
): { url: string; envName: string } | undefined {
  if (store.apifyKeyEnv) {
    const key = process.env[store.apifyKeyEnv]?.trim()
    if (key) {
      return {
        url: apifyProxyUrl({ key, session: apifySessionId(store.slug, session) }),
        envName: store.apifyKeyEnv,
      }
    }
  }
  if (store.proxyEnv) {
    const legacy = process.env[store.proxyEnv]?.trim()
    if (legacy) return { url: legacy, envName: store.proxyEnv }
  }
  return undefined
}

/**
 * The store's Tier-3 proxy URL (§2). An empty or whitespace-only value counts
 * as not configured — the pipeline's by-design needs-proxy skip keys off
 * this, so `LOTTE_PROXY_URL=` must never be treated as a working proxy. The
 * Apify key env var takes precedence when the store declares one (issue
 * #130); the key material lives only inside the composed credential.
 */
export function storeProxyUrl(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store)?.url
}

/**
 * The env var NAME whose value is the store's effective Tier-3 proxy, by the
 * same resolution `storeProxyUrl` composes from — undefined when no source is
 * configured. Names only, never values (the #133 evidence discipline).
 */
export function storeProxyEnvName(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store)?.envName
}

/**
 * The store's Tier-3 source composed for the browser tier's ESCALATION
 * session (issue #179 follow-up: the transport-timeout escalation). Same
 * precedence, same env var, same credential discipline as `storeProxyUrl` —
 * the ONLY difference is the Apify session id: a distinct per-run escalation
 * session (apifySessionId's `escalation` kind), so the escalation navigates
 * from a fresh residential IP instead of re-riding the exact session whose
 * navigations timed out. A legacy `proxyEnv` source composes identically to
 * the primary (a fixed credential has no session axis; the escalation there
 * is still a fresh browser transport). Undefined when no source is
 * configured — the escalation has nothing to engage and never runs. The URL
 * is transport-internal: never logged, never labeled (the evidence lines
 * carry `proxyEvidenceLabel`'s env NAME only).
 */
export function storeEscalationProxyUrl(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store, 'escalation')?.url
}

/**
 * The goto budget a PROXIED navigation gets (issues #130/#179): the
 * 2026-11-19/20/21 nightlies died as `TimeoutError: goto: Timeout 30000ms
 * exceeded` on hari-hari's and yogya's Apify residential egress — primary
 * ladder AND the fresh-session Tier-3 escalation, every stall EXACTLY the
 * 30 s goto cap, never a faster error and never an auth/fingerprint shape.
 * Two targets, two stores, one constant: the budget is the failure, not the
 * targets. Apify residential routing adds latency the direct path never pays
 * (proxy handshake + exit-node churn), so a navigation riding the store's
 * Tier-3 proxy (resolveStoreProxy precedence above) gets 90 s while DIRECT
 * navigations keep today's 30 s. `STORE_PROXY_GOTO_TIMEOUT_MS` overrides the
 * shipped default — through strictPositiveIntEnv, because for a wall-clock
 * budget `90m` is a typo meaning "90 ms", not 90 seconds. Read once at
 * fetcher creation, like the composed proxy URL (the run's static-env
 * discipline, thermos C3 on #199).
 */
export const DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS = 90_000

/**
 * The proxied navigation's goto budget: `STORE_PROXY_GOTO_TIMEOUT_MS` when a
 * positive-integer value is configured, `DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS`
 * otherwise. Unset/garbage/`<=0` all mean the shipped default — there is
 * deliberately no env path to an unbounded navigation (an unbounded goto is
 * the STORE_FETCH_TIMEOUT_MS incident in miniature). The `env` parameter is
 * injectable for tests, like resolveDeadlines'.
 */
export function storeProxyGotoTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return strictPositiveIntEnv(
    'STORE_PROXY_GOTO_TIMEOUT_MS',
    DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS,
    env
  )
}

/**
 * The Tier-3 proxy's effect for the evidence lines, by ENV VAR NAME only
 * (issue #133): `per-store (<name>)` naming the env var actually in effect —
 * the Apify key when it wins the precedence (issue #130), the legacy URL
 * otherwise — read through the same resolution the fetch ladder composes
 * from, so the label cannot disagree with the transport. That agreement
 * holds for RUN-STATIC env (thermos C3 on #199): the transport snapshots the
 * composed proxy URL ONCE at fetcher creation while this label re-reads the
 * names at warn time, so an env edit MID-RUN could desync the two — ruled
 * out by the run's static-env discipline (env is fixed before the fetch leg
 * starts). Unset names every
 * candidate: `none (HARIHARI_APIFY_KEY or HARIHARI_PROXY_URL unset)`.
 *
 * Lives beside the resolution it reads (moved from the hari-hari plugin with
 * issue #130's follow-up): the blocked-day evidence block AND the
 * transport-failure warnings share it, and every Apify-backed store (yogya,
 * #179) gets the same label for free. The env-var NAME is the only proxy
 * identity a line may carry — never the composed URL, never a value.
 */
export function proxyEvidenceLabel(store: StoreConfig): string {
  const name = storeProxyEnvName(store)
  if (name !== undefined) return `per-store (${name})`
  const candidates = [store.apifyKeyEnv, store.proxyEnv].filter(
    (envName): envName is string => envName !== undefined
  )
  return candidates.length > 0
    ? `none (${candidates.join(' or ')} unset)`
    : 'none (per-store proxy unset)'
}

/**
 * The error line a ` [proxy=…]` warning composes from, with any trailing
 * proxy attribution fragment REMOVED (thermos C1 on #202): the
 * transport-timeout escalation's typed failure composes its own fragment,
 * and appending the label to it unconditionally would double the fragment on
 * exactly the escalated night the label matters most. The caller strips
 * here and appends the canonical label UNCONDITIONALLY — a bare skip would
 * leave the error's own fragment exposed to the warning's middle clamp,
 * which cuts exactly the tail the line exists to carry, while the appended
 * tail is the one `boundedWarningLine` guarantees to survive. One shape
 * definition, beside the label that defines it.
 */
export function stripTrailingProxyFragment(line: string): string {
  return line.replace(/ \[proxy=[^\]]*\]$/, '')
}
