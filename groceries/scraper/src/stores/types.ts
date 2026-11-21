// StorePlugin interface — every store is pluggable (docs/plan/haqita-integration.md §1).
// Two capabilities, matching how a store publishes promos:
// - brochure: image pages that need OCR (Superindo, Lotte)
// - catalog:  structured items fetched directly (Astro; Alfamart/Indomaret future)
//
// All plugin entry points are Effects: failures surface as typed tagged
// errors (FetchError from the strategy ladder) instead of exceptions.

import type { StoreConfig } from '../config.js'
import type { RenderedCards, RenderedFetchOptions } from '../fetch/browser.js'
import type { CardCaptureOptions } from '../fetch/card-capture.js'
import type { FetchError, PdfRenderError } from '../fetch/errors.js'
import type { DownloadedImage } from '../fetch/strategy.js'
import type { RenderedPage } from '../util/pdf.js'
import type { Effect } from 'effect'

/** A single brochure page image to download and OCR. */
export interface BrochurePage {
  /** Absolute image URL to download. */
  imageUrl: string
  /** Deep-link back to the store's original brochure page (stored on observations). */
  brochureUrl: string
  /**
   * Pre-fetched page bytes (issue #322, design-arch §1.2): Indomaret's
   * rendered PDF pages arrive already downloaded, so classifyImages skips
   * the download and keys novelty on these bytes. Undefined = download
   * imageUrl as before — every store except Indomaret, byte-for-byte.
   */
  bytes?: Uint8Array
  /**
   * Filename for the page (R2 object key segment). Defaults to the
   * imageUrl's basename — always md5-prefixed by classifyImages, so a
   * rendered-page name (`…-page-01.png` / `…-page-01.jpg`, the extension
   * following the renderer's declared format) never collides across runs.
   */
  filename?: string
}

/**
 * One campaign detail-page read on a catalogue store (issue #114) — the typed
 * churn signal behind the zero-card warnings. A ZERO-CARD read has three
 * classes, not two (see `campaignPageClass`): a bare shell (the gateway
 * blanked the page — no campaign header), a hydrated-but-empty teaser (the
 * campaign header rendered, the site served no products), and a rendered grid
 * whose anchors did not match the card grammar. `hydrated` separates the
 * first from the latter two.
 */
export interface CampaignPageRead {
  url: string
  /**
   * A non-empty document heading (h1) or at least one product anchor. The
   * bare Nuxt shell a plain curl gets — and what a gateway-blanked page
   * leaves behind — carries neither (verified 2026-11-11: the 4,398-byte
   * shell has zero h1 and zero `/p/` anchors). This is deliberately a cheap,
   * class-name-free PROXY, not a proof: a generic page h1 would also mark a
   * blanked page hydrated, and no such heading exists on the observed shell.
   */
  hydrated: boolean
  /** Raw `a[href^="/p/"]` anchors the rendered DOM held. */
  productAnchors: number
  /**
   * Whether the OPTIONAL product-anchor wait hit its cap before the DOM was
   * read (issue #114 review A2). A capped read can miss a slow-but-healthy
   * page's cards, and three such pages would look like churn, so the signal
   * keeps the timing caveat next to the empty verdict instead of dressing a
   * slow page as a site change.
   */
  waitTimedOut: boolean
  /** How long the anchor wait spent (ms), bounded by the caller's cap. */
  waitedMs: number
}

/** The three shapes of a zero-card campaign read (issue #114 review A3). */
export type CampaignPageClass = 'bare-shell' | 'hydrated-empty' | 'unparsed-grid'

/**
 * Classify a zero-card campaign read. Order matters: a rendered anchor means
 * the grid hydrated and the CARD GRAMMAR (an `Rp` price in the anchor's own
 * card) is what failed — never "the site served no products".
 */
export function campaignPageClass(
  page: Pick<CampaignPageRead, 'hydrated' | 'productAnchors'>
): CampaignPageClass {
  if (page.productAnchors > 0) return 'unparsed-grid'
  return page.hydrated ? 'hydrated-empty' : 'bare-shell'
}

/** The short class label used in counts, the churn error and the journal. */
export function campaignPageClassLabel(kind: CampaignPageClass): string {
  switch (kind) {
    case 'bare-shell':
      return 'bare shell'
    case 'hydrated-empty':
      return 'hydrated but empty'
    case 'unparsed-grid':
      return 'grid rendered but unparsed'
  }
}

/** The operator sentence for ONE page's class (the zero-card warning). */
export function describeCampaignPageClass(kind: CampaignPageClass): string {
  switch (kind) {
    case 'bare-shell':
      return 'bare shell — no campaign header, the gateway blanked the page'
    case 'hydrated-empty':
      return 'campaign header hydrated, the site served no products'
    case 'unparsed-grid':
      return 'the product grid rendered anchors but no card matched the card grammar'
  }
}

/** Zero counts for the three classes — the shape the signal carries. */
export function campaignPageClassCounts(): Record<CampaignPageClass, number> {
  return { 'hydrated-empty': 0, 'unparsed-grid': 0, 'bare-shell': 0 }
}

/**
 * The class split of the EMPTY reads, rendered by ONE definition so the churn
 * error, the journal summary and any status.json consumer cannot drift
 * (issue #114 review B2).
 */
export function describeCampaignPageSplit(classes: Record<CampaignPageClass, number>): string {
  return (
    `${classes['hydrated-empty']} ${campaignPageClassLabel('hydrated-empty')}, ` +
    `${classes['unparsed-grid']} ${campaignPageClassLabel('unparsed-grid')}, ` +
    `${classes['bare-shell']} ${campaignPageClassLabel('bare-shell')}`
  )
}

/**
 * A store's incremental scrape signal (issue #114), reported after every
 * campaign visit: `empty` of the `visited` pages so far rendered zero product
 * cards, with the per-page reads that produced the count. Incremental on
 * purpose — a store interrupted by the fetch budget still leaves status.json
 * naming what the cycle saw instead of dying as a bare `fetch_timed_out`.
 * Pipeline-local: it rides status.json only, never the run report (the RumaQ
 * contract has no field for it).
 */
export interface ScrapeSignal {
  /** Campaign pages visited so far (this store's cycle). */
  visited: number
  /** Of those, pages that rendered zero product cards. */
  empty: number
  /** The class split of the `empty` reads (the counts sum to `empty`). */
  emptyClasses: Record<CampaignPageClass, number>
  /** The per-page reads, in visit order. */
  pages: CampaignPageRead[]
}

export interface FetchContext {
  /** Fetch a document through the store's strategy ladder (§2). */
  fetchHtml(url: string): Effect.Effect<string, FetchError>
  /**
   * Next.js Server Action POST (issue #25 — order.lottemart.co.id): POSTs
   * `body` (the wire-ready string, already the JSON array envelope) with the
   * `Next-Action: <actionId>` header, Content-Type text/plain;charset=UTF-8
   * and Accept: text/x-component. Rides the SAME machinery as fetchHtml: the
   * retry ladder, per-attempt timeout + budget signal, cookie jar (the
   * preceding GET warms the incap cookies the POST reuses), init.proxy, and
   * the sniffChallengeVerdict gate on the 200 body. Non-2xx fails typed
   * FetchHttpStatus (permanent 4xx are fatal — a rotated action id 404s and
   * fails fast); a challenge body over HTTP 200 fails typed
   * AntiBotChallenge — access, never structure. Decrypt/parse beyond the
   * flight text is the PLUGIN's job (its churn accounting).
   *
   * Optional, like `captureCards`: only the plain tier implements it, and
   * only server-action stores call it. The browser tier OMITS the capability
   * (the browser-POST escape hatch is deliberately unbuilt — issue #25 PR).
   */
  fetchAction?(
    url: string,
    opts: { actionId: string; body: string }
  ): Effect.Effect<string, FetchError>
  /**
   * Rendered-DOM fetch with an optional waitForSelector anchor (issue #322,
   * design-arch §2.2 — Alfamart). The plain tier aliases it to fetchHtml:
   * nothing to wait for on Tier 1. `waitForSelectorOptional` (issue #360)
   * downgrades an anchor timeout to a logged note — the DOM is read as-is
   * (teaser campaigns never render the anchor).
   */
  fetchRendered(url: string, opts?: RenderedFetchOptions): Effect.Effect<string, FetchError>
  /**
   * Rendered fetch that ALSO crops each item card while the card is in the
   * live DOM (issue #29) — one navigation, HTML and crops together. Optional
   * because only the browser tier can screenshot: a plain-tier catalogue
   * store (Astro, Tip Top) gets no such capability and simply returns items
   * without evidence, which is today's behaviour.
   */
  captureCards?(
    url: string,
    opts?: RenderedFetchOptions & { capture: CardCaptureOptions }
  ): Effect.Effect<RenderedCards, FetchError>
  /**
   * Settle ONE page's item crops while only that page's material is resident
   * (issue #31): PUT each crop once through the private brochures endpoint,
   * and return the same items carrying only the stored object URL
   * (`evidenceUrl`) — the bytes are released here, not held until the whole
   * store run has been scraped. The plugin calls it right after the page's
   * items are known and BEFORE it appends them to the run's item list, so a
   * store run's peak retained crop memory is one page.
   *
   * Best-effort by contract: an upload failure is a warning per page and the
   * affected item simply has no `evidenceUrl` (its `brochureUrl` falls back
   * to the page URL); it never fails the fetch or the store. Dry-run makes no
   * PUT and returns items with no URL either, so nothing is staged that was
   * never uploaded. The object key's page is each item's own `pageUrl`; an
   * item without one is keyed on `pageUrl` (the page the plugin settled).
   * Absent only in a context without an upload target (a plugin unit test that
   * exercises capture alone); the pipeline always hands catalogue/hybrid
   * plugins one.
   */
  uploadEvidence?(pageUrl: string, items: readonly CatalogItem[]): Effect.Effect<CatalogItem[]>
  /**
   * Raw-byte fetch with no image content gate (issue #322): a document
   * fetch (Indomaret's brochure PDFs) is honest about being non-image.
   */
  fetchDocument(url: string): Effect.Effect<DownloadedImage, FetchError>
  /**
   * PDF → page-image renderer (issue #322). Only stores that rasterize
   * documents call it; the pipeline injects util/pdf.ts's pdftoppm
   * renderer (or a test fake via PipelineOptions.renderPdf).
   */
  renderPdf(
    pdf: Uint8Array,
    opts?: { maxPages?: number }
  ): Effect.Effect<RenderedPage[], PdfRenderError>
  /**
   * Record a non-fatal anomaly for this store's run (issue #322, A4): an
   * empty campaign/brochure page that the churn sentinel must NOT fire on
   * by itself (a scheduled teaser page is a plausible non-churn state).
   * The pipeline collects these into status.json and the run report with
   * the offending URL, while the cycle continues. Structural churn is
   * still the sentinel's job — the plugin fails ScrapeStructureError when
   * the churn signature (≥ half the visited pages yielded nothing, or an
   * empty listing) appears.
   */
  warn(message: string): void
  /**
   * Record this store's incremental scrape signal (issue #114) — the typed
   * counterpart of `warn`. The pipeline folds it into the store's status.json
   * entry (per-page `{url, hydrated, productAnchors}` + the store-level
   * `emptyCampaigns: n/visited`) so an operator can tell a hydrated-but-empty
   * teaser from a gateway-blanked bare shell, and can see the churn evidence
   * even when the fetch budget later cuts the store. Optional: a context
   * without a status sink (a plugin unit test) simply discards it, exactly as
   * `warn` is the only channel a test must provide.
   */
  recordScrapeSignal?(signal: ScrapeSignal): void
  /**
   * Record PLUGIN-level item rejects into the run's reject histogram
   * (issue #25, §11.3): a record the plugin saw and refused but validation
   * would have PASSED (lotte-grosir's `bblm_tier_pricing` rows carry a name
   * and a number — they cannot honestly flow through validateProduct, and
   * plugins' only other channels, warn/recordScrapeSignal, lose the count).
   * One call per reason per page with the page's tally as `count`; the
   * pipeline bumps the named bucket via reasonBucket (unknown reasons fall
   * to 'other', so the mechanism cannot mistrinate). The histogram keeps
   * meaning "rows we saw and refused" — PAGE-level anomalies (a page the
   * plugin could not decrypt/parse) refused no rows and must NOT land here;
   * they ride the churn counter + warnings instead (§11.4).
   *
   * Optional: a context without a status sink (a plugin unit test) discards
   * the count — the warn channel is the one channel a test must provide.
   */
  recordReject?(reason: string, count: number): void
  /**
   * Per-store CHECKPOINT persistence for catalog stores whose rows are
   * re-derived from downloaded documents (issue #204 — LOTTE /promosi
   * editions): the plugin decides WHAT to checkpoint (its own blob shape,
   * validated on load), the pipeline owns WHERE and WHEN it becomes durable.
   *
   * `load` returns the persisted blob from the previous committed run — null
   * on the first run or when the file is absent/corrupt (the plugin then
   * re-derives everything; a checkpoint is an optimization, never truth).
   *
   * `commit` STAGES the blob for THIS run; the pipeline writes it only after
   * the store's batches are appended to the run outbox (runCatalogFlow's
   * appendValidatedBatch) — the append-before-remember ordering the brochure
   * novelty state uses. A crash between listItems and the outbox append
   * therefore leaves the previous checkpoint in force and the next run
   * re-fetches the affected editions (at-least-once); a save-immediately
   * design would skip them forever with nothing staged to replay.
   *
   * Optional: a context without one (a plugin unit test) reads null and
   * discards commits — the checkpoint is never load-bearing for correctness.
   */
  storeCheckpoint?: {
    load(): Effect.Effect<unknown, never>
    commit(state: unknown): void
  }
  /** RFC-3331 timestamp of the current run (shared by all stages). */
  runStartedAt: string
}

export interface BrochureStorePlugin {
  config: StoreConfig
  listBrochurePages(ctx: FetchContext): Effect.Effect<BrochurePage[], FetchError>
}

export interface CatalogStorePlugin {
  config: StoreConfig
  listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError>
}

/**
 * One hybrid run's material (issue #375, Hari-Hari): the source publishes
 * prices in two shapes, and each rides its existing pipeline — per-product
 * text tweets through the plain-text price path (catalog semantics), page
 * scans through the existing OCR path (brochure semantics). `window` is the
 * full parsed status-id window from the profile fetch (newest first) — the
 * pipeline's watermark + window-gap detector consumes it; null = blocked or
 * empty day (nothing was seen, no watermark update, the next successful
 * fetch's gap check catches whatever was missed).
 */
export interface HybridFetch {
  items: CatalogItem[]
  pages: BrochurePage[]
  window: string[] | null
  /**
   * Status ids whose embed failed or was unreadable THIS run (issue #375
   * review A1): the pipeline persists them, and an id that later leaves the
   * ~5-tweet guest window unprocessed is a lost tweet — a loud warning, the
   * same manual-fallback semantics as the window gap.
   */
  failedEmbedIds: string[]
}

export interface HybridStorePlugin {
  config: StoreConfig
  listHybrid(ctx: FetchContext): Effect.Effect<HybridFetch, FetchError>
}

/**
 * One item's visual evidence captured at scrape time (issue #29): a cropped
 * JPEG of the product card, taken while the card was in the live DOM.
 *
 * The bytes live only on the page that produced them (issue #31): the plugin
 * hands them to `FetchContext.uploadEvidence` as soon as that page's items
 * are known, and only the resulting object URL (`CatalogItem.evidenceUrl`)
 * flows on. Nothing outside the page's own capture/parse window should hold
 * an `ItemEvidence`.
 */
export interface ItemEvidence {
  bytes: Uint8Array
  /** MIME type of the bytes — the upload's Content-Type (`image/jpeg` today). */
  contentType: string
  /**
   * The plugin's own identity for this card — the capture key the bytes were
   * taken under (Alfamart's `/p/{slug}-{id}` pathname, Hari-Hari's status id).
   * It is what the upload's object name is derived from (thermos A1, PR #30):
   * a product NAME is not unique on a page, so two distinct products sharing a
   * display name would otherwise overwrite each other's crop. Null when the
   * capture carried no readable key — the pipeline then falls back to the
   * product name, which is today's (colliding) behaviour.
   */
  key: string | null
}

/** Structured item from a catalog-style source — already OCR-free. */
export interface CatalogItem {
  name: string
  brand?: string | null
  unit?: string | null
  price: number
  /**
   * The printed member/app price when the source shows one beside the shelf
   * price (issue #204 — LOTTE's NON MEMBER / member card pairs): rides the
   * same sanitize path as the OCR field (parse.ts #627 part 2) — the shelf
   * `price` is never substituted, the backend compares on the lower of the
   * two. The contract's ingest item already carries `memberPrice`; this is
   * the producer-side plumbing, not a contract change.
   */
  memberPrice?: number | null
  /**
   * The source's original/strikethrough price, when the card shows one
   * (issue #375): rides the same sanitize path as the OCR field — garbage
   * never rejects the item, it degrades to null. No catalog source has shown
   * one yet (Tip Top's cards carry a single price); the plumbing exists so a
   * parser that sees one only maps the field.
   */
  originalPrice?: number | null
  /** Promo labels as separate strings; the payload builder joins them for display. */
  promoLabels?: string[] | null
  /**
   * The source's own validity text ("Periode 01-15 November 2026"), verbatim:
   * the payload's parsePeriod turns it into the payload's validFrom/validUntil
   * (issue #375 — Tip Top ships the period in its tab header). Replaces the
   * never-read validFrom/validUntil placeholder fields this interface used to
   * carry: the parsePeriod flow is the one canonical date path.
   */
  period?: string | null
  pageUrl?: string | null
  /**
   * Cropped card screenshot for review evidence (issue #29). Optional and
   * best-effort: a plugin that cannot capture (no browser tier) or whose
   * capture failed leaves it unset/null, and the item keeps the page URL as
   * its `brochureUrl` — exactly today's behaviour. Page-local: the plugin
   * settles it through `FetchContext.uploadEvidence` before the item leaves
   * the page, after which this is null (issue #31).
   */
  evidence?: ItemEvidence | null
  /**
   * The stored object URL for this item's crop, once its page settled it
   * (issue #31). Null/absent when the item had no crop, its upload failed,
   * the run's upload breaker was open, or the run is a dry run — in every
   * case the item keeps the page URL as its evidence. This is the only
   * evidence field that travels past the page.
   */
  evidenceUrl?: string | null
}

export type StorePlugin = BrochureStorePlugin | CatalogStorePlugin | HybridStorePlugin

export function isCatalogPlugin(plugin: StorePlugin): plugin is CatalogStorePlugin {
  return plugin.config.kind === 'catalog'
}

export function isHybridPlugin(plugin: StorePlugin): plugin is HybridStorePlugin {
  return plugin.config.kind === 'hybrid'
}
