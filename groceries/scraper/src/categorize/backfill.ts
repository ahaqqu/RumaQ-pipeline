// Replay-backfill job (issue #373, checklist item 5): OFFLINE and
// IDEMPOTENT — classifies historical price_observations by product name and
// writes the derived answers back to the Worker. Derived layer only: it
// reads names from the backfill queue, classifies them with the same
// name-hash cache + decision-model-primary + rules-fallback machinery the
// nightly uses, and POSTs the answers. It NEVER re-scrapes and never touches the OCR
// outbox. Safe to re-run at any point: the Worker's writes are IS NULL
// guarded (RumaQ backend lib/taxonomy-backfill.ts) and the queue drains as
// products get classified.
//
// Run (on the box, or anywhere with the ingest credentials):
//   bun groceries/scraper/src/backfill-cli.ts [--state-dir=DIR]
//
// Environment: RUMAQ_INGEST_URL + RUMAQ_INGEST_SECRET (the nightly's
// existing values), OPEN_ROUTER_KEY. Flags (low confidence / rules↔model
// disagreement) are logged and counted — the offline job carries no run
// report, so they do not ride the review queue from here; the nightly's
// guard covers live traffic.

import { Effect } from 'effect'

import { loadCategoryCache, saveCategoryCache, type CategoryCache } from './cache.js'
import { classifyItems, type ClassifyItem } from './classify.js'
import { createDecisionClient, type FetchLike, type DecisionClient } from './decision.js'
import { TAXO_VERSION } from './taxonomy.js'

export class BackfillError extends Error {}

export interface BackfillSummary {
  classified: number
  cacheHits: number
  fallbackRules: number
  lowConfidence: number
  disagreements: number
  batchesPosted: number
  unknownProducts: number
  /** Names left unclassified (no rules hit and no decision-model answer). */
  unclassified: number
}

export interface BackfillOptions {
  stateDir: string
  ingestUrl?: string
  ingestSecret?: string
  fetch?: FetchLike
  decisionClient?: DecisionClient
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /** Queue page size — the Worker clamps to its own 200 ceiling. */
  pageSize?: number
  /** Max queue passes before the job stops; a write-back that keeps failing
   * ends the job (typed error), never spins. The idempotent re-run continues
   * where the last one left off. */
  maxPasses?: number
}

interface QueuePage {
  products: Array<{ productKey: string; name: string }>
  hasMore: boolean
}

interface ApplyResult {
  productsUpdated: number
  observationsStamped: number
  unknownProducts: number
}

/** The shape classifyItems reads off a queued name — no parser runs here. */
function queuedItem(product: { productKey: string; name: string }): ClassifyItem {
  return {
    product: {
      name: product.name,
      brand: null,
      unit: null,
      price: 0,
      memberPrice: null,
      originalPrice: null,
      promo: null,
      period: null,
      ocrRawPrice: '',
      imageSource: 'backfill',
    },
    storeSlug: 'backfill',
    itemBrochureUrl: null,
    itemSourceUrl: null,
    productKey: product.productKey,
  }
}

export function runBackfill(
  options: BackfillOptions
): Effect.Effect<BackfillSummary, BackfillError> {
  const log = options.log ?? (() => {})
  const fetchFn = options.fetch ?? fetch
  const pageSize = options.pageSize ?? 200
  const maxPasses = options.maxPasses ?? 10_000
  const cacheFile = `${options.stateDir}/category-cache.json`

  const endpoint = Effect.try({
    try: () => {
      const ingestUrl = options.ingestUrl ?? process.env.RUMAQ_INGEST_URL
      const secret = options.ingestSecret ?? process.env.RUMAQ_INGEST_SECRET
      if (!ingestUrl || !secret) {
        throw new BackfillError(
          'RUMAQ_INGEST_URL and RUMAQ_INGEST_SECRET are required for backfill'
        )
      }
      return { base: new URL(ingestUrl).origin, secret }
    },
    catch: (cause) => (cause instanceof BackfillError ? cause : new BackfillError(String(cause))),
  })

  const cacheLoad = loadCategoryCache(cacheFile, TAXO_VERSION).pipe(
    Effect.mapError((cause) => new BackfillError(`category cache load failed: ${String(cause)}`))
  )

  const onePass = (
    endpoint: { base: string; secret: string },
    decision: DecisionClient,
    cache: CategoryCache,
    summary: BackfillSummary
  ): Effect.Effect<boolean, BackfillError> =>
    Effect.gen(function* () {
      const queueRes = yield* Effect.tryPromise({
        try: () =>
          fetchFn(`${endpoint.base}/api/internal/prices/backfill/queue?limit=${pageSize}`, {
            headers: { Authorization: `Bearer ${endpoint.secret}` },
            signal: AbortSignal.timeout(30_000),
          }),
        catch: (cause) => new BackfillError(`backfill queue read failed: ${String(cause)}`),
      })
      if (!queueRes.ok) {
        return yield* Effect.fail(
          new BackfillError(`backfill queue returned HTTP ${queueRes.status}`)
        )
      }
      const page = yield* Effect.tryPromise({
        try: () => queueRes.json() as Promise<QueuePage>,
        catch: (cause) => new BackfillError(`backfill queue parse failed: ${String(cause)}`),
      })
      if (page.products.length === 0) return false

      const items = page.products.map(queuedItem)
      const outcome = yield* classifyItems(items, {
        decision,
        cache,
        cacheFile,
        log,
      })
      summary.classified += outcome.stats.classified
      summary.cacheHits += outcome.stats.cacheHits
      summary.fallbackRules += outcome.stats.fallbackRules
      summary.lowConfidence += outcome.stats.lowConfidence
      summary.disagreements += outcome.stats.disagreements
      if (outcome.stats.lowConfidence > 0 || outcome.stats.disagreements > 0) {
        for (const flag of outcome.flags) {
          log(
            `[backfill] flag (${flag.kind}, confidence ${flag.confidence}): ${flag.name}` +
              (flag.rulesCategory ? ` — rules said ${flag.rulesCategory}` : '')
          )
        }
      }

      const answers = page.products
        .map((p) => ({
          productKey: p.productKey,
          category: outcome.byName.get(p.name)?.category ?? null,
        }))
        .filter((a): a is { productKey: string; category: string } => a.category !== null)
      summary.unclassified += page.products.length - answers.length

      if (answers.length > 0) {
        const applyRes = yield* Effect.tryPromise({
          try: () =>
            fetchFn(`${endpoint.base}/api/internal/prices/backfill/categories`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${endpoint.secret}`,
              },
              body: JSON.stringify({
                schemaVersion: 1,
                taxoVersion: TAXO_VERSION,
                items: answers,
              }),
              signal: AbortSignal.timeout(60_000),
            }),
          catch: (cause) => new BackfillError(`backfill write-back failed: ${String(cause)}`),
        })
        if (!applyRes.ok) {
          return yield* Effect.fail(
            new BackfillError(`backfill write-back returned HTTP ${applyRes.status}`)
          )
        }
        const applied = yield* Effect.tryPromise({
          try: () => applyRes.json() as Promise<ApplyResult>,
          catch: (cause) => new BackfillError(`backfill write-back parse failed: ${String(cause)}`),
        })
        summary.batchesPosted++
        summary.unknownProducts += applied.unknownProducts
        log(
          `[backfill] posted ${answers.length} answer(s): ${applied.productsUpdated} category fill(s), ` +
            `${applied.observationsStamped} stamp(s), ${applied.unknownProducts} unknown key(s)`
        )
      }
      if (answers.length === 0) {
        // Nothing can leave the queue this pass: the next pass would read
        // the identical page and re-attempt every name — paid decision calls
        // for zero progress, up to maxPasses. Stop; the job is idempotent, so
        // a re-run (next night, decision model healthy) resumes where this one
        // stopped.
        log(
          `[backfill] ${page.products.length} name(s) unclassifiable this pass ` +
            '(no rules hit, decision model unavailable/failed) — stopping; re-run when the classifier is healthy'
        )
        return false
      }
      return page.products.length >= pageSize || page.hasMore
    })

  return Effect.gen(function* () {
    const { base, secret } = yield* endpoint
    const decision = options.decisionClient ?? createDecisionClient({ sleep: options.sleep, log })
    const cache = yield* cacheLoad
    const summary: BackfillSummary = {
      classified: 0,
      cacheHits: 0,
      fallbackRules: 0,
      lowConfidence: 0,
      disagreements: 0,
      batchesPosted: 0,
      unknownProducts: 0,
      unclassified: 0,
    }
    for (let pass = 0; pass < maxPasses; pass++) {
      const more = yield* onePass({ base, secret }, decision, cache, summary)
      if (!more) break
    }
    const saved = yield* saveCategoryCache(cache, cacheFile).pipe(
      Effect.map(() => ({ ok: true as const })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
    )
    if (!saved.ok) log(`[backfill] cache save failed: ${String(saved.error)}`)
    log(
      `[backfill] done: ${summary.classified} classified, ${summary.cacheHits} cache hits, ` +
        `${summary.fallbackRules} rules fallback, ${summary.unclassified} left unclassified, ` +
        `${summary.lowConfidence} low-confidence, ${summary.disagreements} disagreement(s)`
    )
    return summary
  })
}
