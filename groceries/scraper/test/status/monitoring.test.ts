// Status monitoring block tests (issue #373 review items 1 and 4): the
// per-store histogram/quality counters, the audit health totals, the
// published-per-success scalar, the failure code and the recorded AI config.
// Everything here is pure — no pipeline, no network.

import { describe, expect, it } from 'vite-plus/test'

import {
  emptyRejectHistogram,
  reasonBucket,
  validateProduct,
  type ValidatedProduct,
} from '../../src/ocr/parse.js'
import {
  DETERMINISTIC_SEED,
  DETERMINISTIC_TEMPERATURE,
  deterministicConfig,
} from '../../src/ocr/generation.js'
import { OCR_PROMPT_HASH, OCR_PROMPT_ID } from '../../src/ocr/vision.js'
import {
  addAiUsage,
  aiUsageCalls,
  buildAiConfig,
  buildMonitoring,
  classifyRunState,
  emptyAiUsage,
  formatAiUsage,
  storeQuality,
  type MonitoringStoreInput,
} from '../../src/status/monitoring.js'

function product(over: Record<string, unknown> = {}): ValidatedProduct {
  const [validated] = validateProduct(
    {
      name: 'Teh Kotak 250ml',
      brand: 'Ultrajaya',
      unit: '250 ml',
      price: 5000,
      promo: ['MAX 1'],
      ...over,
    },
    'page.jpg'
  )
  return validated!
}

function store(over: Partial<MonitoringStoreInput> = {}): MonitoringStoreInput {
  return {
    pagesFound: 2,
    newImages: 2,
    itemsExtracted: 1,
    itemsRejected: 0,
    ...over,
  }
}

const CREDENTIALS = { ok: true, checkedAt: '2026-11-09T00:00:00.000Z' }

const AI = buildAiConfig({
  credentials: CREDENTIALS,
  ocrModel: 'google/gemini-3.8-flash',
  verifierModel: 'google/gemini-3.8-flash',
  ocrRetries: 2,
  verifierRetries: 3,
})

describe('reasonBucket (issue #373 review items 3 + 4)', () => {
  it('buckets every known reason and folds the embedded value', () => {
    expect(reasonBucket('name_too_short')).toBe('name_too_short')
    expect(reasonBucket('price_missing')).toBe('price_missing')
    expect(reasonBucket('banner_like')).toBe('banner_like')
    expect(reasonBucket('price_text_mismatch')).toBe('price_text_mismatch')
    expect(reasonBucket('price_text_mismatch: Rp 16.000')).toBe('price_text_mismatch')
    expect(reasonBucket('price_invalid: 0')).toBe('price_invalid')
    expect(reasonBucket('price_invalid: Rp abc')).toBe('price_invalid')
  })

  it('falls back to other rather than dropping an unknown reason', () => {
    expect(reasonBucket('something_new')).toBe('other')
    expect(reasonBucket('')).toBe('other')
  })

  it('starts a full histogram at zero, banner_like and price_text_mismatch included', () => {
    expect(emptyRejectHistogram()).toEqual({
      name_too_short: 0,
      price_missing: 0,
      price_invalid: 0,
      banner_like: 0,
      price_text_mismatch: 0,
      bblm_tier_pricing: 0,
      member_pair_missing: 0,
      price_date_mismatch: 0,
      tile_unextracted: 0,
      other: 0,
    })
  })
})

describe('storeQuality — unit-qty seam audit (C-3, 2026-11-18 OCR QA)', () => {
  it('counts rebased bonus packs and keeps the split answerable in the sample', () => {
    const quality = storeQuality([
      product({
        name: 'GLADE Air Freshener One For All 70+5g bag semua varian',
        unit: '70+5g bag',
        brand: 'GLADE',
      }),
      product({
        name: 'STELLA Air Freshener Raja Ampat Lagoon 350+50ml klg',
        unit: '350+50ml klg',
      }),
    ])
    expect(quality.unitTotals.adjusted).toBe(2)
    expect(quality.unitTotals.guardNulls).toBe(0)
    expect(quality.unitTotals.sample[0]).toMatchObject({
      name: 'GLADE Air Freshener One For All 70+5g bag semua varian',
      rule: 'plus-split',
      from: '70+5g',
      canonicalQty: 5,
      totalQty: 75,
    })
    expect(quality.unitTotals.sample[1]).toMatchObject({ totalQty: 400 })
  })

  it('counts the bulk-basis guard nulls separately, with the triggering label', () => {
    const quality = storeQuality([
      product({
        name: 'INDOMIE MI INSTANT SOTO MIE, AYAM BAWANG PCK 69GR',
        unit: '69 GR',
        promo: ['SUPER PROMO!', 'HARGA SPESIAL', 'BELI 5 Rp 14.500', 'maks. 4 krt'],
      }),
    ])
    expect(quality.unitTotals.adjusted).toBe(0)
    expect(quality.unitTotals.guardNulls).toBe(1)
    expect(quality.unitTotals.sample[0]).toMatchObject({
      rule: 'bulk-basis-null',
      from: 'maks. 4 krt',
      canonicalQty: 69,
      totalQty: null,
    })
  })

  it('stays zeroed (but present) when no item touched the seam', () => {
    const quality = storeQuality([product()])
    expect(quality.unitTotals).toEqual({ adjusted: 0, guardNulls: 0, sample: [] })
  })

  it('caps the sample at 5 rows while the counts keep summing', () => {
    const items = []
    for (let i = 1; i <= 7; i++) {
      items.push(product({ name: `GLADE Bonus Pack ${i} 70+5g bag`, unit: '70+5g bag' }))
    }
    const quality = storeQuality(items)
    expect(quality.unitTotals.adjusted).toBe(7)
    expect(quality.unitTotals.sample).toHaveLength(5)
  })
})

describe('storeQuality (issue #373 review item 4)', () => {
  it('counts unit/brand/promo gaps over the accepted items only', () => {
    const quality = storeQuality([
      product(),
      product({ name: 'Sabun A 85g', brand: null }),
      product({ name: 'Sabun B 85g', unit: null }),
      product({ name: 'Sabun C 85g', promo: null }),
    ])
    expect(quality.unitMissing).toBe(1)
    expect(quality.brandMissing).toBe(1)
    expect(quality.promoMissing).toBe(1)
  })

  it('counts duplicates on the normalized name, not the raw string', () => {
    const quality = storeQuality([
      product({ name: 'Teh Kotak 250ml' }),
      // Same name after normalizeName: casing, extra spaces and punctuation
      // must not hide a repeat.
      product({ name: 'TEH   KOTAK 250ML' }),
      product({ name: 'Teh-Kotak, 250ml' }),
      product({ name: 'Kopi Kapal Api 165g' }),
    ])
    // The first three normalize to one group; the fourth is unique.
    expect(quality.duplicateGroups).toBe(1)
    expect(quality.duplicateEntries).toBe(3)
  })

  it('reports the median of the item prices (integer IDR)', () => {
    expect(storeQuality([product({ price: 3000 }), product({ price: 5000 })])).toMatchObject({
      medianPrice: 4000,
    })
    expect(
      storeQuality([product({ price: 3000 }), product({ price: 5000 }), product({ price: 9000 })])
    ).toMatchObject({ medianPrice: 5000 })
    expect(storeQuality([])).toMatchObject({ medianPrice: null })
  })
})

describe('buildAiConfig (issue #373 review item 1)', () => {
  it('records the same temperature/seed the call sites send', () => {
    const config = deterministicConfig()
    expect(AI.ocr.temperature).toBe(config.temperature)
    expect(AI.ocr.seed).toBe(config.seed)
    expect(AI.verifier.temperature).toBe(config.temperature)
    expect(AI.verifier.seed).toBe(config.seed)
    // The concrete values are part of the contract with the lab and the
    // monitor: dropping either field must fail here.
    expect(AI.ocr.temperature).toBe(DETERMINISTIC_TEMPERATURE)
    expect(AI.ocr.seed).toBe(DETERMINISTIC_SEED)
  })

  it('records the prompt id/hash and the one configured model per stage', () => {
    expect(AI.ocr.promptId).toBe(OCR_PROMPT_ID)
    expect(AI.ocr.promptHash).toBe(OCR_PROMPT_HASH)
    expect(AI.ocr.model).toBe('google/gemini-3.8-flash')
    expect(AI.verifier.model).toBe('google/gemini-3.8-flash')
    // A chain cannot be recorded because it cannot exist: the stage config
    // is one model id (the fallback chain is retired, fail closed).
    expect(Object.keys(AI.ocr)).not.toContain('chain')
  })

  it('records that no response schema is used, and each stage’s retries', () => {
    expect(AI.ocr.responseSchema).toBe(false)
    expect(AI.verifier.responseSchema).toBe(false)
    expect(AI.ocr.retries).toBe(2)
    expect(AI.verifier.retries).toBe(3)
  })

  it('records the decision wire that classified the run (OpenRouter)', () => {
    const previous = process.env.DECISION_MODEL
    delete process.env.DECISION_MODEL
    try {
      const config = buildAiConfig({
        credentials: CREDENTIALS,
        ocrModel: 'gemini-3.8-flash',
        verifierModel: 'gemini-3.8-flash',
        ocrRetries: 0,
        verifierRetries: 0,
      })
      expect(config.classifier).toEqual({
        kind: 'questions',
        url: 'https://openrouter.ai/api/alpha/decisions',
        // The #48 benchmark default; DECISION_MODEL can switch it per run.
        model: 'perplexity/pplx-decider-v1.2',
      })
    } finally {
      if (previous === undefined) delete process.env.DECISION_MODEL
      else process.env.DECISION_MODEL = previous
    }
  })

  it('records the default when DECISION_MODEL is blank (empty env line)', () => {
    const previous = process.env.DECISION_MODEL
    process.env.DECISION_MODEL = ''
    try {
      const config = buildAiConfig({
        credentials: CREDENTIALS,
        ocrModel: 'gemini-3.8-flash',
        verifierModel: 'gemini-3.8-flash',
        ocrRetries: 0,
        verifierRetries: 0,
      })
      expect(config.classifier.model).toBe('perplexity/pplx-decider-v1.2')
    } finally {
      if (previous === undefined) delete process.env.DECISION_MODEL
      else process.env.DECISION_MODEL = previous
    }
  })

  it('records the DECISION_MODEL override', () => {
    const previous = process.env.DECISION_MODEL
    process.env.DECISION_MODEL = '~typesafe/jev-latest'
    try {
      const config = buildAiConfig({
        credentials: CREDENTIALS,
        ocrModel: 'gemini-3.8-flash',
        verifierModel: 'gemini-3.8-flash',
        ocrRetries: 0,
        verifierRetries: 0,
      })
      expect(config.classifier.model).toBe('~typesafe/jev-latest')
    } finally {
      if (previous === undefined) delete process.env.DECISION_MODEL
      else process.env.DECISION_MODEL = previous
    }
  })
})

describe('buildMonitoring (issue #373 review items 3 + 4)', () => {
  it('carries every store in scope with pages, items and the FULL histogram', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        superindo: store({
          pagesFound: 18,
          newImages: 18,
          itemsExtracted: 3,
          itemsRejected: 3,
          rejects: { ...emptyRejectHistogram(), banner_like: 2, price_missing: 1 },
        }),
        yogya: store({
          pagesFound: 40,
          newImages: 12,
          pagesFailed: 1,
          itemsExtracted: 477,
          itemsRejected: 125,
          rejects: { ...emptyRejectHistogram(), price_missing: 124, name_too_short: 1 },
        }),
      },
      batches: [
        {
          storeSlug: 'superindo',
          products: [product(), product({ name: 'Sabun 85g' }), product({ name: 'Kopi 165g' })],
        },
        {
          storeSlug: 'yogya',
          products: [product({ name: 'Beras 5kg', price: 60000 })],
        },
      ],
      publish: { accepted: 4 },
    })

    // Mutation guard: dropping a store from the histogram fails this.
    expect(Object.keys(monitoring.stores)).toEqual(['superindo', 'yogya'])

    expect(monitoring.stores['superindo']!.pages).toEqual({ found: 18, ocr: 18, failed: 0 })
    expect(monitoring.stores['superindo']!.items).toEqual({
      extracted: 6,
      accepted: 3,
      rejected: 3,
      rejectRate: 0.5,
    })
    expect(monitoring.stores['superindo']!.rejects).toEqual({
      name_too_short: 0,
      price_missing: 1,
      price_invalid: 0,
      banner_like: 2,
      price_text_mismatch: 0,
      bblm_tier_pricing: 0,
      member_pair_missing: 0,
      price_date_mismatch: 0,
      tile_unextracted: 0,
      other: 0,
    })
    expect(monitoring.stores['superindo']!.publishable).toBe(3)
    // A store that rejected nothing still carries the full zeroed histogram —
    // presence is the "the audit could see this store" signal.
    expect(monitoring.stores['yogya']!.rejects.banner_like).toBe(0)
    expect(monitoring.stores['yogya']!.pages.failed).toBe(1)
    expect(monitoring.stores['yogya']!.quality.medianPrice).toBe(60000)
  })

  it('sums audit health across stores — 0/0/0 when the gate was off', () => {
    const off = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: { superindo: store() },
      batches: [{ storeSlug: 'superindo', products: [product()] }],
      publish: { accepted: 1 },
    })
    expect(off.audit).toEqual({ sampled: 0, failed: 0, diffs: 0 })

    const on = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        superindo: store({ auditHealth: { sampled: 3, failed: 0, diffs: 2 } }),
        yogya: store({ auditHealth: { sampled: 3, failed: 3, diffs: 0 } }),
      },
      batches: [{ storeSlug: 'superindo', products: [product()] }],
      publish: { accepted: 1 },
    })
    expect(on.audit).toEqual({ sampled: 6, failed: 3, diffs: 2 })
    expect(on.stores['yogya']!.audit).toEqual({ sampled: 3, failed: 3, diffs: 0 })
  })

  it('counts replayed batches as staged and publishable without inventing extraction', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        superindo: store({ pagesFound: 0, newImages: 0, itemsExtracted: 0, itemsRejected: 0 }),
      },
      // An outbox replay: items from a previous run, none extracted tonight.
      batches: [{ storeSlug: 'superindo', products: [product(), product({ name: 'Kopi 165g' })] }],
      publish: { accepted: 2 },
    })
    const entry = monitoring.stores['superindo']!
    expect(entry.items.extracted).toBe(0)
    expect(entry.publishable).toBe(2)
    expect(monitoring.publish.staged).toBe(2)
    expect(monitoring.publish.perSuccess).toBe(2)
  })

  it('records the failure code and refuses a perSuccess for a failed run', () => {
    const failed = buildMonitoring({
      ai: AI,
      exitCode: 2,
      stores: { superindo: store({ error: 'embedding_quota: quota exhausted' }) },
      batches: [],
      failure: { code: 'embedding_quota', message: 'embedding_quota: quota exhausted' },
    })
    expect(failed.failure).toEqual({
      code: 'embedding_quota',
      message: 'embedding_quota: quota exhausted',
    })
    expect(failed.stores['superindo']!.error).toBe('embedding_quota: quota exhausted')
    // A failed night is not a successful run: the trend scalar stays null
    // rather than reporting a fabricated 0 (the quiet-zero trap).
    expect(failed.publish.accepted).toBeNull()
    expect(failed.publish.perSuccess).toBeNull()

    const success = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: { superindo: store() },
      batches: [{ storeSlug: 'superindo', products: [product()] }],
      publish: { accepted: 1 },
    })
    expect(success.failure).toBeNull()
    expect(success.publish.perSuccess).toBe(1)
  })

  it('reports OCR ATTEMPTS, not discovered fresh pages, when a store dies mid-run', () => {
    // Issue #373 review item 4: `newImages` is what the novelty gate found;
    // `pagesOcr` is what actually reached a vision call. A store that dies on
    // page 2 of 6 must not chart as six OCR'd pages.
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 1,
      stores: {
        superindo: store({
          pagesFound: 9,
          newImages: 6,
          pagesOcr: 2,
          pagesFailed: 1,
          itemsExtracted: 0,
          itemsRejected: 0,
          error: 'ocr exploded',
        }),
      },
      batches: [],
    })
    expect(monitoring.stores['superindo']!.pages).toEqual({ found: 9, ocr: 2, failed: 1 })
  })

  it('a catalog store has no OCR pages but still reports found pages and quality', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        astro: store({ pagesFound: 10, newImages: 0, itemsExtracted: 2, itemsRejected: 0 }),
      },
      batches: [{ storeSlug: 'astro', products: [product(), product({ name: 'Kopi 165g' })] }],
      publish: { accepted: 2 },
    })
    expect(monitoring.stores['astro']!.pages).toEqual({ found: 10, ocr: 0, failed: 0 })
  })

  it('carries the F7 provisional block (count + bounded sample) when the caller passes one', () => {
    // F7 (2026-11-18 OCR QA, #160): counting alone left the stalled
    // provisional population invisible — the block names WHICH items went
    // provisional, on WHICH store, onto WHAT.
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: { yogya: store({ itemsExtracted: 1, itemsRejected: 0 }) },
      batches: [{ storeSlug: 'yogya', products: [product({ name: 'MERAH PUTIH Pouch 1.8Lt' })] }],
      publish: { accepted: 1 },
      provisional: {
        count: 2,
        sample: [
          {
            store: 'yogya',
            name: 'MERAH PUTIH Pouch 1.8Lt',
            brand: null,
            unit: '1.8 L',
            productKey: 'merah-putih-pouch-1-8lt----1-8-l',
            canonicalName: 'MERAH PUTIH Pouch 1.8Lt',
          },
        ],
      },
    })
    expect(monitoring.provisional).toEqual({
      count: 2,
      sample: [
        {
          store: 'yogya',
          name: 'MERAH PUTIH Pouch 1.8Lt',
          brand: null,
          unit: '1.8 L',
          productKey: 'merah-putih-pouch-1-8lt----1-8-l',
          canonicalName: 'MERAH PUTIH Pouch 1.8Lt',
        },
      ],
    })

    // No provisional sightings: the block is absent, never a fabricated zero.
    const none = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: { yogya: store() },
      batches: [],
    })
    expect(none.provisional).toBeUndefined()
  })
})

// Owner decision 2026-11-08: the run's AI spend is metered from the provider's
// own usage block into the SAME status object that status.json serializes, so
// a later failure can never lose what was already spent. These pin the
// arithmetic and the one-line journal summary, not an API shape.
describe('AI usage accounting (owner decision 2026-11-08)', () => {
  const usage = (promptTokens: number, completionTokens: number, cost: number | null) => ({
    promptTokens,
    completionTokens,
    cost,
  })

  it('starts every stage at zero — decision and research included (issue #537, pipeline #177)', () => {
    expect(emptyAiUsage()).toEqual({
      ocr: { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0, costMissing: 0 },
      verifier: { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0, costMissing: 0 },
      embedding: { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0, costMissing: 0 },
      decision: { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0, costMissing: 0 },
      research: { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0, costMissing: 0 },
    })
    expect(aiUsageCalls(emptyAiUsage())).toBe(0)
    expect(formatAiUsage(emptyAiUsage())).toContain('ocr 0 call(s), 0 in / 0 out, $0.000000')
  })

  it('meters the decision stage like every other stage (issue #537)', () => {
    const ai = emptyAiUsage()
    // A ~1,412-call classifier night: the spend that used to be invisible.
    for (let i = 0; i < 3; i++) addAiUsage(ai.decision, usage(348, 40, 0.000014616))
    addAiUsage(ai.decision, usage(348, 40, null))
    expect(ai.decision).toEqual({
      calls: 4,
      tokensIn: 1392,
      tokensOut: 160,
      // addAiUsage rounds 6 dp on EVERY fold (0.000015 → 0.00003 → 0.000045):
      // a sub-cent night stays visible, the cents stay exact.
      cost: 0.000045,
      costMissing: 1,
    })
    expect(aiUsageCalls(ai)).toBe(4)
    expect(formatAiUsage(ai)).toContain('decision 4 call(s), 1392 in / 160 out,')
    expect(formatAiUsage(ai)).toContain('(+1 unreported)')
  })

  it('folds calls, tokens and cost per stage; a null cost is counted, not hidden', () => {
    const ai = emptyAiUsage()
    addAiUsage(ai.ocr, usage(1200, 300, 0.00042))
    addAiUsage(ai.ocr, usage(100, 20, 0.00008))
    addAiUsage(ai.verifier, usage(300, 1, null))
    addAiUsage(ai.embedding, usage(900, 0, 0.0000024))

    expect(ai.ocr).toEqual({
      calls: 2,
      tokensIn: 1300,
      tokensOut: 320,
      cost: 0.0005,
      costMissing: 0,
    })
    expect(ai.verifier).toEqual({
      calls: 1,
      tokensIn: 300,
      tokensOut: 1,
      cost: 0,
      costMissing: 1,
    })
    // Sub-microdollar cost survives the 6-dp rounding instead of showing $0.
    expect(ai.embedding.cost).toBe(0.000002)
    expect(aiUsageCalls(ai)).toBe(4)
  })

  it('formats one line per stage, flagging a missing cost without breaking the total', () => {
    const ai = emptyAiUsage()
    addAiUsage(ai.ocr, usage(10, 2, 0.001))
    addAiUsage(ai.ocr, usage(10, 2, null))
    const line = formatAiUsage(ai)
    expect(line).toMatch(/^ocr 2 call\(s\), 20 in \/ 4 out, \$0\.001000 \(\+1 unreported\)/)
    expect(line).toContain('verifier 0 call(s)')
    expect(line).toContain('embedding 0 call(s)')
    expect(line).toContain('decision 0 call(s)')
  })

  it('exposes the accumulator on the ai config block, so status.json carries it', () => {
    const config = buildAiConfig({
      credentials: CREDENTIALS,
      ocrModel: 'google/gemini-3.8-flash',
      verifierModel: 'google/gemini-3.8-flash',
      ocrRetries: 2,
      verifierRetries: 3,
    })
    addAiUsage(config.usage.verifier, usage(5, 1, 0.00001))
    expect(JSON.parse(JSON.stringify(config)).usage.verifier.calls).toBe(1)
  })
})

// QA-08 (OCR QA 2026-11-18): the per-store run-state classification. The
// finding: hari-hari's blocked day read as pagesFound 0 / no error —
// indistinguishable from a quiet day — while lotte-mart's dormancy was only
// an absence. The matrix pins every state from the store shapes the QA run
// actually saw (the fixtures carry the live evidence's counter shapes).
describe('classifyRunState (QA-08 run-state matrix)', () => {
  function entry(over: Partial<MonitoringStoreInput> = {}): MonitoringStoreInput {
    return { pagesFound: 0, newImages: 0, itemsExtracted: 0, itemsRejected: 0, ...over }
  }

  // name → { entry, published, expected } — one row per outcome class the
  // monitor must distinguish, with the live shape each row encodes.
  const matrix: {
    name: string
    entry: MonitoringStoreInput
    published?: number
    expected: 'healthy' | 'no_new_pages' | 'discovery_failed' | 'blocked_day' | 'needs_proxy'
  }[] = [
    {
      name: 'healthy — a normal published night (superindo shape)',
      entry: entry({ pagesFound: 18, newImages: 18, itemsExtracted: 30 }),
      expected: 'healthy',
    },
    {
      name: 'healthy — extracted items that were all rejected still contributed',
      entry: entry({ pagesFound: 6, newImages: 6, itemsRejected: 21 }),
      expected: 'healthy',
    },
    {
      name: 'healthy — nothing fresh tonight but the pending outbox published',
      entry: entry({ pagesFound: 0, newImages: 0 }),
      published: 12,
      expected: 'healthy',
    },
    {
      name: 'no_new_pages — the hari-hari shape: pagesFound 0, no error, only a warning',
      entry: entry({ pagesFound: 0, newImages: 0 }),
      expected: 'no_new_pages',
    },
    {
      name: 'no_new_pages — discovery succeeded, every page already processed (all existing)',
      entry: entry({ pagesFound: 11, newImages: 0 }),
      expected: 'no_new_pages',
    },
    {
      name: 'discovery_failed — the lotte-grosir 503 shape: typed fetch status error',
      entry: entry({
        pagesFound: 0,
        newImages: 0,
        error: 'FetchHttpStatus: 503 Service Unavailable — order.lottemart.co.id',
      }),
      expected: 'discovery_failed',
    },
    {
      name: 'discovery_failed — a fetch transport error (discovery never answered)',
      entry: entry({ pagesFound: 0, newImages: 0, error: 'FetchTransport: socket hang up' }),
      expected: 'discovery_failed',
    },
    {
      name: 'discovery_failed — a deadline skip is failed, never quiet (issue #54 shape)',
      entry: entry({
        pagesFound: 0,
        newImages: 0,
        error: 'deadline: the run fetch deadline was reached before yogya started',
        failureClass: 'deadline',
      }),
      expected: 'discovery_failed',
    },
    {
      name: 'discovery_failed — a fetch timeout is failed, never quiet (issue #64 shape)',
      entry: entry({
        pagesFound: 0,
        newImages: 0,
        error: 'fetch timed out: the store fetch budget was exceeded',
        failureClass: 'fetch timed out',
      }),
      expected: 'discovery_failed',
    },
    {
      name: 'discovery_failed — a store that extracted 30 items then died mid-OCR is failed, not green',
      entry: entry({
        pagesFound: 9,
        newImages: 6,
        pagesOcr: 2,
        itemsExtracted: 30,
        itemsRejected: 4,
        error: 'VisionModelError: the retry ladder was spent',
      }),
      expected: 'discovery_failed',
    },
    {
      name: 'blocked_day — the hybrid skip marker (x-state spent, fetch failed)',
      entry: entry({ pagesFound: 0, newImages: 0, blockedDay: true }),
      expected: 'blocked_day',
    },
    {
      name: 'blocked_day — the one-fetch/day policy skip is a blocked day too',
      entry: entry({ pagesFound: 0, newImages: 0, blockedDay: true }),
      expected: 'blocked_day',
    },
    {
      name: 'needs_proxy — the by-design Tier-3 skip keeps its own state (not a failure)',
      entry: entry({
        pagesFound: 0,
        newImages: 0,
        needsProxy: true,
        error: 'Tier-3 proxy required but YOGYA_PROXY_URL is not configured — skipped by design',
      }),
      expected: 'needs_proxy',
    },
    {
      name: 'needs_proxy wins over blocked_day markers (an access verdict, not a source failure)',
      entry: entry({
        pagesFound: 0,
        newImages: 0,
        needsProxy: true,
        blockedDay: true,
        error: 'blocked',
      }),
      expected: 'needs_proxy',
    },
    {
      name: 'an error dominates a published count — visible as failed, never green',
      entry: entry({ pagesFound: 5, newImages: 5, itemsExtracted: 30, error: 'publish exploded' }),
      published: 30,
      expected: 'discovery_failed',
    },
  ]

  for (const row of matrix) {
    it(row.name, () => {
      expect(classifyRunState(row.entry, row.published ?? 0)).toBe(row.expected)
    })
  }
})

describe('buildMonitoring run states (QA-08)', () => {
  it('carries runState on every store row and the per-state summary', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 1,
      stores: {
        superindo: store({ pagesFound: 18, newImages: 18, itemsExtracted: 3 }),
        yogya: store({ pagesFound: 0, newImages: 0, error: 'FetchHttpStatus: 503' }),
        'hari-hari': store({ pagesFound: 0, newImages: 0, blockedDay: true }),
        astro: store({ pagesFound: 0, newImages: 0, needsProxy: true }),
      },
      batches: [{ storeSlug: 'superindo', products: [product()] }],
    })
    expect(monitoring.stores['superindo']!.runState).toBe('healthy')
    // The 503 store is FAILED in the summary — not a green zero row.
    expect(monitoring.stores['yogya']!.runState).toBe('discovery_failed')
    expect(monitoring.stores['hari-hari']!.runState).toBe('blocked_day')
    expect(monitoring.stores['astro']!.runState).toBe('needs_proxy')
    expect(monitoring.runStates).toEqual({
      healthy: 1,
      no_new_pages: 0,
      discovery_failed: 1,
      dormant: 0,
      blocked_day: 1,
      needs_proxy: 1,
    })
  })

  it('synthesizes an explicit dormant row for a configured-out store (issue #25 surface)', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: { superindo: store() },
      batches: [{ storeSlug: 'superindo', products: [product()] }],
      dormantSlugs: ['lotte-mart'],
    })
    const dormant = monitoring.stores['lotte-mart']!
    expect(dormant.runState).toBe('dormant')
    // Zeroed, honest counters — the store genuinely did nothing BY DESIGN.
    expect(dormant.pages).toEqual({ found: 0, ocr: 0, failed: 0 })
    expect(dormant.items).toEqual({ extracted: 0, accepted: 0, rejected: 0, rejectRate: 0 })
    expect(dormant.publishable).toBe(0)
    expect(dormant.rejects).toEqual(emptyRejectHistogram())
    expect(dormant.quality.medianPrice).toBeNull()
    // The summary counts it, and staged totals are not inflated by it.
    expect(monitoring.runStates.dormant).toBe(1)
    expect(monitoring.publish.staged).toBe(1)
  })

  it('a dormant slug that somehow ran is never overwritten by the synthesized row', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        'lotte-mart': store({ pagesFound: 4, newImages: 4, itemsExtracted: 9, error: 'x' }),
      },
      batches: [],
      dormantSlugs: ['lotte-mart'],
    })
    expect(monitoring.stores['lotte-mart']!.runState).toBe('discovery_failed')
    expect(monitoring.stores['lotte-mart']!.pages.found).toBe(4)
    expect(monitoring.runStates.dormant).toBe(0)
  })

  it('a quiet green night classifies as no_new_pages — the shape that used to read as healthy', () => {
    const monitoring = buildMonitoring({
      ai: AI,
      exitCode: 0,
      stores: {
        // 11 pages discovered, all already processed — nothing new this period.
        hypermart: store({ pagesFound: 11, newImages: 0, itemsExtracted: 0, itemsRejected: 0 }),
      },
      batches: [],
    })
    expect(monitoring.stores['hypermart']!.runState).toBe('no_new_pages')
    expect(monitoring.runStates.no_new_pages).toBe(1)
    expect(monitoring.runStates.healthy).toBe(0)
  })
})
