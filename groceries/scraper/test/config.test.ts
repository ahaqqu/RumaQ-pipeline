// Config port tests — haqita thresholds and the per-store strategy table.

import { describe, expect, it } from 'vite-plus/test'

import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'

import {
  EMBEDDING_AMBIGUOUS_LOW,
  EMBEDDING_AUTO_MATCH,
  loadConfig,
  storeBySlug,
  storeProxyUrl,
} from '../src/config.js'
import { createPlugin } from '../src/stores/index.js'

describe('loadConfig', () => {
  it('carries the consolidation thresholds the gates read', () => {
    const config = loadConfig()
    expect(config.consolidation).toEqual({
      tokenJaccardMin: 0.3,
      // Re-derived for qwen3-embedding-8b from the committed calibration; the
      // pin is deliberate, the numbers are not defaults (benchmarks/report.md).
      embeddingAutoMatch: 0.8,
      embeddingAmbiguousLow: 0.55,
      unitTolerancePct: 15,
      priceRatioMax: 3.0,
      // The cache identity follows the wire model id, so the gemini-era
      // vectors self-invalidate on the switch (no dual-write, no migration).
      embeddingModel: 'qwen/qwen3-embedding-8b',
      embeddingCacheModel: 'qwen/qwen3-embedding-8b',
      // Issue #63: the cache's working-set ceiling — 256 MiB unless
      // EMBEDDING_CACHE_MAX_MB overrides it (a positive MB value).
      embeddingCacheMaxBytes: 256 * 1024 * 1024,
      verifierRetries: 3,
      // Issue #418 defaults: the per-run budget (calls / wall-clock ms) and
      // the consecutive-failure breaker threshold.
      verifierMaxCalls: 400,
      verifierMaxMs: 30 * 60 * 1000,
      verifierBreakerThreshold: 5,
      gates: {
        gate0UnitType: true,
        gate1Brand: true,
        gate2TokenJaccard: true,
        gate3ExactMatch: true,
        gate4Embedding: true,
        gate5PricePlausibility: true,
        gate6AiVerifier: true,
      },
    })
  })

  it('pins the embedding cutoff re-derived for qwen3-embedding-8b', () => {
    // Measured, not assumed: benchmarks/report.md §Cosine-cutoff calibration
    // sweeps 0.70/0.75/0.80/0.85/0.90 and 0.80 is the highest cutoff at or
    // below every measured positive. Changing the embedding model means
    // re-running that calibration, not editing these numbers to match.
    expect(EMBEDDING_AUTO_MATCH).toBe(0.8)
    expect(EMBEDDING_AMBIGUOUS_LOW).toBe(0.55)
    expect(EMBEDDING_AMBIGUOUS_LOW).toBeLessThan(EMBEDDING_AUTO_MATCH)
    const config = loadConfig()
    expect(config.consolidation.embeddingAutoMatch).toBe(EMBEDDING_AUTO_MATCH)
    expect(config.consolidation.embeddingAmbiguousLow).toBe(EMBEDDING_AMBIGUOUS_LOW)
  })

  it('reads the verifier resilience overrides as positive ints only (issue #418)', () => {
    // Unset / garbage / <=0 all mean "not configured": there is no env path
    // to an unlimited budget — that is the failure mode #418 bounds.
    const previous = { ...process.env }
    try {
      process.env.RUMAQ_VERIFIER_MAX_CALLS = '50'
      process.env.RUMAQ_VERIFIER_MAX_MS = '1000'
      process.env.RUMAQ_VERIFIER_BREAKER_THRESHOLD = '2'
      expect(loadConfig().consolidation).toMatchObject({
        verifierMaxCalls: 50,
        verifierMaxMs: 1000,
        verifierBreakerThreshold: 2,
      })
      process.env.RUMAQ_VERIFIER_MAX_CALLS = '0'
      process.env.RUMAQ_VERIFIER_MAX_MS = '-5'
      process.env.RUMAQ_VERIFIER_BREAKER_THRESHOLD = 'garbage'
      expect(loadConfig().consolidation).toMatchObject({
        verifierMaxCalls: 400,
        verifierMaxMs: 30 * 60 * 1000,
        verifierBreakerThreshold: 5,
      })
    } finally {
      for (const key of [
        'RUMAQ_VERIFIER_MAX_CALLS',
        'RUMAQ_VERIFIER_MAX_MS',
        'RUMAQ_VERIFIER_BREAKER_THRESHOLD',
      ]) {
        if (key in previous) process.env[key] = previous[key]!
        else delete process.env[key]
      }
    }
  })

  it('keeps the novelty gates from haqita base_scraper defaults', () => {
    expect(loadConfig().novelty).toEqual({ minImageSizeKb: 50, minDimensionPx: 300 })
  })

  it('ships the full ordered 5-rung vision chain on both surfaces (issue #347)', () => {
    // Assert the shipped defaults, not the ambient shell: the OCR_*/EMBEDDING
    // model vars are documented override knobs — the guard must stay
    // meaningful (and quiet) when they are set.
    const overrideVars = [
      'OCR_MODEL',
      'OCR_MODEL_CHAIN',
      'OCR_VERIFIER_MODEL',
      'OCR_VERIFIER_MODEL_CHAIN',
      'EMBEDDING_MODEL',
    ]
    const previous = overrideVars.map((name) => process.env[name])
    try {
      for (const name of overrideVars) delete process.env[name]
      const config = loadConfig()
      // The owner's binding chain (issue #347), IN ORDER — order is
      // load-bearing: the head is the quality pin (gemini-3.8-flash, the
      // successor Google's deprecation error named in issue #306), the rungs
      // behind it are capacity, the lite tail carries the 500/day budget.
      // Dead rungs skip on 404, so a cohort-absent id is harmless.
      expect(config.ocr.modelChain).toEqual([
        'google/gemini-3.8-flash',
        'google/gemini-3.7-flash',
        'google/gemini-3.6-flash',
        'google/gemini-3.5-flash',
        'google/gemini-3.5-flash-lite',
      ])
      expect(config.ocr.verifierModelChain).toEqual([
        'google/gemini-3.8-flash',
        'google/gemini-3.7-flash',
        'google/gemini-3.6-flash',
        'google/gemini-3.5-flash',
        'google/gemini-3.5-flash-lite',
      ])
      expect(config.consolidation.embeddingModel).toBe('qwen/qwen3-embedding-8b')
      expect(config.consolidation.embeddingCacheModel).toBe('qwen/qwen3-embedding-8b')
    } finally {
      overrideVars.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  })

  it('parses an OCR_MODEL_CHAIN override as a trimmed, ordered, wholesale replacement', () => {
    const previous = {
      chain: process.env.OCR_MODEL_CHAIN,
      scalar: process.env.OCR_MODEL,
    }
    try {
      delete process.env.OCR_MODEL
      process.env.OCR_MODEL_CHAIN = 'google/model-a, google/model-b'
      expect(loadConfig().ocr.modelChain).toEqual(['google/model-a', 'google/model-b'])
    } finally {
      if (previous.chain !== undefined) process.env.OCR_MODEL_CHAIN = previous.chain
      else delete process.env.OCR_MODEL_CHAIN
      if (previous.scalar !== undefined) process.env.OCR_MODEL = previous.scalar
      else delete process.env.OCR_MODEL
    }
  })

  it('collapses the chain to one rung on a scalar pin — failover off (pin means pin)', () => {
    const previous = process.env.OCR_MODEL
    try {
      delete process.env.OCR_MODEL_CHAIN
      process.env.OCR_MODEL = '  google/gemini-x  '
      expect(loadConfig().ocr.modelChain).toEqual(['google/gemini-x'])
    } finally {
      if (previous !== undefined) process.env.OCR_MODEL = previous
      else delete process.env.OCR_MODEL
    }
  })

  it('chain env beats scalar env; a comma-only chain counts as unset', () => {
    const previous = {
      chain: process.env.OCR_MODEL_CHAIN,
      scalar: process.env.OCR_MODEL,
    }
    try {
      process.env.OCR_MODEL_CHAIN = 'chain-a,chain-b'
      process.env.OCR_MODEL = 'scalar-x'
      expect(loadConfig().ocr.modelChain).toEqual(['chain-a', 'chain-b'])
      // A comma-only CHAIN parses to zero models = unset — the precedence
      // falls through to the still-set scalar (chain-of-one), never an
      // error and never a zero-rung chain.
      process.env.OCR_MODEL_CHAIN = ','
      expect(loadConfig().ocr.modelChain).toEqual(['scalar-x'])
      // With no scalar either, the unset chain lands on the default.
      delete process.env.OCR_MODEL
      expect(loadConfig().ocr.modelChain).toEqual([
        'google/gemini-3.8-flash',
        'google/gemini-3.7-flash',
        'google/gemini-3.6-flash',
        'google/gemini-3.5-flash',
        'google/gemini-3.5-flash-lite',
      ])
    } finally {
      if (previous.chain !== undefined) process.env.OCR_MODEL_CHAIN = previous.chain
      else delete process.env.OCR_MODEL_CHAIN
      if (previous.scalar !== undefined) process.env.OCR_MODEL = previous.scalar
      else delete process.env.OCR_MODEL
    }
  })

  it('the verifier chain overrides independently of the OCR chain', () => {
    const verifierChain = process.env.OCR_VERIFIER_MODEL_CHAIN
    const chain = process.env.OCR_MODEL_CHAIN
    try {
      delete process.env.OCR_MODEL_CHAIN
      process.env.OCR_VERIFIER_MODEL_CHAIN = 'verify-a'
      const config = loadConfig()
      expect(config.ocr.verifierModelChain).toEqual(['verify-a'])
      expect(config.ocr.modelChain[0]).toBe('google/gemini-3.8-flash')
    } finally {
      if (verifierChain !== undefined) process.env.OCR_VERIFIER_MODEL_CHAIN = verifierChain
      else delete process.env.OCR_VERIFIER_MODEL_CHAIN
      if (chain !== undefined) process.env.OCR_MODEL_CHAIN = chain
      else delete process.env.OCR_MODEL_CHAIN
    }
  })

  it('ignores the retired GEMINI_* names — the rename has no fallback', () => {
    // The box env is edited in the same deploy step (no dual-read window):
    // an un-migrated env must land on the shipped defaults, not silently
    // keep driving OCR from a stale name.
    const retired = [
      'GEMINI_MODEL',
      'GEMINI_MODEL_CHAIN',
      'GEMINI_VERIFIER_MODEL',
      'GEMINI_VERIFIER_MODEL_CHAIN',
      'GEMINI_EMBEDDING_MODEL',
    ]
    const previous = retired.map((name) => process.env[name])
    try {
      for (const name of retired) delete process.env[name]
      process.env.GEMINI_MODEL_CHAIN = 'retired-model'
      process.env.GEMINI_VERIFIER_MODEL_CHAIN = 'retired-verifier'
      process.env.GEMINI_EMBEDDING_MODEL = 'retired-embedding'
      const config = loadConfig()
      expect(config.ocr.modelChain[0]).toBe('google/gemini-3.8-flash')
      expect(config.ocr.verifierModelChain[0]).toBe('google/gemini-3.8-flash')
      expect(config.consolidation.embeddingModel).toBe('qwen/qwen3-embedding-8b')
    } finally {
      retired.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  })

  it('pins superindo to the plain strategy and lotte to the browser tier', () => {
    const config = loadConfig()
    expect(storeBySlug(config, 'superindo')!.strategy).toBe('plain')
    expect(storeBySlug(config, 'lotte-mart')!.strategy).toBe('browser')
  })

  it('keeps haqita lotte.py en-US Accept-Language override verbatim', () => {
    const config = loadConfig()
    expect(storeBySlug(config, 'lotte-mart')!.headerOverrides).toEqual({
      'Accept-Language': 'en-US,en;q=0.5',
    })
    expect(storeBySlug(config, 'superindo')!.headerOverrides).toBeUndefined()
  })

  it('caps pages per store as a Gemini quota guard', () => {
    for (const store of loadConfig().stores) {
      expect(store.maxPages).toBeGreaterThan(0)
      expect(store.maxPages).toBeLessThanOrEqual(50)
    }
  })

  it('reads the Tier-3 proxy from the store env var, empty counting as unset', () => {
    const lotte = storeBySlug(loadConfig(), 'lotte-mart')!
    const previous = process.env.LOTTE_PROXY_URL
    try {
      delete process.env.LOTTE_PROXY_URL
      expect(storeProxyUrl(lotte)).toBeUndefined()
      // An empty value means "no credentials configured" — the by-design
      // needs-proxy skip must see it as unset, never as a working proxy.
      process.env.LOTTE_PROXY_URL = ''
      expect(storeProxyUrl(lotte)).toBeUndefined()
      // Whitespace-only is equally unconfigured (env-file edit leftovers).
      process.env.LOTTE_PROXY_URL = '  '
      expect(storeProxyUrl(lotte)).toBeUndefined()
      process.env.LOTTE_PROXY_URL = 'http://residential-proxy.example:8080'
      expect(storeProxyUrl(lotte)).toBe('http://residential-proxy.example:8080')
    } finally {
      if (previous !== undefined) process.env.LOTTE_PROXY_URL = previous
      else delete process.env.LOTTE_PROXY_URL
    }
  })
})

// Registration parity guards (issue #322, design-arch §4): a store must
// never be triggerable before it can produce. createPlugin throws for a
// config slug with no branch and activePlugins maps it over EVERY store
// before scope filtering, so a config entry whose plugin was forgotten is a
// whole-nightly crash — caught here, at PR time, on both axes.
describe('registration parity (issue #322)', () => {
  it('config ⇔ registry: every configured store builds a plugin', () => {
    for (const store of loadConfig().stores) {
      expect(() => createPlugin(store)).not.toThrow()
    }
  })

  it('contract ⇔ config: SCRAPE_STORE_SLUGS equals the config slug set', () => {
    // Array equality (not set equality) is deliberate: it also pins the two
    // lists to one shared order, so a drift is visible in the diff, not just
    // detectable. A slug in the contract without a producing store is
    // triggerable-but-unimplemented; a store missing from the contract is
    // untriggerable (its Scrape-Now and brochure keys would 404). Both fail.
    expect([...SCRAPE_STORE_SLUGS]).toEqual(loadConfig().stores.map((store) => store.slug))
  })
})

// Issue #54: the two wall-clock budgets that bound a hung store/run. They are
// shipped defaults with env overrides resolved through deadlines.ts; unset,
// garbage and ≤0 all keep the shipped default (there is no env path to an
// unlimited budget — that is the incident).
describe('run deadlines (issue #54)', () => {
  it('ships the 10 min store budget and 90 min run deadline', () => {
    const previous = { ...process.env }
    try {
      delete process.env.STORE_FETCH_TIMEOUT_MS
      delete process.env.RUN_DEADLINE_MS
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 10 * 60 * 1000,
        runDeadlineMs: 90 * 60 * 1000,
      })
    } finally {
      for (const key of ['STORE_FETCH_TIMEOUT_MS', 'RUN_DEADLINE_MS']) {
        if (key in previous) process.env[key] = previous[key]!
        else delete process.env[key]
      }
    }
  })

  it('reads positive-int overrides, ignores garbage and ≤0', () => {
    const previous = { ...process.env }
    try {
      process.env.STORE_FETCH_TIMEOUT_MS = '120000'
      process.env.RUN_DEADLINE_MS = '3600000'
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 120_000,
        runDeadlineMs: 3_600_000,
      })
      process.env.STORE_FETCH_TIMEOUT_MS = '0'
      process.env.RUN_DEADLINE_MS = 'garbage'
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 10 * 60 * 1000,
        runDeadlineMs: 90 * 60 * 1000,
      })
      // A unit suffix is a typo, not 90 ms: parseInt would read `90m` as 90
      // and skip every store instantly. The budgets are strict digits.
      process.env.STORE_FETCH_TIMEOUT_MS = '-5'
      process.env.RUN_DEADLINE_MS = '90m'
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 10 * 60 * 1000,
        runDeadlineMs: 90 * 60 * 1000,
      })
    } finally {
      for (const key of ['STORE_FETCH_TIMEOUT_MS', 'RUN_DEADLINE_MS']) {
        if (key in previous) process.env[key] = previous[key]!
        else delete process.env[key]
      }
    }
  })
})
