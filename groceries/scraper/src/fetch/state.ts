// Novelty detection (port of haqita base_scraper.py state + classify loop):
// URL+MD5 state.json so unchanged brochure pages are never re-OCR'd or
// re-published — bytes are still downloaded once per run to compute the MD5
// (vision quota guard, docs/plan/haqita-integration.md §9).

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Cause, Data, Effect } from 'effect'

import type { BrochurePage } from '../stores/types.js'
import { writeFileAtomic, wrapIo } from '../util/io.js'
// The dimension probe lives beside the perceptual hash (C1's decode guard
// needs it first); re-exported here so every existing importer stays put.
import { hammingDistanceHex, perceptualHash, probeImageDimensions } from './phash.js'

export { probeImageDimensions } from './phash.js'
export type { ImageDimensions } from './phash.js'
import type { DownloadedImage, StoreFetcher } from './strategy.js'

export class StateIo extends Data.TaggedError('StateIo')<{
  op: string
  path: string
  cause: unknown
  message: string
}> {}

const io = wrapIo(StateIo)

// --- run pause flag (issue #219) ---------------------------------------------
//
// A file-based pause switch: `<stateDir>/PAUSED` present = the box is paused.
// Both run entries (main.ts nightly, agent.ts Scrape-Now poll) check it at
// start and short-circuit with exit 0 / no work. File-based on purpose — no
// env edit and no deploy to toggle, and the rumaq-scraper user owns its state
// dir, so the operator (or any root shell) touches one file.

/** The pause flag's name inside the state dir (see isPaused). */
export const PAUSED_FILENAME = 'PAUSED'

/**
 * Whether the run pause flag `<stateDir>/PAUSED` exists. Never fails: an
 * unreadable state dir reads as "not paused" (a scrape on a box we cannot
 * stat is still better than a scrape every entry refuses for an IO reason —
 * the same best-effort posture as the run-lock metadata). Any existing entry,
 * file or directory, pauses: an operator creates a file, and misdetecting a
 * stray directory as "running" would scrape a box someone tried to stop.
 */
export function isPaused(stateDir: string): Effect.Effect<boolean, never> {
  return Effect.tryPromise({
    try: () => stat(path.join(stateDir, PAUSED_FILENAME)),
    catch: () => null, // ENOENT and every IO error read as "not paused"
  }).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false))
  )
}

// --- novelty reset (issue #219, the re-ingest loop) ---------------------------
//
// A resetNovelty Scrape-Now command purges ONE store's novelty machinery
// before its phase, so every currently-live page re-classifies as new and
// re-OCRs (the fill loop's push → review → fix → re-push cycle needs the gate
// open again on every re-push). The purge set is fixed by NAME — every entry
// below is a "have I seen this?" memory; anything else in the store dir (the
// outbox's run-*.jsonl above all — paid OCR's at-least-once publish state)
// survives untouched:
//   state.json       — brochure novelty md5 + perceptual hashes
//   x-state.json     — X-source watermark (Hari-Hari's one-fetch-per-day gate)
//   store-state.json — the plugin edition checkpoint (#204). ONE store's
//                      steady-state skip reads only this checkpoint
//                      (lotte-grosir-promosi — for it the checkpoint IS the
//                      novelty gate, so leaving it would make a reset a silent
//                      no-op); the name filters to no-op for every other
//                      store, which never writes one.
//   images/          — the downloaded brochure pages (all dated runs)
// Bounded by construction: the caller passes the single store's directory.

/**
 * One store's state-dir entries that remember "already seen/processed". The
 * reset removes exactly these, present or not.
 */
const NOVELTY_STATE_ENTRIES = ['state.json', 'x-state.json', 'store-state.json', 'images'] as const

export interface NoveltyReset {
  /** Basenames actually removed, alphabetically — the log line's evidence. */
  removed: string[]
}

/**
 * Purge one store's novelty state (see the block comment above for the set
 * and why). Missing entries are fine — a first-ever reset on a fresh store
 * purges nothing — and every removal is recursive+forced so a partially
 * written tree still goes. A failure is TYPED (StateIo) and the caller fails
 * that store's run with it: a reset that half-fired must not silently pass
 * for a run the operator believes re-scraped everything.
 */
export function resetNoveltyState(storeDir: string): Effect.Effect<NoveltyReset, StateIo> {
  return io('readdir', storeDir, () => readdir(storeDir, { withFileTypes: true })).pipe(
    Effect.map((entries) => entries.map((entry) => entry.name)),
    // A missing store dir has nothing to purge — not an error.
    Effect.catchIf(
      (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
      () => Effect.succeed([] as string[])
    ),
    Effect.flatMap((names) => {
      const present = names
        .filter((name) => (NOVELTY_STATE_ENTRIES as readonly string[]).includes(name))
        .sort()
      return Effect.forEach(present, (name) =>
        io('rm', path.join(storeDir, name), () =>
          rm(path.join(storeDir, name), { recursive: true, force: true })
        ).pipe(Effect.as(name))
      ).pipe(Effect.map((removed) => ({ removed: removed.sort() })))
    })
  )
}

export interface ScraperState {
  lastRun: string | null
  /**
   * MD5 hashes of processed brochure images, oldest first. Entries are bare
   * hashes — novelty only ever reads the md5, and a compact list keeps the
   * per-image state.json rewrite cheap; legacy object entries are compacted
   * on load. Bounded by MAX_PROCESSED_HASHES (FIFO eviction).
   */
  processed: string[]
  /**
   * F8 (OCR QA 2026-11-18): perceptual hashes of PROCESSED images, recorded
   * at the same checkpoint as the md5 — never earlier, because an image whose
   * OCR failed must stay re-OCR-able, and a hash recorded before the OCR
   * outcome would mask exactly that retry (the at-least-once rule the
   * append-before-remember ordering already encodes for the outbox). Additive
   * and optional: a state.json from before the field existed loads unchanged,
   * and the fallback only ever compares against entries it actually has.
   */
  perceptual?: PerceptualEntry[]
}

/** One processed image's perceptual-hash record (see ScraperState.perceptual). */
export interface PerceptualEntry {
  /** The processed image's MD5 — the file-hash novelty key this complements. */
  md5: string
  /** The blockhash over a 16×16 grid (256 hash bits, 64 hex chars). */
  phash: string
  /** Decoded pixel dimensions at persist time — the comparison's shape bound. */
  width: number
  height: number
  /** ISO time the image was processed — the freshness bound of the window. */
  at: string
}

/**
 * Novelty retention cap: at most this many md5 hashes are kept (evicted
 * oldest-first). ~40 images/run/day ≈ 15k entries/year, so 50k covers years
 * of brochures while keeping state.json bounded; a page unseen for that long
 * is a genuinely new observation if it ever reappears.
 */
export const MAX_PROCESSED_HASHES = 50_000

/** Record a processed md5 in state, evicting the oldest beyond the cap. */
export function rememberProcessed(state: ScraperState, md5: string): void {
  state.processed.push(md5)
  if (state.processed.length > MAX_PROCESSED_HASHES) {
    state.processed.splice(0, state.processed.length - MAX_PROCESSED_HASHES)
  }
}

/**
 * F8: how far back a perceptual match may reach. The evidence class is a
 * same-week leaflet re-served re-encoded (JAWA-1: downloaded 11-12 under
 * 8fc78cfa, again 11-13 under d323ac4e), so a one-week window covers it;
 * a page that returns bytes-different after a week is a new observation,
 * not a duplicate. Same bound as IMAGE_RETENTION_DAYS, by design.
 */
export const PHASH_WINDOW_DAYS = 7

/**
 * F8: the Hamming bound under which two 256-bit hashes declare the same
 * picture. Measured on leaflet-shaped fixtures (product-tile grid, shared
 * template, three seeds; hash computed on the 256-wide downscale): a
 * same-image re-encode moves ≤ 3 bits (all qualities 25–95 plus PNG),
 * a genuinely different page of the SAME template (4+ of 48 tiles changed)
 * ≥ 8, a different campaign ≥ 76 — 6 sits above the whole measured
 * re-encode population and below the different-page population. The known
 * trade-off, documented because the tests pin it: a page with only 1–2 of
 * its tiles refreshed can be perceptually identical to the processed one
 * (measured 0–6) and will be skipped — for those the unchanged tiles were
 * already published and the changed tiles surface when the window expires,
 * because a skipped image is NEVER remembered as processed. The WORSE
 * subclass, stated plainly: a PRICE-TEXT-ONLY refresh (same layout, same
 * photos, every price bar's digits changed) measures 0–2 and is equally
 * skipped — and for THAT subclass the changed prices are exactly what does
 * not reach the pipeline for the whole window; the "already published"
 * mitigation does not apply. A skipped image is therefore never silent:
 * the pipeline folds every perceptual skip into the store's `warnings`
 * (status.json + run report) so the monitor sees the dedupe instead of a
 * quiet zero. Tightening this bound to catch the subclass would give up
 * re-encode coverage (the re-encode population starts at 0) — an owner
 * decision, deliberately not taken here. A perceptual skip additionally
 * requires the same store (per-store state), a matching aspect ratio and
 * a live window entry, and records BOTH hashes for QA audit.
 */
export const PHASH_MAX_HAMMING_DISTANCE = 6

/**
 * F8: the aspect-ratio bound (|a−b| / max ≤ tolerance). A re-encode keeps
 * the picture's shape; comparing only shape-alike images keeps a hash
 * coincidence on a differently-shaped image (banner vs full page) from ever
 * skipping. 2% tolerates decode-rounding drift, not a different crop.
 */
export const PHASH_ASPECT_TOLERANCE = 0.02

/**
 * Record one processed image's perceptual hash. Evicts entries outside the
 * window first (age beats count here: the comparison is windowed, so a
 * stale entry is dead weight), then bounds the list like the md5 cap.
 */
export function rememberPerceptual(state: ScraperState, entry: PerceptualEntry): void {
  const list = (state.perceptual ??= [])
  const windowMs = PHASH_WINDOW_DAYS * 24 * 60 * 60 * 1000
  const oldest = Date.parse(entry.at) - windowMs
  state.perceptual = list.filter((existing) => Date.parse(existing.at) >= oldest)
  state.perceptual.push(entry)
  if (state.perceptual.length > MAX_PROCESSED_HASHES) {
    state.perceptual.splice(0, state.perceptual.length - MAX_PROCESSED_HASHES)
  }
}

/**
 * Whether two dimension pairs carry the same shape within
 * PHASH_ASPECT_TOLERANCE. Dimensions of 0 (unprobeable) never match — an
 * unbounded comparison is not a comparison.
 */
export function aspectRatioClose(
  a: { width: number; height: number },
  b: { width: number; height: number }
): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  const ratioA = a.width / a.height
  const ratioB = b.width / b.height
  const largest = Math.max(ratioA, ratioB)
  if (largest <= 0) return false
  return Math.abs(ratioA - ratioB) / largest <= PHASH_ASPECT_TOLERANCE
}

/**
 * The processed image the given perceptual hash duplicates, if any: an
 * entry inside PHASH_WINDOW_DAYS, of the same shape (aspectRatioClose) and
 * within PHASH_MAX_HAMMING_DISTANCE bits. All three bounds must hold — a
 * hash coincidence outside the shape or the window is not evidence.
 */
export function findPerceptualDuplicate(
  state: ScraperState,
  phash: string,
  dimensions: { width: number; height: number },
  now: string
): { entry: PerceptualEntry; distance: number } | null {
  const list = state.perceptual
  if (!list || list.length === 0) return null
  const windowMs = PHASH_WINDOW_DAYS * 24 * 60 * 60 * 1000
  const oldest = Date.parse(now) - windowMs
  let best: { entry: PerceptualEntry; distance: number } | null = null
  for (const entry of list) {
    if (Date.parse(entry.at) < oldest) continue
    if (!aspectRatioClose(dimensions, entry)) continue
    const distance = hammingDistanceHex(phash, entry.phash)
    if (distance === null || distance > PHASH_MAX_HAMMING_DISTANCE) continue
    if (!best || distance < best.distance) best = { entry, distance }
  }
  return best
}

/**
 * Normalize `perceptual` entries: junk (wrong types, non-hex garbage) is
 * dropped rather than crashing the run — same recovery contract as
 * compactProcessed below.
 */
function parsePerceptual(entries: unknown): PerceptualEntry[] | undefined {
  if (!Array.isArray(entries)) return undefined
  const parsed = entries.flatMap((entry) => {
    const candidate = entry as Partial<PerceptualEntry> | null
    if (
      typeof candidate?.md5 !== 'string' ||
      typeof candidate?.phash !== 'string' ||
      typeof candidate?.width !== 'number' ||
      typeof candidate?.height !== 'number' ||
      typeof candidate?.at !== 'string' ||
      Number.isNaN(Date.parse(candidate.at))
    ) {
      return []
    }
    return [
      {
        md5: candidate.md5,
        phash: candidate.phash,
        width: candidate.width,
        height: candidate.height,
        at: candidate.at,
      },
    ]
  })
  return parsed.length > 0 ? parsed : undefined
}

/**
 * Normalize `processed` entries: legacy state files recorded full objects
 * ({ filename, md5, imageUrl, ... }) — compact them to the md5 novelty
 * reads. Unknown junk entries are dropped rather than crashing the run.
 */
function compactProcessed(entries: unknown): string[] {
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry) => {
    if (typeof entry === 'string') return [entry]
    const md5 = (entry as { md5?: unknown } | null)?.md5
    return typeof md5 === 'string' ? [md5] : []
  })
}

export function md5Hash(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex')
}

export function loadState(stateFile: string): Effect.Effect<ScraperState, StateIo> {
  return io('read', stateFile, async () => {
    let parsed: { lastRun?: string | null; processed?: unknown; perceptual?: unknown }
    try {
      parsed = JSON.parse(await readFile(stateFile, 'utf8')) as {
        lastRun?: string | null
        processed?: unknown
        perceptual?: unknown
      }
    } catch (cause) {
      // Corrupt JSON (e.g. truncated by a crash before saves were atomic)
      // starts fresh — re-OCR of one run's images — instead of bricking the
      // nightly job until a human deletes the file. Real IO errors keep
      // their typed mapping.
      if ((cause as NodeJS.ErrnoException)?.code) throw cause
      return { lastRun: null, processed: [] }
    }
    // F8: present only when the file carries usable entries, so a legacy
    // state round-trips byte-shaped (toEqual) instead of growing a field.
    const perceptual = parsePerceptual(parsed.perceptual)
    return {
      lastRun: parsed.lastRun ?? null,
      processed: compactProcessed(parsed.processed),
      ...(perceptual === undefined ? {} : { perceptual }),
    }
  }).pipe(
    Effect.catchIf(
      (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
      () => Effect.succeed<ScraperState>({ lastRun: null, processed: [] })
    )
  )
}

export function saveState(state: ScraperState, stateFile: string): Effect.Effect<void, StateIo> {
  return io('ensure-dir', path.dirname(stateFile), () =>
    mkdir(path.dirname(stateFile), { recursive: true })
  ).pipe(
    Effect.flatMap(() =>
      // Atomic (temp + rename): a kill mid-save must never leave a truncated
      // state.json behind (same idiom as the catalog/embedding saves).
      io('write', stateFile, () =>
        writeFileAtomic(stateFile, JSON.stringify(state, null, 2) + '\n')
      )
    )
  )
}

/**
 * The X-source policy state (issue #375, Hari-Hari) — a dedicated file next
 * to the store's novelty state.json (`<stateDir>/<slug>/x-state.json`), so
 * the novelty machinery and the platform-spend gate never share bytes.
 * Ids are decimal STRINGS: snowflakes (e.g. 2116689427107811554) exceed
 * Number.MAX_SAFE_INTEGER, and the compare lives in
 * stores/harihari.ts (compareStatusIds) — length, then lexicographic.
 */
export interface XRunState {
  /** Asia/Jakarta calendar day of the last profile-fetch ATTEMPT. */
  lastFetchDate: string | null
  /** Last-seen max status id — the watermark the gap detector compares against. */
  watermark: string | null
  /** Oldest id in the last successful window (observability for the gap). */
  oldestWindowId: string | null
  /**
   * Embeds that failed or were unreadable in the last run (issue #375
   * review A1): an id still in the next window is recovered/retried by the
   * embed sweep; an id that left the window unprocessed is a lost tweet —
   * the pipeline warns loudly and routes to the manual fallback.
   */
  failedEmbedIds: string[]
}

const FRESH_X_STATE: XRunState = {
  lastFetchDate: null,
  watermark: null,
  oldestWindowId: null,
  failedEmbedIds: [],
}

export function loadXState(stateFile: string): Effect.Effect<XRunState, StateIo> {
  return io('read', stateFile, async () => {
    let parsed: Partial<XRunState> | undefined
    try {
      parsed = JSON.parse(await readFile(stateFile, 'utf8')) as Partial<XRunState>
    } catch (cause) {
      // Corrupt JSON starts fresh (one re-spent X fetch day) instead of
      // bricking the nightly — same recovery contract as loadState above.
      if ((cause as NodeJS.ErrnoException)?.code) throw cause
      return FRESH_X_STATE
    }
    return {
      lastFetchDate: typeof parsed?.lastFetchDate === 'string' ? parsed.lastFetchDate : null,
      watermark: typeof parsed?.watermark === 'string' ? parsed.watermark : null,
      oldestWindowId: typeof parsed?.oldestWindowId === 'string' ? parsed.oldestWindowId : null,
      failedEmbedIds: Array.isArray(parsed?.failedEmbedIds)
        ? parsed.failedEmbedIds.filter((id): id is string => typeof id === 'string')
        : [],
    }
  }).pipe(
    Effect.catchIf(
      (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
      () => Effect.succeed<XRunState>({ ...FRESH_X_STATE })
    )
  )
}

export function saveXState(state: XRunState, stateFile: string): Effect.Effect<void, StateIo> {
  return io('ensure-dir', path.dirname(stateFile), () =>
    mkdir(path.dirname(stateFile), { recursive: true })
  ).pipe(
    Effect.flatMap(() =>
      io('write', stateFile, () =>
        writeFileAtomic(stateFile, JSON.stringify(state, null, 2) + '\n')
      )
    )
  )
}

/**
 * The PLUGIN checkpoint blob (issue #204 — stores/types.ts StoreCheckpoint):
 * a dedicated file next to the store's novelty state.json
 * (`<stateDir>/<slug>/store-state.json`), so the checkpoint blob a store
 * plugin owns never shares bytes with the brochure novelty machinery. The
 * blob is OPAQUE here (the plugin validates its own shape on load); this
 * module owns only the file discipline: atomic write, ENOENT → null,
 * corrupt JSON → null (a checkpoint is an optimization — a broken one costs
 * a full re-fetch, never a failed run). Every failure collapses into the
 * never-failing shape the FetchContext capability promises: load never
 * fails the store, save failures resolve false so the caller can warn.
 */
export function loadStoreCheckpoint(stateFile: string): Effect.Effect<unknown, never> {
  return Effect.tryPromise({
    try: () => readFile(stateFile, 'utf8'),
    catch: () => null, // ENOENT and every IO error read as "no checkpoint"
  }).pipe(
    Effect.map((text) => {
      try {
        return JSON.parse(text) as unknown
      } catch {
        return null // corrupt JSON reads as "no checkpoint" (full re-fetch)
      }
    }),
    Effect.catch(() => Effect.succeed(null))
  )
}

export function saveStoreCheckpoint(
  state: unknown,
  stateFile: string
): Effect.Effect<boolean, never> {
  return Effect.suspend(() =>
    io('ensure-dir', path.dirname(stateFile), () =>
      mkdir(path.dirname(stateFile), { recursive: true })
    ).pipe(
      Effect.flatMap(() =>
        io('write', stateFile, () =>
          writeFileAtomic(stateFile, JSON.stringify(state, null, 2) + '\n')
        )
      ),
      Effect.map(() => true),
      Effect.catch(() => Effect.succeed(false))
    )
  )
}

/**
 * Extract a safe filename from a URL — or accept a bare filename outright
 * (issue #322: Indomaret's rendered pages arrive named, not URL-addressed).
 * Adds an MD5 prefix so the same basename with different content never
 * overwrites.
 *
 * The result always fits the Worker's URL-safe key charset
 * `[A-Za-z0-9._()-]` (backend/src/lib/brochures.ts parseBrochureKey /
 * FILENAME_PATTERN — the filename is a path segment on BOTH the PUT and the
 * public GET route, so that charset is deliberate and the scraper normalizes
 * instead of asking the Worker to loosen it). Issue #17: Yogya catalogs
 * percent-encode spaces in image names (`Floor%20Display%2044_….jpg`); a
 * literal `%20` used to ride the upload's `encodeURIComponent` as `%2520`
 * and the Worker answered 404 "Invalid brochure key". So: guarded
 * `decodeURIComponent` first (a malformed escape like a lone `%` keeps the
 * raw basename instead of throwing), then every char outside the charset
 * becomes `_` (runs collapsed). Parentheses survive — real store fixtures
 * carry them (e.g. "HEMAT_E_20_(1)_DKI").
 *
 * The result also fits the pattern's LENGTH bound (issue #15 F3): the Worker
 * refuses `{1,200}`, so an over-long basename 404'd with the same error class
 * the charset fix closed. The stem yields, keeping the md5 anchor and the
 * extension.
 */
export function filenameFromUrl(url: string, md5Prefix = ''): string {
  let name = /^[a-z][a-z0-9+.-]*:\/\//i.test(url)
    ? path.basename(new URL(url).pathname)
    : path.basename(url)
  try {
    name = decodeURIComponent(name)
  } catch {
    // Malformed percent-escape — keep the raw basename; sanitize handles the
    // stray `%` below.
  }
  name = name.replace(/[^A-Za-z0-9._()-]+/g, '_')
  // A degenerate name takes the timestamped fallback: empty, extensionless —
  // or DOT-ONLY (issue #15 F1). `.` and `..` are inside the charset and do
  // contain a dot, so the "has a dot" test alone let them through, and the
  // guarded decode above turns `%2E`/`%2E%2E` into exactly those. Production
  // always composes an md5 anchor (which anchors `..` to `.._a1b2c3d4`), but
  // the guard must hold for every caller, prefix or not.
  if (!name || name === '.' || name === '..' || !name.includes('.')) {
    name = `${fallbackStem()}.jpg`
  }
  const ext = path.extname(name)
  const suffix = md5Prefix ? `_${md5Prefix.slice(0, 8)}` : ''
  return composeFilename(path.basename(name, ext), ext, suffix)
}

/**
 * The Worker's filename length bound — `FILENAME_PATTERN`'s `{1,200}` (see
 * filenameFromUrl). An over-long name is rejected on the PUT exactly like a
 * charset violation, so the scraper satisfies the WHOLE pattern (issue #15
 * F3), not just its charset.
 */
const WORKER_MAX_FILENAME_CHARS = 200

/** The fallback name's stem: a fixed shape that fits any bound. */
function fallbackStem(): string {
  return `promo_${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`
}

/**
 * Compose `stem + <md5 anchor> + ext`, capped at the Worker's bound (issue
 * #15 F3): the stem gives way so the anchor and the extension survive, which
 * keeps "the same basename with different content never overwrites" true even
 * for an over-long name. A "stem" with no room left means what followed the
 * last dot is not an extension at all — a dot inside a 300-char basename, not
 * a file type — so the timestamped fallback is the only bounded shape left.
 */
function composeFilename(stem: string, ext: string, suffix: string): string {
  const stemBudget = WORKER_MAX_FILENAME_CHARS - suffix.length - ext.length
  if (stemBudget < 1) return `${fallbackStem()}${suffix}.jpg`
  return `${stem.slice(0, stemBudget)}${suffix}${ext}`
}

const EXTENSION_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
}

/** Inline-image types the vision API accepts — anything else is clamped. */
const VISION_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
])

/**
 * Best-effort content type of downloaded brochure bytes — the vision model's
 * inlineData needs the true type, and a wrong declaration risks an API 400
 * or degraded extraction. Magic bytes win for the sniffable pair (a lying
 * header must not override the actual bytes), then the server's image/*
 * declaration, then the URL extension; every guess is clamped to the types
 * accepts, falling back to jpeg (the only format stores
 * have served so far). Dependency-free by design.
 */
export function imageMimeType(input: {
  contentTypeHeader?: string | null
  bytes: Uint8Array
  url?: string
}): string {
  if (
    input.bytes.length > 4 &&
    input.bytes[0] === 0x89 &&
    input.bytes[1] === 0x50 &&
    input.bytes[2] === 0x4e &&
    input.bytes[3] === 0x47
  ) {
    return 'image/png'
  }
  if (input.bytes.length > 2 && input.bytes[0] === 0xff && input.bytes[1] === 0xd8) {
    return 'image/jpeg'
  }
  const header = input.contentTypeHeader?.split(';')[0]?.trim().toLowerCase()
  if (header && VISION_IMAGE_TYPES.has(header)) return header
  if (input.url) {
    try {
      const byExtension = EXTENSION_MIME[path.extname(new URL(input.url).pathname).toLowerCase()]
      if (byExtension) return byExtension
    } catch {
      // Malformed URL — fall through to the default.
    }
  }
  return 'image/jpeg'
}

export interface ClassifyOptions {
  /** Directory images are written to. */
  imagesDir: string
  minImageSizeKb: number
  minDimensionPx: number
  fetcher: Pick<StoreFetcher, 'fetchBytes'>
  log?: (message: string) => void
  /**
   * F8: injectable clock for the perceptual window's "now" (and the entries'
   * downloadedAt). Production leaves it unset (wall clock); the pipeline
   * threads its OWN `options.now` so the recorded perceptual `at` (the run's
   * scrapedAt) and the comparison's window read from ONE clock — a fixed
   * test/embedded clock must not compare itself against the wall clock.
   */
  now?: () => Date
}

export interface ClassifiedImage {
  filename: string
  md5: string
  imageUrl: string
  brochureUrl: string
  downloadedAt: string
  /**
   * Content type derived at download time (magic bytes, then server
   * declaration, then URL extension — clamped to the vision-supported types)
   * — threaded to the vision call so the data URL never misdeclares a PNG page
   * as jpeg.
   */
  contentType: string
  /**
   * Absolute path the file is written to. Only NEW images are written to
   * disk — existing entries are classified without re-writing their bytes.
   */
  filePath: string
  /**
   * F8: the image's perceptual hash (blockhash, 64 hex chars), computed once
   * at download/persist time. Present only when the bytes decoded; the
   * pipeline records it into state.perceptual at the same checkpoint as the
   * md5 (after a successful OCR/upload), so the hash never masks a retry.
   */
  phash?: string
  /**
   * F8: decoded pixel dimensions, when probeable — the shape bound the
   * perceptual comparison needs (recorded next to the hash).
   */
  dimensions?: { width: number; height: number }
}

export interface ClassifyResult {
  newImages: ClassifiedImage[]
  existingImages: ClassifiedImage[]
  /** Skipped in this run: too small, duplicate content, or failed download. */
  skipped: { imageUrl: string; reason: string }[]
}

/**
 * Download brochure pages, filter by size/dimension/novelty, and classify
 * against known MD5s. Mirrors haqita download_and_classify: an image is
 * "existing" when its content hash was already processed, so re-runs are
 * cheap and OCR only ever sees new pages. Download failures are skipped,
 * never fatal — one bad image must not block the daily snapshot.
 */
export function classifyImages(
  pages: BrochurePage[],
  state: ScraperState,
  options: ClassifyOptions
): Effect.Effect<ClassifyResult, StateIo> {
  const knownHashes = new Set(state.processed)
  const seenThisRun = new Set<string>()
  const result: ClassifyResult = { newImages: [], existingImages: [], skipped: [] }
  const minSize = options.minImageSizeKb * 1024
  const log = options.log ?? (() => {})
  const nowAt = options.now ?? (() => new Date())

  const download = (page: BrochurePage): Effect.Effect<DownloadedImage | null> =>
    // Pre-fetched bytes (issue #322, Indomaret's rendered PDF pages) skip
    // the download entirely — the bytes are already in hand, so novelty
    // keys on them and no image-gated fetch ever sees the PDF URL.
    page.bytes
      ? Effect.succeed({ bytes: page.bytes, contentType: null })
      : options.fetcher.fetchBytes(page.imageUrl).pipe(
          // Total recovery: a failed download is a skip, never a run failure —
          // one bad image must not block the daily snapshot.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              const error = Cause.squash(cause)
              result.skipped.push({
                imageUrl: page.imageUrl,
                reason: `download_failed: ${error instanceof Error ? error.message : String(error)}`,
              })
              return null
            })
          )
        )

  const classifyBytes = (
    page: BrochurePage,
    downloaded: DownloadedImage
  ): Effect.Effect<void, StateIo> =>
    Effect.suspend(() => {
      const data = downloaded.bytes
      if (data.byteLength < minSize) {
        const reason = `too_small_file: ${data.byteLength} bytes`
        log(`[SKIP] ${path.basename(page.imageUrl)} — ${reason}`)
        result.skipped.push({ imageUrl: page.imageUrl, reason })
        return Effect.succeed(undefined)
      }

      // Unparseable images pass the dimension check, like haqita's PIL fallback.
      const dimensions = probeImageDimensions(data)
      if (
        dimensions &&
        dimensions.width < options.minDimensionPx &&
        dimensions.height < options.minDimensionPx
      ) {
        const reason = `too_small_image: ${dimensions.width}x${dimensions.height}`
        log(`[SKIP] ${path.basename(page.imageUrl)} — ${reason}`)
        result.skipped.push({ imageUrl: page.imageUrl, reason })
        return Effect.succeed(undefined)
      }

      const hash = md5Hash(data)
      if (seenThisRun.has(hash)) {
        result.skipped.push({ imageUrl: page.imageUrl, reason: 'duplicate_content' })
        return Effect.succeed(undefined)
      }
      seenThisRun.add(hash)

      const filename = filenameFromUrl(page.filename ?? page.imageUrl, hash)
      const filePath = path.join(options.imagesDir, filename)
      const downloadedAt = nowAt().toISOString()
      const entry: ClassifiedImage = {
        filename,
        md5: hash,
        imageUrl: page.imageUrl,
        brochureUrl: page.brochureUrl,
        downloadedAt,
        contentType: imageMimeType({
          contentTypeHeader: downloaded.contentType,
          bytes: data,
          url: page.imageUrl,
        }),
        filePath,
      }
      if (knownHashes.has(hash)) {
        result.existingImages.push(entry)
        log(`[SKIP] ${filename} — already processed (MD5 match)`)
        return Effect.succeed(undefined)
      }
      // F8 perceptual fallback: the file hash is NEW, but the store may be
      // re-serving the same picture re-encoded (bytes changed, content did
      // not). Hash once here at download/persist time and compare against
      // this store's PROCESSED images inside the window — a match skips the
      // re-OCR with a recorded reason instead of paying for it again. Every
      // bound must hold (same store is inherent: the state is per-store, plus
      // window + aspect ratio + Hamming distance), and the reason carries both
      // hashes so QA can audit the skip. An undecodable image (no hash) falls
      // through to the ordinary path — the fallback can only ever skip, never
      // fail.
      const phash = perceptualHash(data)
      if (phash !== null && dimensions) {
        entry.phash = phash
        entry.dimensions = dimensions
        const duplicate = findPerceptualDuplicate(state, phash, dimensions, downloadedAt)
        if (duplicate) {
          const reason =
            `perceptual_duplication: same picture as processed ${duplicate.entry.md5} ` +
            `(hamming ${duplicate.distance}/${PHASH_MAX_HAMMING_DISTANCE}, ` +
            `new phash ${phash}, stored ${duplicate.entry.phash})`
          log(`[SKIP] ${filename} — ${reason}`)
          result.skipped.push({ imageUrl: page.imageUrl, reason })
          return Effect.succeed(undefined)
        }
      }
      return io('write', filePath, () => writeFile(filePath, data)).pipe(
        Effect.map(() => {
          result.newImages.push(entry)
          log(`[NEW] ${filename}`)
        })
      )
    })

  const classifyPage = (page: BrochurePage): Effect.Effect<void, StateIo> =>
    download(page).pipe(
      Effect.flatMap((downloaded) =>
        downloaded === null ? Effect.succeed(undefined) : classifyBytes(page, downloaded)
      )
    )

  return io('ensure-dir', options.imagesDir, () =>
    mkdir(options.imagesDir, { recursive: true })
  ).pipe(
    Effect.flatMap(() => Effect.forEach(pages, (page) => classifyPage(page))),
    Effect.flatMap(() => Effect.succeed(result))
  )
}

/** Brochure images are kept this many days after the run that published them (plan §6). */
export const IMAGE_RETENTION_DAYS = 7

function parseDateDir(name: string): Date | null {
  const year = Number(name.slice(0, 4))
  const month = Number(name.slice(4, 6))
  const day = Number(name.slice(6, 8))
  if (!year || !month || !day) return null
  // Dated dirs are scrapedAt UTC prefixes — validate via UTC round-trip.
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date
    : null
}

export interface PruneImagesOptions {
  /** Injectable clock so tests are deterministic. */
  now?: Date
  maxAgeDays?: number
  log?: (message: string) => void
}

/**
 * Delete dated image directories under `imagesRoot` older than
 * `maxAgeDays` (plan §6: images are pruned 7 days after the run that
 * published them — the VPS state dir must not grow without bound). Only
 * `YYYYMMDD` directories are considered, so state.json and the run items
 * files elsewhere in the state dir are never touched.
 */
export function pruneImages(
  imagesRoot: string,
  options: PruneImagesOptions = {}
): Effect.Effect<string[], StateIo> {
  const nowMs = (options.now ?? new Date()).getTime()
  const maxAgeMs = (options.maxAgeDays ?? IMAGE_RETENTION_DAYS) * 24 * 60 * 60 * 1000
  const log = options.log ?? (() => {})

  return Effect.suspend(() =>
    io('readdir', imagesRoot, () => readdir(imagesRoot, { withFileTypes: true })).pipe(
      Effect.catchIf(
        (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
        () => Effect.succeed([])
      ),
      Effect.flatMap((entries) =>
        Effect.forEach(entries, (entry) =>
          Effect.suspend(() => {
            if (!entry.isDirectory() || !/^\d{8}$/.test(entry.name)) return Effect.succeed(null)
            const dirDate = parseDateDir(entry.name)
            if (!dirDate || nowMs - dirDate.getTime() <= maxAgeMs) return Effect.succeed(null)
            return io('rm', path.join(imagesRoot, entry.name), () =>
              rm(path.join(imagesRoot, entry.name), { recursive: true, force: true })
            ).pipe(
              Effect.map(() => {
                log(`[prune] removed images/${entry.name}`)
                return entry.name
              })
            )
          })
        ).pipe(Effect.map((names) => names.filter((name): name is string => name !== null)))
      )
    )
  )
}
