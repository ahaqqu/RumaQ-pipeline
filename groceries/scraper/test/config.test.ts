// Config port tests — haqita thresholds and the per-store strategy table.

import { describe, expect, it } from 'vite-plus/test'

import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'

import {
  apifyProxyUrl,
  DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS,
  dormantStoreSlugs,
  EMBEDDING_AMBIGUOUS_LOW,
  EMBEDDING_AUTO_MATCH,
  loadConfig,
  proxyEvidenceLabel,
  storeBySlug,
  stripTrailingProxyFragment,
  storeEscalationProxyUrl,
  storeProxyEnvName,
  storeProxyGotoTimeoutMs,
  storeProxyUrl,
  type StoreConfig,
} from '../src/config.js'
import { createPlugin } from '../src/stores/index.js'

/** Env helpers for the LOTTE_SOURCE switch tests (issue #25). */
function setLotteSource(value: string): void {
  process.env.LOTTE_SOURCE = value
}

function clearLotteSource(): void {
  delete process.env.LOTTE_SOURCE
}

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
        // QA-06/QA-10 (#160): the identity-gate battery ships enabled.
        gate7Identity: true,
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

  it('ships ONE vision model on both surfaces — no fallback chain (fail closed)', () => {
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
      // One id, the successor Google's deprecation error named (issue #306),
      // reached through OpenRouter. The old 3.8 → 3.5-lite chain is retired:
      // every call is paid, and a silent degrade to a lite rung measured
      // 76.4% name coverage against 98.6% for the 3.6 rung on the committed
      // sample (benchmarks/report.md §Agreement). A retryable failure retries
      // THIS id; a spent ladder fails the page/store/run visibly.
      expect(config.ocr.model).toBe('google/gemini-3.8-flash')
      expect(config.ocr.verifierModel).toBe('google/gemini-3.8-flash')
      expect(config.ocr.maxRetries).toBe(2)
      expect(config.consolidation.embeddingModel).toBe('qwen/qwen3-embedding-8b')
      expect(config.consolidation.embeddingCacheModel).toBe('qwen/qwen3-embedding-8b')
    } finally {
      overrideVars.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  })

  it('pins the one id from OCR_MODEL, trimmed (a blank value means the default)', () => {
    const previous = process.env.OCR_MODEL
    try {
      process.env.OCR_MODEL = '  google/gemini-x  '
      expect(loadConfig().ocr.model).toBe('google/gemini-x')
      // A systemd `OCR_MODEL=` line is "not configured", never an empty id.
      process.env.OCR_MODEL = '   '
      expect(loadConfig().ocr.model).toBe('google/gemini-3.8-flash')
    } finally {
      if (previous !== undefined) process.env.OCR_MODEL = previous
      else delete process.env.OCR_MODEL
    }
  })

  it('ignores the retired OCR_MODEL_CHAIN — a stale chain env cannot re-introduce a chain', () => {
    const previous = {
      chain: process.env.OCR_MODEL_CHAIN,
      verifierChain: process.env.OCR_VERIFIER_MODEL_CHAIN,
      scalar: process.env.OCR_MODEL,
    }
    try {
      delete process.env.OCR_MODEL
      delete process.env.OCR_VERIFIER_MODEL_CHAIN
      process.env.OCR_MODEL_CHAIN = 'google/model-a, google/model-b'
      // The chain env is not read at all: the stage stays on the one id.
      expect(loadConfig().ocr.model).toBe('google/gemini-3.8-flash')
      // A scalar pin still wins — the chain value never overrides it.
      process.env.OCR_MODEL = 'google/pinned'
      expect(loadConfig().ocr.model).toBe('google/pinned')
    } finally {
      if (previous.chain !== undefined) process.env.OCR_MODEL_CHAIN = previous.chain
      else delete process.env.OCR_MODEL_CHAIN
      if (previous.verifierChain !== undefined)
        process.env.OCR_VERIFIER_MODEL_CHAIN = previous.verifierChain
      else delete process.env.OCR_VERIFIER_MODEL_CHAIN
      if (previous.scalar !== undefined) process.env.OCR_MODEL = previous.scalar
      else delete process.env.OCR_MODEL
    }
  })

  it('the verifier model overrides independently of the OCR model', () => {
    const verifier = process.env.OCR_VERIFIER_MODEL
    const verifierChain = process.env.OCR_VERIFIER_MODEL_CHAIN
    try {
      delete process.env.OCR_VERIFIER_MODEL_CHAIN
      process.env.OCR_VERIFIER_MODEL = 'verify-a'
      const config = loadConfig()
      expect(config.ocr.verifierModel).toBe('verify-a')
      expect(config.ocr.model).toBe('google/gemini-3.8-flash')
    } finally {
      if (verifier !== undefined) process.env.OCR_VERIFIER_MODEL = verifier
      else delete process.env.OCR_VERIFIER_MODEL
      if (verifierChain !== undefined) process.env.OCR_VERIFIER_MODEL_CHAIN = verifierChain
      else delete process.env.OCR_VERIFIER_MODEL_CHAIN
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
      expect(config.ocr.model).toBe('google/gemini-3.8-flash')
      expect(config.ocr.verifierModel).toBe('google/gemini-3.8-flash')
      expect(config.consolidation.embeddingModel).toBe('qwen/qwen3-embedding-8b')
    } finally {
      retired.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  })

  it('pins superindo to the plain strategy and lotte to the browser tier (site mode)', () => {
    // The mart entry only exists under LOTTE_SOURCE=site (issue #25 dormancy).
    setLotteSource('site')
    try {
      const config = loadConfig()
      expect(storeBySlug(config, 'superindo')!.strategy).toBe('plain')
      expect(storeBySlug(config, 'lotte-mart')!.strategy).toBe('browser')
    } finally {
      clearLotteSource()
    }
  })

  it('keeps haqita lotte.py en-US Accept-Language override verbatim (site mode)', () => {
    setLotteSource('site')
    try {
      const config = loadConfig()
      expect(storeBySlug(config, 'lotte-mart')!.headerOverrides).toEqual({
        'Accept-Language': 'en-US,en;q=0.5',
      })
      expect(storeBySlug(config, 'superindo')!.headerOverrides).toBeUndefined()
    } finally {
      clearLotteSource()
    }
  })

  it('caps pages per store as a Gemini quota guard', () => {
    // 60 = the #176 owner decision: lotte-grosir's wholesale list outgrew 40
    // and 60 covers 827 items across 42 pages with headroom. The catalog
    // store spends no vision quota (no OCR) — the brochure stores stay far
    // below the ceiling, which is what the guard exists for.
    for (const store of loadConfig().stores) {
      expect(store.maxPages).toBeGreaterThan(0)
      expect(store.maxPages).toBeLessThanOrEqual(60)
    }
  })

  it('reads the Tier-3 proxy from the store env var, empty counting as unset', () => {
    setLotteSource('site')
    const lotte = storeBySlug(loadConfig(), 'lotte-mart')!
    clearLotteSource()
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

// Issue #25: the Lotte source switch. 'order' (the default) runs the grosir
// catalog store while lotte-mart goes DORMANT — absent from config.stores, so
// the whole run pipeline derives zero work/status/report entries for it (the
// store loop, the status map and the monitoring block all key off
// config.stores). 'site' is the revert lever: the mart entry verbatim
// (pre-#25 behavior) and grosir gone. modelEnv strictness: anything that is
// not exactly 'site' after trimming falls to 'order'.
describe('LOTTE_SOURCE switch (issue #25 dormancy)', () => {
  /** The site-mode mart entry, pinned verbatim (the one delta: family). */
  function assertMartVerbatim(): void {
    const mart = storeBySlug(loadConfig(), 'lotte-mart')!
    expect(mart).toEqual({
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
    })
  }

  it('the default (unset) runs lotte-grosir; lotte-mart is absent — dormancy by absence', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      delete process.env.LOTTE_SOURCE
      const slugs = loadConfig().stores.map((store) => store.slug)
      expect(slugs).toContain('lotte-grosir')
      expect(slugs).not.toContain('lotte-mart')
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })

  it('LOTTE_SOURCE=site restores the mart verbatim and drops grosir', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      setLotteSource('site')
      const slugs = loadConfig().stores.map((store) => store.slug)
      expect(slugs).toContain('lotte-mart')
      expect(slugs).not.toContain('lotte-grosir')
      assertMartVerbatim()
      // The dormant grosir entry never leaks a half-config into site mode.
      expect(storeBySlug(loadConfig(), 'lotte-grosir')).toBeUndefined()
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })

  it('reads whitespace-trimmed values; anything not exactly "site" is order', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      for (const value of ['order', ' order ', '', '   ', 'SITE', 'site-trailing', 'garbage']) {
        setLotteSource(value)
        const slugs = loadConfig().stores.map((store) => store.slug)
        expect(slugs).toContain('lotte-grosir')
        expect(slugs).not.toContain('lotte-mart')
      }
      // ' site ' trims to 'site' — the ONE alternative value.
      setLotteSource(' site ')
      expect(storeBySlug(loadConfig(), 'lotte-mart')).toBeDefined()
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })

  it('the grosir entry carries the outlet-scoped shape and the shared proxy env', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      delete process.env.LOTTE_SOURCE
      const grosir = storeBySlug(loadConfig(), 'lotte-grosir')!
      expect(grosir).toEqual({
        slug: 'lotte-grosir',
        name: 'Lotte Grosir Alam Sutera',
        kind: 'catalog',
        strategy: 'plain',
        region: 'jakarta',
        website: 'https://order.lottemart.co.id/',
        maxPages: 60,
        proxyEnv: 'LOTTE_PROXY_URL',
        family: 'lotte',
      })
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })

  it('family is declared ONLY on the Lotte registrations (null on the wire elsewhere)', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      setLotteSource('site')
      const siteConfig = loadConfig()
      expect(storeBySlug(siteConfig, 'lotte-mart')!.family).toBe('lotte')
      expect(storeBySlug(siteConfig, 'superindo')!.family).toBeUndefined()
      setLotteSource('order')
      const orderConfig = loadConfig()
      expect(storeBySlug(orderConfig, 'lotte-grosir')!.family).toBe('lotte')
      // Issue #204: the re-sourced promosi store is a third Lotte
      // registration (same brand family, same shared WAF credential pool).
      const lotteSlugs = new Set(['lotte-grosir', 'lotte-grosir-promosi'])
      for (const store of orderConfig.stores) {
        if (!lotteSlugs.has(store.slug)) expect(store.family).toBeUndefined()
      }
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })

  it('both modes keep every store registrable (the #322 parity guard, site mode too)', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      setLotteSource('site')
      for (const store of loadConfig().stores) {
        expect(() => createPlugin(store)).not.toThrow()
      }
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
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

  it('contract ⊇ config: every configured slug is triggerable through SCRAPE_STORE_SLUGS', () => {
    // Subset, not equality (issue #25): the contract list carries BOTH Lotte
    // slugs for the LOTTE_SOURCE switch, while the config holds only the
    // active one at a time — 'lotte-grosir' under the default 'order' mode
    // (9 of the 10 slugs) or 'lotte-mart' under 'site'. A slug in the config
    // without its contract entry is untriggerable (Scrape-Now 400s at the CLI
    // parse, args.ts, and the Worker rejects the command at queue time), so
    // the subset direction still fails on every real drift; the reverse
    // (contract slug with no producing store) is now the switch's designed
    // dormant state, not a bug.
    //
    // ISSUE #204 DOCUMENTED GAP: 'lotte-grosir-promosi' is configured and
    // NIGHTLY-triggerable (unscoped runs read config.stores directly), but
    // Scrape-Now scoping for it needs the one-line additive contract change
    // (SCRAPE_STORE_SLUGS in RumaQ's contract PR — this repo's contract/ is
    // vendored and CI refuses manual edits). Until that contract PR ships
    // and sync-contract.sh vendors it, the slug is exempted HERE, LOUDLY:
    // every other configured slug must stay triggerable, and this exemption
    // must be removed with the sync.
    const configured = loadConfig().stores.map((store) => store.slug)
    const contractSlugs = new Set<string>(SCRAPE_STORE_SLUGS)
    const pendingContract = new Set<string>(['lotte-grosir-promosi'])
    const untriggerable = configured.filter(
      (slug) => !contractSlugs.has(slug) && !pendingContract.has(slug)
    )
    expect(untriggerable).toEqual([])
  })
})

// Issue #54: the two wall-clock budgets that bound a hung store/run. They are
// shipped defaults with env overrides resolved through deadlines.ts; unset,
// garbage and ≤0 all keep the shipped default (there is no env path to an
// unlimited budget — that is the incident).
describe('run deadlines (issues #54, #104)', () => {
  it('ships the 15 min store budget and 90 min run deadline (issue #104)', () => {
    const previous = { ...process.env }
    try {
      delete process.env.STORE_FETCH_TIMEOUT_MS
      delete process.env.RUN_DEADLINE_MS
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 15 * 60 * 1000,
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
        storeFetchTimeoutMs: 15 * 60 * 1000,
        runDeadlineMs: 90 * 60 * 1000,
      })
      // A unit suffix is a typo, not 90 ms: parseInt would read `90m` as 90
      // and skip every store instantly. The budgets are strict digits.
      process.env.STORE_FETCH_TIMEOUT_MS = '-5'
      process.env.RUN_DEADLINE_MS = '90m'
      expect(loadConfig().deadlines).toEqual({
        storeFetchTimeoutMs: 15 * 60 * 1000,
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

// Issue #130 (owner decision 2026-11-19): a store with an apifyKeyEnv rides
// Apify Proxy residential for its Tier-3 egress — the legacy per-store URL
// stays the fallback, direct egress the last resort. The composition is the
// docs.apify.com/proxy connection string (verified against the current docs
// at implementation time); the fake key below is a fixture, never a secret —
// the assertions pin structure, and the env-name-only log discipline is
// tested at the evidence layer (harihari.test.ts).
describe('Apify proxy precedence (issue #130)', () => {
  const FAKE_KEY = 'fake-apify-key-harihari'
  const envBackup = {
    apifyKey: process.env.HARIHARI_APIFY_KEY,
    proxyUrl: process.env.HARIHARI_PROXY_URL,
  }

  function restoreEnv(): void {
    if (envBackup.apifyKey === undefined) delete process.env.HARIHARI_APIFY_KEY
    else process.env.HARIHARI_APIFY_KEY = envBackup.apifyKey
    if (envBackup.proxyUrl === undefined) delete process.env.HARIHARI_PROXY_URL
    else process.env.HARIHARI_PROXY_URL = envBackup.proxyUrl
  }

  function hariHari(): StoreConfig {
    return storeBySlug(loadConfig(), 'hari-hari')!
  }

  it('composes the docs.apify.com/proxy connection string (groups-RESIDENTIAL + session)', () => {
    const url = apifyProxyUrl({ key: FAKE_KEY, session: 'hari_hari_abc123' })
    expect(url).toBe(
      `http://groups-RESIDENTIAL,session-hari_hari_abc123:${encodeURIComponent(FAKE_KEY)}@proxy.apify.com:8000`
    )
    // The key is percent-encoded in the userinfo — a value carrying
    // URL-reserved characters cannot break the parse (the WHATWG URL
    // username/password fields round-trip it).
    const reserved = new URL(apifyProxyUrl({ key: 'a@b:c/d%e', session: 's' }))
    expect(reserved.username).toBe('groups-RESIDENTIAL,session-s')
    expect(reserved.password).toBe(encodeURIComponent('a@b:c/d%e'))
    // The session is optional (defaults only carry the group) and the group
    // is overridable — the sibling store's key (#179) composes through the
    // same helper.
    expect(apifyProxyUrl({ key: FAKE_KEY })).toBe(
      `http://groups-RESIDENTIAL:${encodeURIComponent(FAKE_KEY)}@proxy.apify.com:8000`
    )
    expect(apifyProxyUrl({ key: FAKE_KEY, group: 'GOOGLE_SERP', session: 'x' })).toContain(
      'groups-GOOGLE_SERP,session-x'
    )
  })

  it('composes the Apify URL when the key env is set, winning over the legacy URL', () => {
    process.env.HARIHARI_APIFY_KEY = FAKE_KEY
    process.env.HARIHARI_PROXY_URL = 'http://legacy.example:8080'
    try {
      const url = storeProxyUrl(hariHari())!
      expect(url.startsWith('http://groups-RESIDENTIAL,session-')).toBe(true)
      expect(url.endsWith('@proxy.apify.com:8000')).toBe(true)
      expect(url).toContain(encodeURIComponent(FAKE_KEY))
      expect(url).not.toContain('legacy.example')
      // The env NAME projection names the source that actually won.
      expect(storeProxyEnvName(hariHari())).toBe('HARIHARI_APIFY_KEY')
    } finally {
      restoreEnv()
    }
  })

  it('keeps the session stable within the process and per slug', () => {
    process.env.HARIHARI_APIFY_KEY = FAKE_KEY
    delete process.env.HARIHARI_PROXY_URL
    try {
      const first = storeProxyUrl(hariHari())!
      // One process is one run: every re-read composes the SAME session, so
      // the profile fetch and the per-tweet calls share one residential IP.
      expect(storeProxyUrl(hariHari())).toBe(first)
      const session = /session-([^:@]+):/.exec(first)![1]!
      // Apify session charset is [0-9a-zA-Z._~], ≤50 chars (docs.apify.com/proxy);
      // the slug's hyphens fold to underscores.
      expect(session).toMatch(/^[0-9a-zA-Z._~]+$/)
      expect(session.length).toBeLessThanOrEqual(50)
      expect(session).not.toContain('-')
      // A sibling slug derives its own session through the same helper.
      const sibling: StoreConfig = { ...hariHari(), slug: 'yogya', apifyKeyEnv: 'YOGYA_APIFY_KEY' }
      expect(storeProxyUrl(sibling)).not.toBe(first)
    } finally {
      restoreEnv()
    }
  })

  it('falls back to the legacy proxy URL when the key env is unset or blank', () => {
    process.env.HARIHARI_PROXY_URL = 'http://legacy.example:8080'
    delete process.env.HARIHARI_APIFY_KEY
    try {
      expect(storeProxyUrl(hariHari())).toBe('http://legacy.example:8080')
      expect(storeProxyEnvName(hariHari())).toBe('HARIHARI_PROXY_URL')
      // A blank/whitespace key counts as unset — the storeProxyUrl trim rule.
      process.env.HARIHARI_APIFY_KEY = '   '
      expect(storeProxyUrl(hariHari())).toBe('http://legacy.example:8080')
      expect(storeProxyEnvName(hariHari())).toBe('HARIHARI_PROXY_URL')
    } finally {
      restoreEnv()
    }
  })

  it('degrades to direct egress (undefined) when neither source is configured', () => {
    delete process.env.HARIHARI_APIFY_KEY
    delete process.env.HARIHARI_PROXY_URL
    try {
      expect(storeProxyUrl(hariHari())).toBeUndefined()
      expect(storeProxyEnvName(hariHari())).toBeUndefined()
    } finally {
      restoreEnv()
    }
  })

  // Issue #130 evidence gap: the label rides BOTH the rendered-page evidence
  // block AND the transport-failure warnings, so it must track the SAME
  // resolution storeProxyEnvName projects — by ENV NAME only, never a value.
  it('labels the effective source by env name only for the evidence lines', () => {
    process.env.HARIHARI_APIFY_KEY = FAKE_KEY
    process.env.HARIHARI_PROXY_URL = 'http://legacy.example:8080'
    try {
      // The key wins the precedence; the label names IT, not the fallback.
      expect(proxyEvidenceLabel(hariHari())).toBe('per-store (HARIHARI_APIFY_KEY)')
      delete process.env.HARIHARI_APIFY_KEY
      expect(proxyEvidenceLabel(hariHari())).toBe('per-store (HARIHARI_PROXY_URL)')
      delete process.env.HARIHARI_PROXY_URL
      // Unset names every candidate — the operator sees what to configure.
      expect(proxyEvidenceLabel(hariHari())).toBe(
        'none (HARIHARI_APIFY_KEY or HARIHARI_PROXY_URL unset)'
      )
    } finally {
      restoreEnv()
    }
  })
})

// Issue #179 (owner decision 2026-11-19, under the #411 Apify umbrella): the
// yogya store's Tier-3 egress rides the SAME #130 precedence ladder —
// YOGYA_APIFY_KEY (Apify residential, composed by the shared apifyProxyUrl)
// > YOGYA_PROXY_URL (the legacy Tier-3 fallback) > direct — with NO second
// composition: the URL the fetch tiers ride must equal what the shared
// composer produces for the resolved per-slug session. The fake key below is
// a fixture, never a secret.
describe('Apify proxy precedence for yogya (issue #179)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  const envBackup = {
    apifyKey: process.env.YOGYA_APIFY_KEY,
    proxyUrl: process.env.YOGYA_PROXY_URL,
  }

  function restoreEnv(): void {
    if (envBackup.apifyKey === undefined) delete process.env.YOGYA_APIFY_KEY
    else process.env.YOGYA_APIFY_KEY = envBackup.apifyKey
    if (envBackup.proxyUrl === undefined) delete process.env.YOGYA_PROXY_URL
    else process.env.YOGYA_PROXY_URL = envBackup.proxyUrl
  }

  function yogya(): StoreConfig {
    return storeBySlug(loadConfig(), 'yogya')!
  }

  it('reuses the shared composer: the effective URL is apifyProxyUrl for the key + per-slug session', () => {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    process.env.YOGYA_PROXY_URL = 'http://legacy.example:8080'
    try {
      const url = storeProxyUrl(yogya())!
      // The composed credential carries the docs.apify.com/proxy shape with
      // the yogya slug's session id (hyphens fold to underscores).
      expect(url.startsWith('http://groups-RESIDENTIAL,session-yogya_')).toBe(true)
      expect(url.endsWith('@proxy.apify.com:8000')).toBe(true)
      expect(url).toContain(encodeURIComponent(FAKE_KEY))
      // Composition REUSE, not a fork: the effective URL is exactly what the
      // shared #130 helper builds for the session id it resolves — any drift
      // between the store seam and the composer fails here.
      const session = /session-([^:@]+):/.exec(url)![1]!
      expect(url).toBe(apifyProxyUrl({ key: FAKE_KEY, session }))
      // The Apify key wins the precedence over the legacy URL.
      expect(url).not.toContain('legacy.example')
      // The env NAME projection names the source that actually won.
      expect(storeProxyEnvName(yogya())).toBe('YOGYA_APIFY_KEY')
    } finally {
      restoreEnv()
    }
  })

  it('derives a session per slug, stable within the process (the hari-hari session is not shared)', () => {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    process.env.HARIHARI_APIFY_KEY = 'fake-apify-key-harihari'
    delete process.env.YOGYA_PROXY_URL
    delete process.env.HARIHARI_PROXY_URL
    try {
      const first = storeProxyUrl(yogya())!
      // One process is one run: every re-read composes the SAME session, so
      // the hub and every campaign page share one residential IP.
      expect(storeProxyUrl(yogya())).toBe(first)
      // Both stores compose through the same helper, but each slug rides its
      // own session (and therefore its own residential IP).
      const hariHariUrl = storeProxyUrl(storeBySlug(loadConfig(), 'hari-hari')!)!
      expect(/session-([^:@]+):/.exec(first)![1]).not.toBe(
        /session-([^:@]+):/.exec(hariHariUrl)![1]
      )
      // Apify session charset is [0-9a-zA-Z._~], ≤50 chars (docs.apify.com/proxy).
      const session = /session-([^:@]+):/.exec(first)![1]!
      expect(session).toMatch(/^[0-9a-zA-Z._~]+$/)
      expect(session.length).toBeLessThanOrEqual(50)
    } finally {
      restoreEnv()
      delete process.env.HARIHARI_APIFY_KEY
      delete process.env.HARIHARI_PROXY_URL
    }
  })

  it('falls back to the legacy YOGYA_PROXY_URL when the key env is unset or blank', () => {
    process.env.YOGYA_PROXY_URL = 'http://legacy.example:8080'
    delete process.env.YOGYA_APIFY_KEY
    try {
      expect(storeProxyUrl(yogya())).toBe('http://legacy.example:8080')
      expect(storeProxyEnvName(yogya())).toBe('YOGYA_PROXY_URL')
      // A blank/whitespace key counts as unset — the storeProxyUrl trim rule.
      process.env.YOGYA_APIFY_KEY = '   '
      expect(storeProxyUrl(yogya())).toBe('http://legacy.example:8080')
      expect(storeProxyEnvName(yogya())).toBe('YOGYA_PROXY_URL')
    } finally {
      restoreEnv()
    }
  })

  it('degrades to direct egress (undefined) when neither source is configured', () => {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
    try {
      expect(storeProxyUrl(yogya())).toBeUndefined()
      expect(storeProxyEnvName(yogya())).toBeUndefined()
    } finally {
      restoreEnv()
    }
  })
})

// QA-08 (OCR QA 2026-11-18): dormancy as data. The monitoring block
// synthesizes an explicit `dormant` row per configured-out slug, so the
// monitor can tell a store configured out by design from one that quietly
// did nothing. The list is derived from the ONE existing dormancy surface —
// the issue #25 Lotte source switch — never a second config knob.
describe('dormantStoreSlugs (QA-08)', () => {
  it('order mode benches the mart; site mode benches the grosir catalog', () => {
    const previous = process.env.LOTTE_SOURCE
    try {
      delete process.env.LOTTE_SOURCE
      expect(dormantStoreSlugs()).toEqual(['lotte-mart'])
      expect(loadConfig().stores.map((store) => store.slug)).not.toContain('lotte-mart')
      setLotteSource('site')
      expect(dormantStoreSlugs()).toEqual(['lotte-grosir'])
      expect(loadConfig().stores.map((store) => store.slug)).not.toContain('lotte-grosir')
    } finally {
      if (previous !== undefined) process.env.LOTTE_SOURCE = previous
      else delete process.env.LOTTE_SOURCE
    }
  })
})

// Issue #179 follow-up (transport-timeout escalation): the escalation session
// composes the SAME Tier-3 source through the SAME precedence — the only
// difference is the Apify session id, memoized under a distinct per-slug key
// so the escalation rides a fresh residential IP instead of re-riding the
// exact session whose navigations timed out. Fake keys below are fixtures.
describe('escalation proxy composition (issue #179 follow-up)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  const envBackup = {
    apifyKey: process.env.YOGYA_APIFY_KEY,
    proxyUrl: process.env.YOGYA_PROXY_URL,
    harihariKey: process.env.HARIHARI_APIFY_KEY,
    harihariUrl: process.env.HARIHARI_PROXY_URL,
  }

  function restoreEnv(): void {
    for (const [key, value] of Object.entries(envBackup)) {
      const envName = {
        apifyKey: 'YOGYA_APIFY_KEY',
        proxyUrl: 'YOGYA_PROXY_URL',
        harihariKey: 'HARIHARI_APIFY_KEY',
        harihariUrl: 'HARIHARI_PROXY_URL',
      }[key as keyof typeof envBackup]!
      if (value === undefined) delete process.env[envName]
      else process.env[envName] = value
    }
  }

  function yogya(): StoreConfig {
    return storeBySlug(loadConfig(), 'yogya')!
  }

  it('composes the same Apify source on a DISTINCT per-run escalation session', () => {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
    try {
      const primary = storeProxyUrl(yogya())!
      const escalation = storeEscalationProxyUrl(yogya())!
      // Same source, same composition shape, same credential.
      expect(escalation.startsWith('http://groups-RESIDENTIAL,session-')).toBe(true)
      expect(escalation.endsWith('@proxy.apify.com:8000')).toBe(true)
      expect(escalation).toContain(encodeURIComponent(FAKE_KEY))
      // …but a DIFFERENT session id: the escalation memo key is the slug's
      // escalation kind, so the composed username names it.
      expect(escalation).toContain('session-yogya_escalation_')
      expect(primary).toContain('session-yogya_')
      expect(primary).not.toContain('_escalation_')
      expect(escalation).not.toBe(primary)
      // Run-stable: every re-read within the process composes the SAME
      // escalation session (one residential IP for all escalated pages).
      expect(storeEscalationProxyUrl(yogya())).toBe(escalation)
      // The Apify session charset/length rule holds for the escalation id too.
      const session = /session-([^:@]+):/.exec(escalation)![1]!
      expect(session).toMatch(/^[0-9a-zA-Z._~]+$/)
      expect(session.length).toBeLessThanOrEqual(50)
      // The env-NAME projections are unchanged by the session kind: the
      // evidence labels name the same env var the escalation composes from.
      expect(storeProxyEnvName(yogya())).toBe('YOGYA_APIFY_KEY')
    } finally {
      restoreEnv()
    }
  })

  it('a legacy URL source composes identically for both sessions (no session axis)', () => {
    process.env.YOGYA_PROXY_URL = 'http://legacy.example:8080'
    delete process.env.YOGYA_APIFY_KEY
    try {
      // A fixed credential has no session to re-roll; the escalation's
      // freshness there is the fresh browser transport, not the egress.
      expect(storeEscalationProxyUrl(yogya())).toBe('http://legacy.example:8080')
      expect(storeEscalationProxyUrl(yogya())).toBe(storeProxyUrl(yogya()))
    } finally {
      restoreEnv()
    }
  })

  it('undefined when no source is configured — nothing to engage', () => {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
    try {
      expect(storeEscalationProxyUrl(yogya())).toBeUndefined()
    } finally {
      restoreEnv()
    }
  })

  it('the hari-hari primary session is untouched by the escalation kind', () => {
    process.env.HARIHARI_APIFY_KEY = 'fake-apify-key-harihari'
    delete process.env.HARIHARI_PROXY_URL
    try {
      const hariHari = storeBySlug(loadConfig(), 'hari-hari')!
      const primary = storeProxyUrl(hariHari)!
      expect(primary).toContain('session-hari_hari_')
      expect(primary).not.toContain('_escalation_')
    } finally {
      restoreEnv()
    }
  })
})

// Thermos C1 on #202: the escalation's typed failure composes its own
// ` [proxy=…]` fragment; the warning sites strip it and append the canonical
// label once, so the escalated night carries exactly one attribution.
describe('stripTrailingProxyFragment (thermos C1 on #202)', () => {
  it('removes the trailing ` [proxy=…]` fragment the evidence lines compose', () => {
    expect(stripTrailingProxyFragment('x failed [proxy=per-store (YOGYA_APIFY_KEY)]')).toBe(
      'x failed'
    )
    expect(
      stripTrailingProxyFragment('x [proxy=none (YOGYA_APIFY_KEY or YOGYA_PROXY_URL unset)]')
    ).toBe('x')
    expect(
      stripTrailingProxyFragment(
        'Navigation failed for u: TimeoutError: goto: Timeout 30000ms exceeded — the ' +
          'Tier-3 escalation navigation also failed (Navigation failed for u: …) ' +
          '[proxy=per-store (HARIHARI_APIFY_KEY)]'
      )
    ).toBe(
      'Navigation failed for u: TimeoutError: goto: Timeout 30000ms exceeded — the ' +
        'Tier-3 escalation navigation also failed (Navigation failed for u: …)'
    )
  })

  it('leaves lines without a trailing fragment untouched', () => {
    expect(stripTrailingProxyFragment('plain failure')).toBe('plain failure')
    expect(stripTrailingProxyFragment('x [proxy=per-store (K)] tail')).toBe(
      'x [proxy=per-store (K)] tail'
    )
    expect(stripTrailingProxyFragment('x [proxy=')).toBe('x [proxy=')
    expect(stripTrailingProxyFragment('[proxy=k]')).toBe('[proxy=k]')
  })
})

// Issues #130/#179: the proxied navigation's goto budget — the env NAME and
// its strict parse. Same discipline as the deadline budgets in deadlines.ts:
// for a wall-clock value a trailing unit (`90m`) is a typo meaning "90 ms",
// not 90 seconds, so anything non-digits keeps the shipped default. The env
// is injected (resolveDeadlines' pattern) — no process.env mutation.
describe('storeProxyGotoTimeoutMs (issues #130/#179)', () => {
  const envWith = (value?: string): NodeJS.ProcessEnv =>
    value === undefined ? {} : { STORE_PROXY_GOTO_TIMEOUT_MS: value }

  it('defaults to 90000 when the env is unset', () => {
    expect(storeProxyGotoTimeoutMs({})).toBe(DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS)
    expect(storeProxyGotoTimeoutMs()).toBe(DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS)
  })

  it('a positive-integer override wins', () => {
    expect(storeProxyGotoTimeoutMs(envWith('120000'))).toBe(120_000)
    expect(storeProxyGotoTimeoutMs(envWith('60000'))).toBe(60_000)
  })

  it('garbage, a trailing unit, zero and negatives keep the shipped default', () => {
    for (const value of ['90m', 'abc', '0', '-1', '', '   ', '90.5']) {
      expect(storeProxyGotoTimeoutMs(envWith(value))).toBe(DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS)
    }
  })
})
