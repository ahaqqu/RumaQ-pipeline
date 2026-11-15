// Contract schema check for the run report's per-store rejectedItems field
// (issue #362) — the producer-side no-drift proof, riding the same strict
// schema the report capture parses in pipeline/stubs.ts. Lives in the scraper
// suite because the scraper is the producer (the backend's own report-schema
// tests stay in backend/src/__tests__/price-runs.test.ts). The issue #367
// audit object and the ingest item's originalPrice ride the same proof below.

import { describe, expect, it } from 'vite-plus/test'
import { parse, safeParse } from 'valibot'

import {
  ingestItemSchema,
  ingestPayloadSchema,
  reviewItemPairSchema,
  runAuditSchema,
  runReportSchema,
} from '@rumaq/contract'

import {
  VERIFIER_PROMPT_HASH,
  VERIFIER_PROMPT_ID,
  VERIFIER_PROMPT_VERSION,
} from '../src/ocr/verify.js'

function sampleStore() {
  return {
    pagesFound: 2,
    newImages: 1,
    existingImages: 1,
    skipped: 0,
    itemsExtracted: 7,
    itemsRejected: 2,
  }
}

function sampleReport(perStore: Record<string, unknown>) {
  return {
    schemaVersion: 1 as const,
    runStartedAt: '2026-11-01T23:00:05Z',
    finishedAt: '2026-11-01T23:04:11Z',
    exitCode: 0 as const,
    status: 'success' as const,
    stage: 'done' as const,
    perStore,
    match: null,
    publish: null,
    error: null,
  }
}

const sampleReject = {
  source: 'promo-2026-11-01-1.jpg',
  name: 'B',
  reason: 'name_too_short',
}

describe('runReportStoreSchema rejectedItems (issue #362)', () => {
  it('accepts a report carrying per-item reject reasons', () => {
    const report = sampleReport({ superindo: { ...sampleStore(), rejectedItems: [sampleReject] } })
    expect(safeParse(runReportSchema, report).success).toBe(true)
    expect(parse(runReportSchema, report).perStore['superindo']!.rejectedItems).toEqual([
      sampleReject,
    ])
  })

  it('accepts a reject without a name — a raw item with no readable name', () => {
    const report = sampleReport({
      superindo: {
        ...sampleStore(),
        rejectedItems: [{ source: 'promo.jpg', reason: 'price_invalid: 1274900' }],
      },
    })
    expect(safeParse(runReportSchema, report).success).toBe(true)
  })

  it('still accepts an old-scraper report without the field (additive)', () => {
    expect(sampleReport({ superindo: sampleStore() }).perStore['superindo']).not.toHaveProperty(
      'rejectedItems'
    )
    expect(safeParse(runReportSchema, sampleReport({ superindo: sampleStore() })).success).toBe(
      true
    )
  })

  it('rejects over-length or wrong-typed items', () => {
    const withRejects = (rejects: unknown) =>
      sampleReport({ superindo: { ...sampleStore(), rejectedItems: rejects } })
    // The caps: a URL source can be long (300), a reason is short (200).
    expect(
      safeParse(runReportSchema, withRejects([{ ...sampleReject, source: 'x'.repeat(301) }]))
        .success
    ).toBe(false)
    expect(
      safeParse(runReportSchema, withRejects([{ ...sampleReject, name: 'x'.repeat(301) }])).success
    ).toBe(false)
    expect(
      safeParse(runReportSchema, withRejects([{ ...sampleReject, reason: 'x'.repeat(201) }]))
        .success
    ).toBe(false)
    expect(
      safeParse(
        runReportSchema,
        withRejects([
          {
            ...sampleReject,
            source: 'x'.repeat(300),
            name: 'y'.repeat(300),
            reason: 'z'.repeat(200),
          },
        ])
      ).success
    ).toBe(true)
    // Wrong types.
    expect(safeParse(runReportSchema, withRejects([{ ...sampleReject, reason: 42 }])).success).toBe(
      false
    )
    expect(
      safeParse(runReportSchema, withRejects([{ ...sampleReject, source: null }])).success
    ).toBe(false)
    // strictObject: an unknown field is contract drift.
    expect(
      safeParse(runReportSchema, withRejects([{ ...sampleReject, extra: true }])).success
    ).toBe(false)
  })
})

// Issue #367 (phase 1): the additive originalPrice on the ingest item and the
// additive per-store audit object on the run report — the same producer-side
// no-drift proof as the rejectedItems block above.

describe('runReportStoreSchema audit (issue #367)', () => {
  const sampleAudit = {
    sampledPages: 2,
    nameAgreePct: 98,
    priceAgreePct: 100,
    originalAgreePct: 95,
    promoAgreePct: 100,
    disagreements: [
      {
        imageFilename: 'promo-2026-11-01-1.jpg',
        field: 'price',
        primary: '17000',
        shadow: '17500',
      },
    ],
  }

  it('accepts a report carrying the shadow-audit metrics', () => {
    const report = sampleReport({ superindo: { ...sampleStore(), audit: sampleAudit } })
    expect(safeParse(runReportSchema, report).success).toBe(true)
    expect(parse(runReportSchema, report).perStore['superindo']!.audit).toEqual(sampleAudit)
  })

  it('accepts an audit with no disagreements (a fully agreeing sample)', () => {
    const report = sampleReport({
      superindo: { ...sampleStore(), audit: { ...sampleAudit, disagreements: [] } },
    })
    expect(safeParse(runReportSchema, report).success).toBe(true)
  })

  it('still accepts an old-scraper report without the field (additive)', () => {
    expect(sampleReport({ superindo: sampleStore() }).perStore['superindo']).not.toHaveProperty(
      'audit'
    )
    expect(safeParse(runReportSchema, sampleReport({ superindo: sampleStore() })).success).toBe(
      true
    )
  })

  it('rejects out-of-domain percentages, over-cap arrays, and unknown fields', () => {
    const withAudit = (audit: unknown) => sampleReport({ superindo: { ...sampleStore(), audit } })
    // Percentages are 0–100 rounded integers.
    expect(
      safeParse(runReportSchema, withAudit({ ...sampleAudit, priceAgreePct: 101 })).success
    ).toBe(false)
    expect(
      safeParse(runReportSchema, withAudit({ ...sampleAudit, priceAgreePct: 99.5 })).success
    ).toBe(false)
    // maxItems(10) — an over-cap disagreements array must 400 at the ingest,
    // which is why the producer truncates with the same exported limit.
    expect(
      safeParse(
        runReportSchema,
        withAudit({
          ...sampleAudit,
          disagreements: Array.from({ length: 11 }, () => sampleAudit.disagreements[0]),
        })
      ).success
    ).toBe(false)
    // strictObject: an unknown field is contract drift.
    expect(safeParse(runReportSchema, withAudit({ ...sampleAudit, extra: true })).success).toBe(
      false
    )
  })

  it('enforces the disagreement string caps', () => {
    const audit = {
      ...sampleAudit,
      disagreements: [{ ...sampleAudit.disagreements[0], primary: 'x'.repeat(121) }],
    }
    expect(safeParse(runAuditSchema, audit).success).toBe(false)
    expect(
      safeParse(runAuditSchema, {
        ...sampleAudit,
        disagreements: [{ ...sampleAudit.disagreements[0], primary: 'x'.repeat(120) }],
      }).success
    ).toBe(true)
  })
})

describe('ingestItemSchema originalPrice (issue #367)', () => {
  function sampleItem(over: Record<string, unknown>) {
    return safeParse(ingestItemSchema, {
      productKey: 'teh-kotak--null--250-ml',
      name: 'Teh Kotak 250ml',
      storeSlug: 'superindo',
      price: 5000,
      matchConfidence: 1.0,
      ...over,
    })
  }

  it('accepts an item carrying a non-negative integer originalPrice', () => {
    const result = sampleItem({ originalPrice: 6500 })
    expect(result.success).toBe(true)
  })

  it('accepts an explicit null and an absent field (old payloads validate)', () => {
    expect(sampleItem({ originalPrice: null }).success).toBe(true)
    expect(sampleItem({}).success).toBe(true)
  })

  it('rejects negative, fractional, and wrong-typed originalPrice', () => {
    expect(sampleItem({ originalPrice: -1 }).success).toBe(false)
    expect(sampleItem({ originalPrice: 6500.5 }).success).toBe(false)
    expect(sampleItem({ originalPrice: '6500' }).success).toBe(false)
  })

  it('keeps the whole-payload strict shape — old payloads on the new schema pass', () => {
    const result = safeParse(ingestPayloadSchema, {
      schemaVersion: 1,
      scrapedAt: '2026-10-24T23:00:05Z',
      stores: [{ slug: 'superindo', name: 'Superindo', region: 'jakarta' }],
      items: [
        {
          productKey: 'teh-kotak--null--250-ml',
          name: 'Teh Kotak 250ml',
          storeSlug: 'superindo',
          price: 5000,
          originalPrice: 6500,
          matchConfidence: 1.0,
        },
      ],
    })
    expect(result.success).toBe(true)
  })
})

describe('ingestItemSchema sourceUrl (issue #380)', () => {
  function sampleItem(over: Record<string, unknown>) {
    return safeParse(ingestItemSchema, {
      productKey: 'teh-kotak--null--250-ml',
      name: 'Teh Kotak 250ml',
      storeSlug: 'superindo',
      price: 5000,
      matchConfidence: 1.0,
      ...over,
    })
  }

  it('accepts an item carrying the retailer campaign/listing page', () => {
    const result = sampleItem({
      sourceUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
    })
    expect(result.success).toBe(true)
  })

  it('accepts an explicit null and an absent field — old payloads still validate', () => {
    expect(sampleItem({ sourceUrl: null }).success).toBe(true)
    expect(sampleItem({}).success).toBe(true)
  })

  it('rejects a sourceUrl over the 500-char cap', () => {
    expect(sampleItem({ sourceUrl: 'a'.repeat(501) }).success).toBe(false)
    expect(sampleItem({ sourceUrl: 'a'.repeat(500) }).success).toBe(true)
  })

  it('keeps the whole-payload strict shape — old payloads on the new schema pass', () => {
    const result = safeParse(ingestPayloadSchema, {
      schemaVersion: 1,
      scrapedAt: '2026-10-24T23:00:05Z',
      stores: [{ slug: 'superindo', name: 'Superindo', region: 'jakarta' }],
      items: [
        {
          productKey: 'teh-kotak--null--250-ml',
          name: 'Teh Kotak 250ml',
          storeSlug: 'superindo',
          price: 5000,
          matchConfidence: 1.0,
        },
      ],
    })
    expect(result.success).toBe(true)
  })
})

describe('reviewItemPairSchema evidence fields (issue #380)', () => {
  function samplePair(over: Record<string, unknown>) {
    return safeParse(reviewItemPairSchema, {
      itemProductKey: 'beras-ramos-5kg----5-kg',
      itemName: 'Beras Ramos 5 kg',
      itemBrand: null,
      itemUnit: '5 kg',
      itemPrice: 89000,
      itemEffectiveUnitPrice: 89000,
      itemStore: 'lotte-mart',
      entryProductKey: 'beras-ramos-5kg--ramos--5-kg',
      entryName: 'Beras Ramos 5kg',
      entryBrand: 'Ramos',
      entryUnit: '5 kg',
      entryPrice: 27000,
      entryEffectiveUnitPrice: 27000,
      entryStore: 'superindo',
      matchMethod: 'exact',
      confidence: 1,
      reason: 'price_ratio',
      ...over,
    })
  }

  it('accepts pairs carrying both evidence URLs', () => {
    const result = samplePair({
      itemBrochureUrl: '/api/brochures/superindo/20261101/page-1.jpg',
      itemSourceUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
    })
    expect(result.success).toBe(true)
  })

  it('accepts explicit nulls and absent fields — pairs frozen before #380 still validate', () => {
    expect(samplePair({ itemBrochureUrl: null, itemSourceUrl: null }).success).toBe(true)
    expect(samplePair({}).success).toBe(true)
  })

  it('rejects an evidence URL over the 500-char cap', () => {
    expect(samplePair({ itemBrochureUrl: `/api/brochures/${'a'.repeat(500)}` }).success).toBe(false)
  })

  it('rejects unknown keys — strictObject, so a NEW report fails loudly on an OLD Worker', () => {
    expect(samplePair({ itemEvidence: 'nope' }).success).toBe(false)
  })
})

// Issue #626 part 2: the taxonomy flag's context rides on the pair — `kind`
// says which way the flag tripped (low_confidence vs disagreement), and
// `rulesCategory` is the rules classifier's answer at flag time. The scraper
// emits both on taxonomy pairs only; same no-drift proof as above: these
// parse against the vendored strict schema, so a contract that lost a field
// fails here.
describe('reviewItemPairSchema flag-context fields (issue #626 part 2)', () => {
  function samplePair(over: Record<string, unknown>) {
    return safeParse(reviewItemPairSchema, {
      itemProductKey: 'onigiri-aneh-xyz',
      itemName: 'Onigiri Aneh XYZ',
      itemBrand: null,
      itemUnit: null,
      itemPrice: 10000,
      itemEffectiveUnitPrice: 10000,
      itemStore: 'superindo',
      entryProductKey: 'onigiri-aneh-xyz',
      entryName: 'Onigiri Aneh XYZ',
      entryBrand: null,
      entryUnit: null,
      entryPrice: 10000,
      entryEffectiveUnitPrice: 10000,
      entryStore: 'superindo',
      matchMethod: 'ai',
      confidence: 0.25,
      reason: 'taxonomy',
      ...over,
    })
  }

  it('accepts a taxonomy pair carrying kind and a non-null rulesCategory', () => {
    const result = samplePair({ kind: 'disagreement', rulesCategory: 'susu-formula' })
    expect(result.success).toBe(true)
  })

  it('accepts a low-confidence pair whose rulesCategory is null', () => {
    const result = samplePair({ kind: 'low_confidence', rulesCategory: null })
    expect(result.success).toBe(true)
  })

  it('accepts explicit nulls and absent fields — pairs frozen before #626 still validate', () => {
    expect(samplePair({ kind: null, rulesCategory: null }).success).toBe(true)
    expect(samplePair({}).success).toBe(true)
  })

  it('rejects an unknown kind — picklist, only the two flag kinds parse', () => {
    expect(samplePair({ kind: 'verifier' }).success).toBe(false)
  })

  it('rejects a rulesCategory over the 64-char cap', () => {
    expect(samplePair({ kind: 'low_confidence', rulesCategory: 'a'.repeat(65) }).success).toBe(
      false
    )
  })

  it('rejects unknown keys — strictObject, so a NEW report fails loudly on an OLD Worker', () => {
    expect(samplePair({ flagKind: 'nope' }).success).toBe(false)
  })
})

// Issue #463: the additive run-report receipt fields — top-level indexVersion
// and the bounded products summary of the v2 receipt, plus the per-store
// provisionalMatches count. Same no-drift proof as above: these parse against
// the vendored strict schema, so a contract that lost a field fails here.
describe('runReportSchema receipt fields (issue #463)', () => {
  it('accepts a v2 report with indexVersion, the products summary and per-store provisional counts', () => {
    const report = {
      ...sampleReport({ superindo: { ...sampleStore(), provisionalMatches: 3 } }),
      indexVersion: 42,
      products: { created: 5, existing: 7 },
    }
    expect(safeParse(runReportSchema, report).success).toBe(true)
    const parsed = parse(runReportSchema, report)
    expect(parsed.indexVersion).toBe(42)
    expect(parsed.products).toEqual({ created: 5, existing: 7 })
    expect(parsed.perStore['superindo']!.provisionalMatches).toBe(3)
  })

  it('accepts a legacy report without them — additive, so schemaVersion stays 1', () => {
    const report = sampleReport({ superindo: sampleStore() })
    expect(safeParse(runReportSchema, report).success).toBe(true)
    const parsed = parse(runReportSchema, report)
    expect(parsed).not.toHaveProperty('indexVersion')
    expect(parsed).not.toHaveProperty('products')
    expect(parsed.perStore['superindo']).not.toHaveProperty('provisionalMatches')
  })

  it('accepts explicit nulls — nullish like every additive field', () => {
    expect(
      safeParse(runReportSchema, {
        ...sampleReport({ superindo: sampleStore() }),
        indexVersion: null,
        products: null,
      }).success
    ).toBe(true)
    expect(
      safeParse(runReportSchema, {
        ...sampleReport({ superindo: { ...sampleStore(), provisionalMatches: null } }),
      }).success
    ).toBe(true)
  })

  it('rejects negative or fractional counts', () => {
    expect(
      safeParse(runReportSchema, {
        ...sampleReport({ superindo: sampleStore() }),
        indexVersion: -1,
      }).success
    ).toBe(false)
    expect(
      safeParse(runReportSchema, {
        ...sampleReport({ superindo: sampleStore() }),
        products: { created: -1, existing: 0 },
      }).success
    ).toBe(false)
    expect(
      safeParse(
        runReportSchema,
        sampleReport({ superindo: { ...sampleStore(), provisionalMatches: 1.5 } })
      ).success
    ).toBe(false)
  })
})

// Pipeline #83: the report names the verifier prompt that produced its
// decisions. The producer-side no-drift proof: the EXACT values the pipeline
// emits validate against the vendored contract, and the bench's stored form
// (the `sha256:` display prefix) does not — that mismatch is why the strip
// lives at the boundary instead of the contract tolerating both spellings.
describe('runReportSchema ai.verifierPrompt (pipeline #83)', () => {
  const stage = (calls: number) => ({
    calls,
    tokensIn: 100 * calls,
    tokensOut: 10 * calls,
    cost: 0.0001 * calls,
    costMissing: 0,
  })
  const aiUsage = { ocr: stage(1), verifier: stage(2), embedding: stage(1), decision: stage(3) }
  const identity = {
    version: VERIFIER_PROMPT_VERSION,
    id: VERIFIER_PROMPT_ID,
    sha256: VERIFIER_PROMPT_HASH,
  }
  const reportWith = (ai: unknown) => ({
    ...sampleReport({ superindo: sampleStore() }),
    ai,
  })

  it('accepts the identity the pipeline emits beside ai.usage', () => {
    const report = reportWith({ usage: aiUsage, verifierPrompt: identity })
    expect(safeParse(runReportSchema, report).success).toBe(true)
    expect(parse(runReportSchema, report).ai!.verifierPrompt).toEqual(identity)
  })

  it('accepts a report whose ai block predates the field — old reports stay valid', () => {
    expect(safeParse(runReportSchema, reportWith({ usage: aiUsage })).success).toBe(true)
    expect(
      safeParse(runReportSchema, reportWith({ usage: aiUsage, verifierPrompt: null })).success
    ).toBe(true)
    // And the pre-#537 shape: no `ai` block at all.
    expect(safeParse(runReportSchema, sampleReport({ superindo: sampleStore() })).success).toBe(
      true
    )
  })

  it('rejects the bench display prefix — the report carries bare hex only', () => {
    const prefixed = { ...identity, sha256: `sha256:${VERIFIER_PROMPT_HASH}` }
    expect(
      safeParse(runReportSchema, reportWith({ usage: aiUsage, verifierPrompt: prefixed })).success
    ).toBe(false)
  })

  it('rejects version 0 and an unknown identity key', () => {
    expect(
      safeParse(
        runReportSchema,
        reportWith({ usage: aiUsage, verifierPrompt: { ...identity, version: 0 } })
      ).success
    ).toBe(false)
    expect(
      safeParse(
        runReportSchema,
        reportWith({ usage: aiUsage, verifierPrompt: { ...identity, model: 'gemini-3.8-flash' } })
      ).success
    ).toBe(false)
  })
})
