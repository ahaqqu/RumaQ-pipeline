// Catalog-matcher behavior tests — the orchestrator is NEW vs haqita
// (canonical catalog instead of lotte×superindo pairwise), so these pin the
// redesign's contract: same-run cross-store matching, held-pair verification,
// degradation postures, and catalog bookkeeping.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import { allGates, type MatchGateConfig } from '../../src/match/gates.js'
import { cosineSimilarity, EmbeddingError } from '../../src/match/embedding.js'
import { emptyCache } from '../../src/match/embedding-cache.js'
import {
  emptyCatalog,
  entryEvidenceFor,
  runMatch,
  type CatalogEntry,
  type MatchDeps,
  type MatchInputItem,
} from '../../src/match/matcher.js'
import type { ValidatedProduct } from '../../src/ocr/parse.js'
import { QuotaExhausted } from '../../src/util/retry.js'
import { exitError, fakeChatClient, fakeEmbeddingClient } from '../helpers.js'

function product(over: Partial<ValidatedProduct> = {}): ValidatedProduct {
  return {
    name: 'Indomie Goreng',
    brand: 'Indomie',
    unit: '85 g',
    price: 3500,
    memberPrice: null,
    originalPrice: null,
    promo: null,
    period: null,
    ocrRawPrice: '3500',
    imageSource: 'page-001.jpg',
    ...over,
  }
}

const CFG: MatchGateConfig = {
  tokenJaccardMin: 0.3,
  // The shipped pair (config.ts): a scenario that depends on where the cutoff
  // sits must not be reading a fixture-only value.
  embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
  embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
  unitTolerancePct: 15,
  priceRatioMax: 3.0,
  gates: allGates(),
}

const now = '2026-10-25T23:00:00Z'

/** Deterministic 2-D embedding client: name → vector by lookup table. */
function embedClient(vectors: Record<string, number[]>) {
  return fakeEmbeddingClient((request) => request.input.map((text) => vectors[text] ?? [1, 0]))
}

/** A verifier double answering from a script; `calls` rides the fake's calls. */
function verifyClient(replies: string[]) {
  const client = fakeChatClient((_request, call) => replies[Math.min(call - 1, replies.length - 1)])
  return {
    chat: client.chat,
    get calls() {
      return client.calls.length
    },
  }
}

function deps(over: Partial<MatchDeps> = {}): MatchDeps {
  return {
    cfg: CFG,
    embeddingModel: 'test-embedding',
    verifierModel: 'test-verifier',
    verifierRetries: 2,
    storeNames: { superindo: 'Superindo', 'lotte-mart': 'Lotte' },
    // Embeddings are a hard dependency of matching now, so every scenario
    // needs a client. The default yields parallel vectors: identical names
    // still resolve at gate 3 first, and scenarios that assert embedding/AI
    // behaviour override it with their own vector table.
    embedClient: embedClient({}),
    log: () => {},
    ...over,
  }
}

function run(items: MatchInputItem[], d: MatchDeps, catalog = emptyCatalog()) {
  return Effect.runPromise(runMatch(items, catalog, emptyCache('test-embedding'), d, now))
}

describe('runMatch — catalog founding and same-run cross-store matching', () => {
  it('first sightings found entries; an identical later item matches exact', async () => {
    const first: MatchInputItem = { storeSlug: 'superindo', product: product() }
    const second: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
    const { outcomes, catalog, stats } = await run([first, second], deps())

    expect(outcomes[0]).toMatchObject({ matchMethod: 'solo', isNew: true })
    expect(outcomes[1]).toMatchObject({ matchMethod: 'exact', isNew: false })
    expect(outcomes[1]!.productKey).toBe(outcomes[0]!.productKey)
    expect(stats.exact).toBe(1)
    expect(stats.solo).toBe(1)
    const entry = catalog.entries[outcomes[0]!.productKey]!
    expect(entry.storesFound).toEqual(['superindo', 'lotte-mart'])
    expect(entry.appearanceCount).toBe(2)
  })

  it('different brands never match (gate 1) and found separate entries', async () => {
    const a: MatchInputItem = { storeSlug: 'superindo', product: product() }
    const b: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng', brand: 'Supermi' }),
    }
    const { outcomes } = await run([a, b], deps())
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(outcomes[1]!.matchMethod).toBe('solo')
    expect(outcomes[1]!.productKey).not.toBe(outcomes[0]!.productKey)
  })
})

describe('runMatch — embedding tier', () => {
  it('auto-matches above the threshold via embeddings', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Spesial': [1, 0],
    }
    // Seed the catalog with one sighting, then match a name that only the
    // embedding tier can bridge (tokens differ → gate 2 needs a shared token).
    const seeded = emptyCatalog()
    const seed: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ name: 'Indomie Goreng Spesial' }),
    }
    await run([seed], deps({ embedClient: embedClient(vectors) }), seeded)

    const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
    const { outcomes, stats } = await run(
      [fresh],
      deps({ embedClient: embedClient(vectors) }),
      seeded
    )
    expect(outcomes[0]!.matchMethod).toBe('embedding')
    expect(outcomes[0]!.matchConfidence).toBeCloseTo(1.0, 4)
    expect(stats.embedding).toBe(1)
  })

  // The production cutoff is a measured constant (config.ts reads it off the
  // committed calibration), and CFG now carries the shipped pair — these cases
  // land on either side of the value the pipeline actually runs.
  describe('the measured cutoff', () => {
    /** A 2-D vector whose cosine against [1, 0] is exactly `cosine`. */
    function at(cosine: number): number[] {
      return [cosine, Math.sqrt(1 - cosine * cosine)]
    }

    async function seededWith(vectors: Record<string, number[]>) {
      const seeded = emptyCatalog()
      const seed: MatchInputItem = {
        storeSlug: 'superindo',
        product: product({ name: 'Indomie Goreng Spesial' }),
      }
      await run([seed], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      return seeded
    }

    it('auto-matches a pair above the cutoff', async () => {
      const vectors = { 'Indomie Goreng Spesial': [1, 0], 'Indomie Goreng': at(0.95) }
      const seeded = await seededWith(vectors)
      const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
      const { outcomes } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      expect(outcomes[0]!.matchMethod).toBe('embedding')
      expect(outcomes[0]!.matchConfidence).toBeCloseTo(0.95, 3)
    })

    it('holds a pair in the ambiguous band for the verifier', async () => {
      const mid = (EMBEDDING_AUTO_MATCH + EMBEDDING_AMBIGUOUS_LOW) / 2
      const vectors = { 'Indomie Goreng Spesial': [1, 0], 'Indomie Goreng': at(mid) }
      const seeded = await seededWith(vectors)
      const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
      const { outcomes } = await run(
        [fresh],
        deps({
          cfg: CFG,
          embedClient: embedClient(vectors),
          verifyClient: verifyClient(['YES']),
        }),
        seeded
      )
      // Below the cutoff the embedding stage does not match on its own: the
      // pair is verified, and the YES keeps it as an AI-resolved match.
      expect(outcomes[0]!.matchMethod).toBe('ai')
      expect(outcomes[0]!.productKey).toBe(Object.keys(seeded.entries)[0])
    })

    it('founds a new entry below the ambiguous floor — the existing path', async () => {
      const vectors = { 'Indomie Goreng Spesial': [1, 0], 'Indomie Goreng': at(0.4) }
      const seeded = await seededWith(vectors)
      const seededKey = Object.keys(seeded.entries)[0]!
      const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
      const { outcomes } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      expect(outcomes[0]!.productKey).not.toBe(seededKey)
    })

    // The real near-tie the calibration cites (benchmarks/report.md, samples
    // v1): a `Cap Lang Minyak Kayu Putih 210 ml` item scores 0.958 against
    // `Cap Lang Minyak Kayu Putih Plus 30 ml` and 0.953 against its own label.
    // Gate 4's unit-VALUE check is what keeps that pair from attaching, so the
    // outcome is a new entry — not a wrong match — and the 0.958 score never
    // reaches the catalog. Without this the cutoff would have to carry a job
    // the measured spreads say it cannot.
    it('refuses an above-cutoff candidate whose unit value disagrees', async () => {
      const vectors = {
        'Cap Lang Minyak Kayu Putih 30 ml': [1, 0],
        'Cap Lang Minyak Kayu Putih 210 ml': at(0.958),
      }
      const seeded = emptyCatalog()
      const seed: MatchInputItem = {
        storeSlug: 'superindo',
        product: product({
          name: 'Cap Lang Minyak Kayu Putih 30 ml',
          brand: 'Cap Lang',
          unit: '30 ml',
        }),
      }
      await run([seed], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      const seededKey = Object.keys(seeded.entries)[0]!

      const fresh: MatchInputItem = {
        storeSlug: 'lotte-mart',
        product: product({
          name: 'Cap Lang Minyak Kayu Putih 210 ml',
          brand: 'Cap Lang',
          unit: '210 ml',
        }),
      }
      const { outcomes } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      // No attach: 210 ml is not the 30 ml product, whatever the cosine says.
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      expect(outcomes[0]!.productKey).not.toBe(seededKey)
    })

    // The frozen p330 record: a sizeless 62,700 item attached to the 1 kg
    // entry (206,100) because the item's null unit was a wildcard. The mapping
    // fix alone splits it — "280gram" vs "1kg" is a real size difference — so
    // the 1 kg entry is not touched and the item founds its sized key.
    it('splits the frozen p330 pair (280 gram item vs the 1 kg entry)', async () => {
      const vectors = { 'Fitmee Beras Porang': [1, 0] }
      const seeded = emptyCatalog()
      const oneKg: MatchInputItem = {
        storeSlug: 'astro',
        product: product({
          name: 'Fitmee Beras Porang',
          brand: null,
          unit: '1kg',
          price: 206100,
        }),
      }
      await run([oneKg], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      const oneKgKey = Object.keys(seeded.entries)[0]!
      // The v2 founding key normalizes the size (`1kg` → `1-kg`).
      expect(oneKgKey).toContain('fitmee-beras-porang----1-kg')

      const fresh: MatchInputItem = {
        storeSlug: 'astro',
        product: product({
          name: 'Fitmee Beras Porang',
          brand: null,
          unit: '280gram',
          price: 62700,
        }),
      }
      const { outcomes, catalog } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      expect(outcomes[0]!.productKey).toContain('fitmee-beras-porang----280-g')
      // The bad attach's damage is not repeated: the 1 kg entry keeps its
      // price and sighting count. Its lastPrice was already corrupted to 62,700
      // by the historical attach (state repair is #116, not this PR).
      expect(catalog.entries[oneKgKey]!.lastPrice).toBe(206100)
      expect(catalog.entries[oneKgKey]!.appearanceCount).toBe(1)
    })

    // Defence-in-depth, not the p330 fix: the guard stops a sized item from
    // attaching to a genuinely sizeless entry when no size contradiction exists
    // on the other side. The item founds the sized key; the stale entry stays
    // inert for sized items (cleanup is #116).
    it('refuses to absorb a sized item into a sizeless stale entry', async () => {
      const vectors = { 'Fitmee Beras Porang': [1, 0] }
      const seeded = emptyCatalog()
      const stale: MatchInputItem = {
        storeSlug: 'astro',
        product: product({
          name: 'Fitmee Beras Porang',
          brand: null,
          unit: null,
          price: 62700,
        }),
      }
      await run([stale], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      const staleKey = Object.keys(seeded.entries)[0]!
      expect(staleKey).toContain('fitmee-beras-porang----')

      const fresh: MatchInputItem = {
        storeSlug: 'astro',
        product: product({
          name: 'Fitmee Beras Porang',
          brand: null,
          unit: '280gram',
          price: 62700,
        }),
      }
      const { outcomes, catalog } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      // The v2 founding key normalizes the size (`280gram` → `280-g`).
      expect(outcomes[0]!.productKey).toContain('280-g')
      expect(outcomes[0]!.productKey).not.toBe(staleKey)
      // The stale entry is untouched and still present, but inert.
      expect(catalog.entries[staleKey]!.unit).toBeNull()
      expect(catalog.entries[staleKey]!.appearanceCount).toBe(1)
    })

    // Issue #135 RC2 scope (ahaqqu/RumaQ#691 Phase B, pairs b0c67fc5/3fb68798):
    // production accepted a 320 ml kaleng against a 500 ml bottle via the
    // score path. The ambiguous band hands the pair to the AI verifier and a
    // YES attaches it — so the size gate must refuse the pair BEFORE the
    // verifier, making a wrong-variant attach impossible whatever the verdict.
    it('splits a 320 ml kaleng vs 500 ml botol pair even when the verifier says YES', async () => {
      const mid = (EMBEDDING_AUTO_MATCH + EMBEDDING_AMBIGUOUS_LOW) / 2
      const vectors = {
        'GIV Shampoo Kaleng 320 ml': [1, 0],
        'GIV Shampoo Botol 500 ml': at(mid),
      }
      const seeded = emptyCatalog()
      const seed: MatchInputItem = {
        storeSlug: 'superindo',
        product: product({
          name: 'GIV Shampoo Kaleng 320 ml',
          brand: 'GIV',
          unit: '320 ml',
          price: 20000,
        }),
      }
      await run([seed], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      const seedKey = Object.keys(seeded.entries)[0]!

      const fresh: MatchInputItem = {
        storeSlug: 'lotte-mart',
        product: product({
          name: 'GIV Shampoo Botol 500 ml',
          brand: 'GIV',
          unit: '500 ml',
          price: 28000,
        }),
      }
      const { outcomes, catalog, stats } = await run(
        [fresh],
        deps({
          cfg: CFG,
          embedClient: embedClient(vectors),
          verifyClient: verifyClient(['YES']),
        }),
        seeded
      )
      // The verifier never decides this pair: the sizes already contradict.
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      expect(outcomes[0]!.productKey).not.toBe(seedKey)
      expect(catalog.entries[seedKey]!.appearanceCount).toBe(1)
      expect(catalog.entries[seedKey]!.lastPrice).toBe(20000)
      expect(stats.ai).toBe(0)
    })

    // Issue #135 (audit S1): the multipack flattening let a 6 x 200 ml item
    // match a 1200 ml entry at Jaccard 1 (gate 3) — publishing a 6-pack price
    // under the 1200 ml product's key. One size identity: the gates now carry
    // the same (perPack, packCount) tuple as the payload and the index tier.
    it('splits a 6 x 200 ml item from a 1200 ml entry with identical name tokens', async () => {
      const vectors = {
        'Sania Minyak Goreng 1200 ml': [1, 0],
        'Sania Minyak Goreng 6 x 200 ml': [1, 0],
      }
      const seeded = emptyCatalog()
      const seed: MatchInputItem = {
        storeSlug: 'superindo',
        product: product({
          name: 'Sania Minyak Goreng 1200 ml',
          brand: 'Sania',
          unit: '1200 ml',
          price: 30000,
        }),
      }
      await run([seed], deps({ cfg: CFG, embedClient: embedClient(vectors) }), seeded)
      const seedKey = Object.keys(seeded.entries)[0]!

      const fresh: MatchInputItem = {
        storeSlug: 'lotte-mart',
        product: product({
          name: 'Sania Minyak Goreng 6 x 200 ml',
          brand: 'Sania',
          unit: '6 x 200 ml',
          price: 36000,
        }),
      }
      const { outcomes, catalog } = await run(
        [fresh],
        deps({ cfg: CFG, embedClient: embedClient(vectors) }),
        seeded
      )
      // Pre-fix this attached at gate 3 ('exact', confidence 1.0): the flattened
      // evidence read both sides as {1200 ml, packCount 1}. Now the item founds
      // its own sized key.
      expect(outcomes[0]!.matchMethod).toBe('solo')
      expect(outcomes[0]!.isNew).toBe(true)
      expect(outcomes[0]!.productKey).not.toBe(seedKey)
      expect(catalog.entries[seedKey]!.appearanceCount).toBe(1)
      expect(catalog.entries[seedKey]!.lastPrice).toBe(30000)
    })
  })

  it('fails the run when embeddings are unavailable — no exact-only fallback', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Spesial': [1, 0],
    }
    const embedFails = fakeEmbeddingClient(() => {
      throw new Error('no network')
    })
    // Seed a catalog with a working embedding client first, then fail on the
    // next sweep: the seeded catalog must stay byte-identical (the caller
    // persists nothing until the sweep succeeds, and no outcome is produced).
    const seeded = emptyCatalog()
    const seed: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ name: 'Indomie Goreng Spesial' }),
    }
    await run([seed], deps({ embedClient: embedClient(vectors) }), seeded)
    const before = JSON.stringify(seeded)

    const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
    const exit = await Effect.runPromiseExit(
      runMatch(
        [fresh],
        seeded,
        emptyCache('test-embedding'),
        deps({ embedClient: embedFails }),
        now
      )
    )
    const error = exitError(exit)
    expect(error).toBeInstanceOf(EmbeddingError)
    expect((error as Error).message).toMatch(/Embedding batch failed/)
    // No partial catalog mutation and no provisional/exact match published.
    expect(JSON.stringify(seeded)).toBe(before)
  })

  it('fails the run on exhausted embedding quota with QuotaExhausted', async () => {
    const embedQuota = fakeEmbeddingClient(() => {
      throw new Error(
        '429 RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.'
      )
    })
    const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
    const exit = await Effect.runPromiseExit(
      runMatch(
        [fresh],
        emptyCatalog(),
        emptyCache('test-embedding'),
        deps({ embedClient: embedQuota }),
        now
      )
    )
    const error = exitError(exit)
    expect(error).toBeInstanceOf(QuotaExhausted)
    expect((error as Error).message).toMatch(/Quota exhausted/)
  })

  it('treats a persistent 429 as quota exhaustion after the bounded retry', async () => {
    let calls = 0
    const embedThrottled = fakeEmbeddingClient(() => {
      calls++
      throw new Error('429 RESOURCE_EXHAUSTED: retry in 30s')
    })
    const fresh: MatchInputItem = { storeSlug: 'lotte-mart', product: product() }
    const exit = await Effect.runPromiseExit(
      runMatch(
        [fresh],
        emptyCatalog(),
        emptyCache('test-embedding'),
        deps({ embedClient: embedThrottled, sleep: async () => {} }),
        now
      )
    )
    expect(exitError(exit)).toBeInstanceOf(QuotaExhausted)
    // First attempt + the default two retries, then the run aborts.
    expect(calls).toBe(3)
  })
})

describe('runMatch — AI verifier (gate 6)', () => {
  const vectors = {
    'Indomie Goreng': [1, 0],
    'Indomie Goreng Kuah': [1, 1], // cos = 0.707 → ambiguous band
    'Indomie Goreng Sedap': [1, 1],
  }

  function seedCatalog() {
    const seeded = emptyCatalog()
    const seed: MatchInputItem = { storeSlug: 'superindo', product: product() }
    return run([seed], deps({ embedClient: embedClient(vectors) }), seeded).then(() => seeded)
  }

  it('YES keeps the ambiguous match as ai', async () => {
    const seeded = await seedCatalog()
    const verifier = verifyClient(['YES'])
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const { outcomes, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifier }),
      seeded
    )
    expect(outcomes[0]!.matchMethod).toBe('ai')
    expect(stats.ai).toBe(1)
    expect(verifier.calls).toBe(1)
  })

  it('NO rejects the pair — the sighting founds its own entry', async () => {
    const seeded = await seedCatalog()
    const verifier = verifyClient(['NO'])
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const { outcomes, stats, catalog } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifier }),
      seeded
    )
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(outcomes[0]!.isNew).toBe(true)
    expect(stats.ai).toBe(0)
    expect(Object.keys(catalog.entries)).toHaveLength(2)
  })

  it('two identical NO-verdict sightings share one entry — the second attaches, never resets history', async () => {
    const seeded = await seedCatalog()
    const verifier = verifyClient(['NO', 'NO'])
    const a: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const b: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const { outcomes, catalog } = await run(
      [a, b],
      deps({ embedClient: embedClient(vectors), verifyClient: verifier }),
      seeded
    )
    expect(verifier.calls).toBe(2)
    // Both sightings solo-resolve onto the SAME canonical entry (same
    // name/brand/unit → same product key). The second must attach to the
    // entry the first founded — overwriting it would reset appearanceCount
    // back to 1 and drop the first sighting's store.
    expect(outcomes[0]).toMatchObject({ matchMethod: 'solo', isNew: true })
    expect(outcomes[1]).toMatchObject({ matchMethod: 'solo', isNew: false })
    expect(outcomes[1]!.productKey).toBe(outcomes[0]!.productKey)
    const founded = catalog.entries[outcomes[0]!.productKey]!
    expect(founded.appearanceCount).toBe(2)
    expect(founded.storesFound).toEqual(['superindo', 'lotte-mart'])
    // The seeded entry plus the one founded entry — nothing duplicated.
    expect(Object.keys(catalog.entries)).toHaveLength(2)
  })

  it('an unparseable verdict keeps the match and flags review (haqita behavior)', async () => {
    const seeded = await seedCatalog()
    const verifier = verifyClient(['MAYBE'])
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const { outcomes, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifier }),
      seeded
    )
    expect(outcomes[0]!.matchMethod).toBe('ai')
    expect(stats.reviewItems).toBe(1)
  })

  it('quota exhaustion stops the sweep and keeps pairs matched', async () => {
    const seeded = await seedCatalog()
    const verifier = fakeChatClient(() => {
      throw new Error(
        '429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateRequests per day'
      )
    })
    const items: MatchInputItem[] = [
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Kuah' }) },
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Sedap' }) },
    ]
    const { outcomes, stats } = await run(
      items,
      deps({ embedClient: embedClient(vectors), verifyClient: verifier }),
      seeded
    )
    expect(stats.verifierQuotaExhausted).toBe(true)
    for (const outcome of outcomes) expect(outcome.matchMethod).toBe('ai')
  })

  it('surfaces the #418 breaker and its metrics in the match stats', async () => {
    const seeded = await seedCatalog()
    // A saturated model: every verifier attempt 503s. With the breaker at 2
    // consecutive failed pairs, pairs 3+ are skipped without calls.
    const fails = fakeChatClient(() => {
      throw new Error('503 UNAVAILABLE')
    })
    const verifier = {
      chat: fails.chat,
      get calls() {
        return fails.calls.length
      },
    }
    const items: MatchInputItem[] = [
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Kuah' }) },
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Sedap' }) },
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Kuah 2' }) },
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Sedap 2' }) },
    ]
    const { stats } = await run(
      items,
      deps({
        // All four names ride the ambiguous band (cos ≈ 0.707 vs the seeded
        // entry) so every one of them is held for the verifier.
        embedClient: embedClient({
          ...vectors,
          'Indomie Goreng Kuah 2': [1, 1],
          'Indomie Goreng Sedap 2': [1, 1],
        }),
        verifyClient: verifier,
        verifierBreakerThreshold: 2,
        verifierMaxCalls: 400,
        verifierMaxMs: 30 * 60 * 1000,
      }),
      seeded
    )
    // Pairs 1-2 burn their ladders (3 saturated attempts each); the breaker
    // trips and pairs 3-4 never call. Everything lands in review as
    // verifier_unresolved — the match stands, nothing is guessed.
    expect(stats.verifierPairs).toBe(4)
    expect(stats.verifierCalls).toBe(6)
    expect(stats.verifierSaturationErrors).toBe(6)
    expect(stats.verifierBreakerTripped).toBe(true)
    expect(stats.verifierBudgetExhausted).toBe(false)
    expect(stats.reviewItems).toBe(4)
  })
})

describe('runMatch — price plausibility (gate 5)', () => {
  it('flags an implausible ratio for review but keeps the match', async () => {
    const seeded = emptyCatalog()
    const seed: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ price: 3500, promo: null }),
    }
    await run([seed], deps(), seeded)

    const expensive: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
    }
    const { outcomes, stats, reviewItems } = await run([expensive], deps(), seeded)
    expect(outcomes[0]!.matchMethod).toBe('exact')
    expect(stats.reviewItems).toBe(1)
    // Issue #294: the flag now carries the pair data (A = incoming item,
    // B = the catalog entry's pre-attach last sighting).
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      itemProductKey: 'indomie-goreng--indomie--85-g',
      itemName: 'Indomie Goreng',
      itemBrand: 'Indomie',
      itemUnit: '85 g',
      itemPrice: 35000,
      itemEffectiveUnitPrice: 35000,
      itemStore: 'lotte-mart',
      entryProductKey: 'indomie-goreng--indomie--85-g',
      entryName: 'Indomie Goreng',
      entryPrice: 3500,
      entryStore: 'superindo',
      matchMethod: 'exact',
      confidence: 1.0,
      reason: 'price_ratio',
    })
  })

  it('freezes the B-side evidence at flag time — a later attach in the same sweep does not leak in', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Kuah': [1, 1], // cos = 0.707 → ambiguous band
    }
    const seeded = emptyCatalog()
    const seed: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ price: 3500, promo: null }),
    }
    await run([seed], deps(), seeded)

    // The flagged item holds for the verifier (snapshot taken at hold time),
    // THEN an exact sighting attaches and rewrites the entry's lastPrice —
    // by resolution time the entry says 2000, but the record must still show
    // the 3500 the gate actually judged.
    const flagged: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const cheaper: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 2000 }),
    }
    const { reviewItems } = await run(
      [flagged, cheaper],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['YES']) }),
      seeded
    )
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({ entryPrice: 3500, itemPrice: 35000 })
  })

  it('emits an embedding-method flag with its score', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Spesial': [1, 0],
    }
    const seeded = emptyCatalog()
    const seed: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ name: 'Indomie Goreng Spesial', price: 3500 }),
    }
    await run([seed], deps({ embedClient: embedClient(vectors) }), seeded)

    const fresh: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
    }
    const { reviewItems, stats } = await run(
      [fresh],
      deps({ embedClient: embedClient(vectors) }),
      seeded
    )
    expect(stats.reviewItems).toBe(1)
    expect(reviewItems[0]).toMatchObject({
      matchMethod: 'embedding',
      reason: 'price_ratio',
      entryProductKey: 'indomie-goreng-spesial--indomie--85-g',
    })
  })
})

describe('runMatch — review emission (issue #294)', () => {
  const vectors = {
    'Indomie Goreng': [1, 0],
    'Indomie Goreng Kuah': [1, 1], // cos = 0.707 → ambiguous band
  }

  function seedCatalog() {
    const seeded = emptyCatalog()
    const seed: MatchInputItem = { storeSlug: 'superindo', product: product() }
    return run([seed], deps({ embedClient: embedClient(vectors) }), seeded).then(() => seeded)
  }

  it('a gate-5 AI flag resolved YES emits one price_ratio record', async () => {
    const seeded = await seedCatalog()
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const { reviewItems, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['YES']) }),
      seeded
    )
    expect(stats.reviewItems).toBe(1)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      matchMethod: 'ai',
      reason: 'price_ratio',
      itemPrice: 35000,
      entryName: 'Indomie Goreng',
      entryPrice: 3500,
    })
  })

  it('a gate-5 AI flag resolved NO emits nothing — the pair was split', async () => {
    const seeded = await seedCatalog()
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const { reviewItems, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['NO']) }),
      seeded
    )
    expect(stats.reviewItems).toBe(0)
    expect(reviewItems).toHaveLength(0)
  })

  it('a verifier-null verdict on a gate-5-flagged pair counts ONCE as verifier_unresolved', async () => {
    // Pins the double-count fix: the old code incremented reviewItems at the
    // gate-5 site AND at the null resolution — one pair, two counts.
    const seeded = await seedCatalog()
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const { reviewItems, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['MAYBE']) }),
      seeded
    )
    expect(stats.reviewItems).toBe(1)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({ matchMethod: 'ai', reason: 'verifier_unresolved' })
  })

  it('a verifier-null verdict without a gate-5 flag emits verifier_unresolved', async () => {
    const seeded = await seedCatalog()
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah' }),
    }
    const { reviewItems, stats } = await run(
      [item],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['MAYBE']) }),
      seeded
    )
    expect(stats.reviewItems).toBe(1)
    expect(reviewItems[0]).toMatchObject({ reason: 'verifier_unresolved' })
  })

  it('a gate-5 AI flag with gate 6 disabled emits price_ratio (the match stands unverified)', async () => {
    const seeded = await seedCatalog()
    const item: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const cfg: MatchGateConfig = { ...CFG, gates: allGates({ gate6AiVerifier: false }) }
    const { reviewItems, stats } = await run(
      [item],
      deps({ cfg, embedClient: embedClient(vectors) }),
      seeded
    )
    expect(stats.reviewItems).toBe(1)
    expect(reviewItems[0]).toMatchObject({ matchMethod: 'ai', reason: 'price_ratio' })
  })

  it('the derived count invariant holds across a mixed sweep', async () => {
    const seeded = await seedCatalog()
    const items: MatchInputItem[] = [
      // Gate-5 exact flag (matched, attaches → entry price becomes 35000).
      { storeSlug: 'lotte-mart', product: product({ price: 35000 }) },
      // Ambiguous pair, gate-5-flagged against the mutated entry price,
      // resolved null by the verifier (matched, unresolved).
      { storeSlug: 'lotte-mart', product: product({ name: 'Indomie Goreng Kuah', price: 3500 }) },
      // Ambiguous pair at a plausible price, rejected by the verifier
      // (split — never emitted).
      {
        storeSlug: 'lotte-mart',
        product: product({ name: 'Indomie Goreng Sedap', price: 3500 }),
      },
    ]
    const { reviewItems, stats } = await run(
      items,
      deps({
        embedClient: embedClient({
          ...vectors,
          'Indomie Goreng Sedap': [1, 1],
        }),
        verifyClient: verifyClient(['MAYBE', 'NO']),
      }),
      seeded
    )
    expect(reviewItems).toHaveLength(2)
    expect(stats.reviewItems).toBe(reviewItems.length)
    expect(reviewItems.map((record) => record.reason).sort()).toEqual([
      'price_ratio',
      'verifier_unresolved',
    ])
  })
})

describe('cosineSimilarity', () => {
  it('is 1 for parallel, 0 for orthogonal, in between otherwise', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1.0)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0.0)
    expect(cosineSimilarity([1, 0], [1, 1])).toBeCloseTo(Math.SQRT1_2)
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0)
  })
})

describe('runMatch — review record evidence (issue #380)', () => {
  function seedCatalog() {
    const seeded = emptyCatalog()
    const seed: MatchInputItem = { storeSlug: 'superindo', product: product() }
    return run([seed], deps(), seeded).then(() => seeded)
  }

  it('freezes the batch page image and retailer page into the LEFT side of the record', async () => {
    const seeded = await seedCatalog()
    // Same name/brand/unit as the seeded entry — an exact match whose price
    // ratio (10x) trips gate 5, so a price_ratio record rides out with the
    // item's batch evidence attached.
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
      itemBrochureUrl: '/api/brochures/lotte-mart/20261024/page-1.jpg',
      itemSourceUrl: 'https://www.lottemart.co.id/koran-promo/',
    }
    const { reviewItems } = await run([incoming], deps(), seeded)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      reason: 'price_ratio',
      matchMethod: 'exact',
      itemBrochureUrl: '/api/brochures/lotte-mart/20261024/page-1.jpg',
      itemSourceUrl: 'https://www.lottemart.co.id/koran-promo/',
    })
  })

  it('normalizes absent batch evidence to null — old callers and tests stay valid', async () => {
    const seeded = await seedCatalog()
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
    }
    const { reviewItems } = await run([incoming], deps(), seeded)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]!.itemBrochureUrl).toBeNull()
    expect(reviewItems[0]!.itemSourceUrl).toBeNull()
  })

  it('carries the evidence through verifier-resolved pairs too (held path)', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Kuah': [1, 1], // cos = 0.707 → ambiguous band
    }
    const seeded = emptyCatalog()
    await run(
      [{ storeSlug: 'superindo', product: product() }],
      deps({ embedClient: embedClient(vectors) }),
      seeded
    )
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
      itemBrochureUrl: '/api/brochures/lotte-mart/20261024/page-2.jpg',
      itemSourceUrl: 'https://www.lottemart.co.id/koran-promo/',
    }
    const { reviewItems } = await run(
      [incoming],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['MAYBE']) }),
      seeded
    )
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      reason: 'verifier_unresolved',
      itemBrochureUrl: '/api/brochures/lotte-mart/20261024/page-2.jpg',
      itemSourceUrl: 'https://www.lottemart.co.id/koran-promo/',
    })
  })
})

/**
 * Issue #142's RC3 rider (RumaQ #697): the pair record freezes the ENTRY
 * side's evidence at flag time — the sighting the frozen entryPrice/
 * entryStore came from (the catalog entry's last attach), so the review card
 * renders what the flag saw instead of the entry's live-advanced state
 * (RumaQ #691). URL fields clamp at the contract's 500; absence stays null.
 */
describe('runMatch — flag-time entry evidence (RC3)', () => {
  it('freezes the entry-side sighting evidence into the record (exact price_ratio pair)', async () => {
    const seeded = emptyCatalog()
    // The founding sighting's evidence is what the entry price is read from.
    await run(
      [
        {
          storeSlug: 'superindo',
          product: product(),
          itemBrochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
          itemSourceUrl: 'https://www.superindo.co.id/promosi/',
        },
      ],
      deps(),
      seeded
    )
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
    }
    const { reviewItems, catalog } = await run([incoming], deps(), seeded)
    expect(reviewItems).toHaveLength(1)
    const entry = Object.values(catalog.entries)[0]!
    // The record's RIGHT side is the observation the frozen entryPrice came
    // from — the entry's last sighting at match time, observed on the run's
    // date (`now`'s day), NOT the incoming item's evidence.
    expect(reviewItems[0]).toMatchObject({
      reason: 'price_ratio',
      entryPrice: 3500,
      entryStore: 'superindo',
      entryBrochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
      entrySourceUrl: 'https://www.superindo.co.id/promosi/',
      entryObservedAt: '2026-10-25',
    })
    // After the sweep the incoming sighting attached: the entry's evidence
    // moved WITH the price (35000, lotte-mart, its null evidence) — the
    // triple always describes ONE sighting, which is why the record had to
    // freeze the pre-attach snapshot above.
    expect(entry.lastPrice).toBe(35000)
    expect(entry.lastStoreSlug).toBe('lotte-mart')
    expect(entry.lastSightingBrochureUrl).toBeNull()
    expect(entry.lastSightingObservedAt).toBe('2026-10-25')
  })

  it('the evidence moves WITH the price on a later attach — never a stale sighting', async () => {
    const seeded = emptyCatalog()
    await run(
      [
        {
          storeSlug: 'superindo',
          product: product(),
          itemBrochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
          itemSourceUrl: 'https://www.superindo.co.id/promosi/',
        },
        {
          storeSlug: 'superindo',
          product: product({ price: 3200 }),
          itemBrochureUrl: '/api/brochures/superindo/20261025/page-9.jpg',
          itemSourceUrl: 'https://www.superindo.co.id/promosi-2/',
        },
      ],
      deps(),
      seeded
    )
    const entry = Object.values(seeded.entries)[0]!
    // The second attach rewrote lastPrice — the sighting evidence must have
    // moved with it, so (price, store, evidence, observedAt) stay ONE
    // coherent sighting.
    expect(entry.lastPrice).toBe(3200)
    expect(entry.lastSightingBrochureUrl).toBe('/api/brochures/superindo/20261025/page-9.jpg')
    expect(entry.lastSightingSourceUrl).toBe('https://www.superindo.co.id/promosi-2/')
    expect(entry.lastSightingObservedAt).toBe('2026-10-25')
  })

  it('freezes the snapshot at HOLD time: a mid-sweep attach cannot rewrite a held pair', async () => {
    const vectors = {
      'Indomie Goreng': [1, 0],
      'Indomie Goreng Kuah': [1, 1], // cos = 0.707 → ambiguous band
    }
    const seeded = emptyCatalog()
    await run(
      [
        {
          storeSlug: 'superindo',
          product: product(),
          itemBrochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
          itemSourceUrl: 'https://www.superindo.co.id/promosi/',
        },
      ],
      deps({ embedClient: embedClient(vectors) }),
      seeded
    )
    // First the held ambiguous sighting (snapshot freezes the entry's
    // evidence), then an exact same-entry sighting that attaches and moves
    // the entry's evidence BEFORE the verifier answers.
    const held: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ name: 'Indomie Goreng Kuah', price: 35000 }),
    }
    const attacher: MatchInputItem = {
      storeSlug: 'superindo',
      product: product({ price: 3600 }),
      itemBrochureUrl: '/api/brochures/superindo/20261025/page-2.jpg',
      itemSourceUrl: 'https://www.superindo.co.id/promosi-2/',
    }
    const { reviewItems } = await run(
      [held, attacher],
      deps({ embedClient: embedClient(vectors), verifyClient: verifyClient(['YES']) }),
      seeded
    )
    expect(reviewItems).toHaveLength(1)
    // The pair judged (and renders) what the flag saw at HOLD time — the
    // snapshot's page-1 sighting, never the mid-sweep page-2 attach.
    expect(reviewItems[0]).toMatchObject({
      reason: 'price_ratio',
      matchMethod: 'ai',
      entryBrochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
      entrySourceUrl: 'https://www.superindo.co.id/promosi/',
      entryObservedAt: '2026-10-25',
    })
  })

  it("clamps both sides' URL evidence at the contract cap of 500", async () => {
    // A >500 URL would 400 the WHOLE run report at publish (the #697 pair
    // schema caps all four URL fields); the emission clamp is the hard
    // requirement, pinned at exactly 500 UTF-16 units.
    const longBrochure = '/api/brochures/x/' + 'a'.repeat(600)
    const longSource = 'https://retailer.example/' + 'b'.repeat(600)
    const seeded = emptyCatalog()
    await run(
      [
        {
          storeSlug: 'superindo',
          product: product(),
          itemBrochureUrl: longBrochure,
          itemSourceUrl: longSource,
        },
      ],
      deps(),
      seeded
    )
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
      itemBrochureUrl: longBrochure,
      itemSourceUrl: longSource,
    }
    const { reviewItems } = await run([incoming], deps(), seeded)
    expect(reviewItems).toHaveLength(1)
    const record = reviewItems[0]!
    expect(record.itemBrochureUrl).toHaveLength(500)
    expect(record.itemSourceUrl).toHaveLength(500)
    expect(record.entryBrochureUrl).toHaveLength(500)
    expect(record.entrySourceUrl).toHaveLength(500)
    // The clamped value is a PREFIX of the original — truncate, never drop.
    expect(longBrochure.startsWith(record.itemBrochureUrl!)).toBe(true)
    expect(longBrochure.startsWith(record.entryBrochureUrl!)).toBe(true)
  })

  it('a pre-rider catalog entry (no sighting fields) emits nullish evidence', async () => {
    // Old persisted catalogs lack the fields; the record normalizes absence
    // to null per field so the additive-nullish contract stays valid and
    // RumaQ's live lookup remains the fallback.
    const seeded = emptyCatalog()
    seeded.entries['indomie-goreng-indomie--85g'] = {
      productKey: 'indomie-goreng-indomie--85g',
      name: 'Indomie Goreng',
      brand: 'Indomie',
      unit: '85 g',
      firstSeenAt: now,
      lastSeenAt: now,
      appearanceCount: 1,
      storesFound: ['superindo'],
      nameVariants: ['Indomie Goreng'],
      lastStoreSlug: 'superindo',
      lastPrice: 3500,
      lastEffectiveUnitPrice: 3500,
    }
    const incoming: MatchInputItem = {
      storeSlug: 'lotte-mart',
      product: product({ price: 35000 }),
    }
    const { reviewItems } = await run([incoming], deps(), seeded)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]!.entryBrochureUrl).toBeNull()
    expect(reviewItems[0]!.entrySourceUrl).toBeNull()
    expect(reviewItems[0]!.entryObservedAt).toBeNull()
  })
})

// F9 (OCR QA 2026-11-18): catalog.json's lastPrice is a cross-store blur —
// a yogya leaflet's 18.600 was overwritten by another store's later 18.900,
// so a review pair (and any catalog-vs-image QA) read the WRONG store's
// price. The per-store map never blurs; the review record reads the item's
// OWN store's sighting. The scalar lastPrice stays the latest sighting
// overall (gate 5's anchor and the verifier prompt keep their existing
// cross-store semantics — those tests above pin them unchanged).
describe('runMatch — store-scoped last price (F9)', () => {
  const yogyaSighting = (): MatchInputItem => ({
    storeSlug: 'yogya',
    product: product({
      name: 'Sarden Susu 155g',
      brand: 'Shelf',
      unit: '155 g',
      price: 18600,
    }),
    itemBrochureUrl: 'https://r2.example.com/yogya-page-01.jpg',
    itemSourceUrl: 'https://www.yogyagroup.com/promo?id=1',
  })

  it('keeps one price per store beside the others — no cross-store overwrite', async () => {
    const matched = await run(
      [
        yogyaSighting(),
        {
          storeSlug: 'superindo',
          product: product({
            name: 'Sarden Susu 155g',
            brand: 'Shelf',
            unit: '155 g',
            price: 18900,
          }),
          itemBrochureUrl: 'https://r2.example.com/superindo-page-01.jpg',
          itemSourceUrl: 'https://www.superindo.co.id/promo-koran',
        },
      ],
      deps()
    )
    const entry = matched.catalog.entries[Object.keys(matched.catalog.entries)[0]!]!
    // The latest-overall scalars keep their existing semantics (the later
    // sighting won), and that overwrite is exactly what F9 stops hiding.
    expect(entry.lastPrice).toBe(18900)
    expect(entry.lastStoreSlug).toBe('superindo')
    // The map carries BOTH stores' sightings, each with its own evidence.
    expect(entry.lastPriceByStore!['yogya']).toMatchObject({
      price: 18600,
      seenAt: now,
      observedAt: '2026-10-25',
      brochureUrl: 'https://r2.example.com/yogya-page-01.jpg',
    })
    expect(entry.lastPriceByStore!['superindo']).toMatchObject({
      price: 18900,
      brochureUrl: 'https://r2.example.com/superindo-page-01.jpg',
    })
  })

  it("a store re-sighting updates its own record and nobody else's", async () => {
    const matched = await run(
      [
        yogyaSighting(),
        {
          storeSlug: 'superindo',
          product: product({
            name: 'Sarden Susu 155g',
            brand: 'Shelf',
            unit: '155 g',
            price: 18900,
          }),
        },
        {
          storeSlug: 'yogya',
          product: product({
            name: 'Sarden Susu 155g',
            brand: 'Shelf',
            unit: '155 g',
            price: 18800,
          }),
        },
      ],
      deps()
    )
    const entry = matched.catalog.entries[Object.keys(matched.catalog.entries)[0]!]!
    expect(entry.lastPriceByStore!['yogya']!.price).toBe(18800)
    expect(entry.lastPriceByStore!['superindo']!.price).toBe(18900)
  })

  it('a review pair reads the SAME-STORE sighting — the yogya blur scenario end to end', async () => {
    // yogya sights 18.600, another store's later attach overwrites the
    // scalar, then a yogya item prices wildly off its own store's record:
    // the price_ratio pair must compare against YOGYA's 18.600, not the
    // other store's 18.900.
    const matched = await run(
      [
        yogyaSighting(),
        {
          storeSlug: 'superindo',
          product: product({
            name: 'Sarden Susu 155g',
            brand: 'Shelf',
            unit: '155 g',
            price: 18900,
          }),
        },
        {
          storeSlug: 'yogya',
          product: product({
            name: 'Sarden Susu 155g',
            brand: 'Shelf',
            unit: '155 g',
            price: 60000, // > 3× the same-store effective price → gate 5 flags
          }),
        },
      ],
      deps()
    )
    const flagged = matched.reviewItems.filter((record) => record.reason === 'price_ratio')
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).toMatchObject({
      itemStore: 'yogya',
      itemPrice: 60000,
      entryPrice: 18600, // the F9 fix: the same-store price, not 18.900
      entryStore: 'yogya',
      entryBrochureUrl: 'https://r2.example.com/yogya-page-01.jpg',
      entryObservedAt: '2026-10-25',
    })
  })

  it('entryEvidenceFor falls back to the latest-overall sighting for a pre-F9 entry', () => {
    const entry: CatalogEntry = {
      productKey: 'sarden-susu--155g',
      name: 'Sarden Susu 155g',
      brand: 'Shelf',
      unit: '155 g',
      firstSeenAt: now,
      lastSeenAt: now,
      appearanceCount: 2,
      storesFound: ['yogya', 'superindo'],
      nameVariants: ['Sarden Susu 155g'],
      lastStoreSlug: 'superindo',
      lastPrice: 18900,
      lastEffectiveUnitPrice: 18900,
      lastSightingBrochureUrl: 'https://r2.example.com/superindo-page-01.jpg',
      lastSightingSourceUrl: 'https://www.superindo.co.id/promo-koran',
      lastSightingObservedAt: '2026-10-25',
      // no lastPriceByStore — a catalog.json written before F9
    }
    const evidence = entryEvidenceFor(entry, 'yogya')
    expect(evidence.lastPrice).toBe(18900)
    expect(evidence.lastStoreSlug).toBe('superindo')
    expect(evidence.lastSightingBrochureUrl).toBe('https://r2.example.com/superindo-page-01.jpg')
    // And a store the map DOES cover reads its own sighting.
    const withMap: CatalogEntry = {
      ...entry,
      lastPriceByStore: {
        yogya: {
          price: 18600,
          effectiveUnitPrice: 18600,
          seenAt: now,
          brochureUrl: 'https://r2.example.com/yogya-page-01.jpg',
          sourceUrl: 'https://www.yogyagroup.com/promo?id=1',
          observedAt: '2026-10-24',
        },
      },
    }
    expect(entryEvidenceFor(withMap, 'yogya')).toMatchObject({
      lastPrice: 18600,
      lastStoreSlug: 'yogya',
      lastSightingObservedAt: '2026-10-24',
    })
  })
})
