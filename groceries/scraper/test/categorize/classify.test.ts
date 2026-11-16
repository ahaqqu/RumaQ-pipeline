// The categorizer (classifyItems) — decision-model primary over the name-hash cache,
// rules fallback, and the low-confidence / rules↔model-disagreement guard
// (issue #373 checklist items 1/6/7). the decision model is always a stub here.

import { describe, expect, it } from 'vite-plus/test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { Effect } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'
import { emptyCache, loadCategoryCache, nameHash } from '../../src/categorize/cache.js'
import {
  CLASSIFY_CONCURRENCY_DEFAULT,
  CLASSIFY_CONCURRENCY_MAX,
  classifyItems,
  resolveClassifyConcurrency,
  TAXONOMY_BREAKER_THRESHOLD,
  TAXONOMY_LOW_CONFIDENCE,
  type ClassifyItem,
} from '../../src/categorize/classify.js'
import { createDecisionClient, type DecisionClient } from '../../src/categorize/decision.js'
import type { OpenRouterUsage } from '../../src/util/openrouter.js'

/** Per-name usage a stub replies with, so a test can watch cost accounting. */
const STUB_USAGE: OpenRouterUsage = { promptTokens: 348, completionTokens: 40, cost: 0.000014616 }

function decisionStub(
  answers: Record<string, { choice: string; confidence: number } | 'FAIL'>,
  /**
   * Issue #537: the usage a stub replies with (success AND the failure it
   * raises), so a test can prove the classifier reports the spend of a call
   * whose answer it could not use.
   */
  usage: OpenRouterUsage = STUB_USAGE
) {
  const calls: string[] = []
  const client: DecisionClient = {
    classify(name) {
      calls.push(name)
      const answer = answers[name]
      if (answer === 'FAIL' || answer === undefined) {
        return Effect.fail({ _tag: 'DecisionError', message: 'stub failure', usage } as never)
      }
      return Effect.succeed({ choice: answer.choice, confidence: answer.confidence, usage })
    },
  }
  return { client, calls }
}

/**
 * A stub whose every call takes `latencyMs`, recording how many were in flight
 * at once. The latency is what makes the bounded pool observable: a serial pass
 * never exceeds one in-flight call, and the wall clock is `names × latency`.
 */
function latencyStub(
  latencyMs: number | ((name: string) => number),
  answers: Record<string, { choice: string; confidence: number }> = {}
) {
  const calls: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const client: DecisionClient = {
    classify(name) {
      calls.push(name)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return Effect.gen(function* () {
        yield* Effect.sleep(typeof latencyMs === 'number' ? latencyMs : latencyMs(name))
        inFlight--
        const answer = answers[name]
        if (answer === undefined) {
          return yield* Effect.fail({ _tag: 'DecisionError', message: 'stub failure' } as never)
        }
        return { ...answer, usage: STUB_USAGE }
      }) as Effect.Effect<{ choice: string; confidence: number; usage: OpenRouterUsage }, never>
    },
  }
  return {
    client,
    calls,
    maxInFlight: () => maxInFlight,
  }
}

function item(name: string, storeSlug = 'superindo'): ClassifyItem {
  return {
    product: {
      name,
      brand: null,
      unit: null,
      price: 10000,
      memberPrice: null,
      originalPrice: null,
      promo: null,
      period: null,
      ocrRawPrice: '10.000',
      imageSource: 'promo.jpg',
    },
    storeSlug,
    itemBrochureUrl: '/api/brochures/superindo/20261101/p.jpg',
    itemSourceUrl: 'https://www.superindo.co.id/promosi/',
    productKey: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}----`,
  }
}

describe('classifyItems (#373)', () => {
  it('the decision model answers first; the cache answers on the second run with zero calls', async () => {
    const dir = await tempStateDir('rumaq-classify')
    const cacheFile = path.join(dir, 'category-cache.json')
    const first = decisionStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })

    const run1 = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: first.client,
        cache: emptyCache('v0.2'),
        cacheFile,
      })
    )
    expect(run1.byName.get('Beras Ramos 5kg')).toMatchObject({
      category: 'beras',
      confidence: 1,
      source: 'model',
      flagged: null,
    })
    expect(first.calls).toEqual(['Beras Ramos 5kg'])
    expect(run1.stats).toMatchObject({ classified: 1, cacheHits: 0 })

    // Second run loads the persisted cache: same answer, ZERO decision calls.
    const loaded = await Effect.runPromise(loadCategoryCache(cacheFile, 'v0.2'))
    const second = decisionStub({})
    const run2 = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: second.client,
        cache: loaded,
        cacheFile,
      })
    )
    expect(run2.byName.get('Beras Ramos 5kg')).toMatchObject({ category: 'beras', source: 'cache' })
    expect(second.calls).toEqual([])
    expect(run2.stats).toMatchObject({ classified: 1, cacheHits: 1 })
  })

  // Issue #537: the classifier is the stage whose spend used to be metered
  // nowhere. Every billable reply is reported through `onUsage` — a usable
  // answer, an out-of-domain answer, and a call that FAILED after billing —
  // while a cache hit (no call) reports nothing.
  it('reports the spend of every billable decision call through onUsage (issue #537)', async () => {
    const dir = await tempStateDir('rumaq-classify')
    const cacheFile = path.join(dir, 'category-cache.json')
    const stub = decisionStub({
      'Beras Ramos 5kg': { choice: 'beras', confidence: 1 },
      'Barang Aneh XYZ': { choice: 'lainnya', confidence: 0.4 },
    })
    const reported: OpenRouterUsage[] = []
    await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg'), item('Barang Aneh XYZ')], {
        decision: stub.client,
        cache: emptyCache('v0.2'),
        cacheFile,
        onUsage: (usage) => reported.push(usage),
      })
    )
    expect(stub.calls).toHaveLength(2)
    expect(reported).toEqual([STUB_USAGE, STUB_USAGE])
  })

  it('reports the spend of a decision call that failed after billing (issue #537)', async () => {
    const dir = await tempStateDir('rumaq-classify')
    const cacheFile = path.join(dir, 'category-cache.json')
    // The stub raises DecisionError with usage attached: the provider charged
    // for a reply the classifier could not use. The run must still record it.
    const stub = decisionStub({ 'Gula Pasir': 'FAIL' })
    const reported: OpenRouterUsage[] = []
    const outcome = await Effect.runPromise(
      classifyItems([item('Gula Pasir')], {
        decision: stub.client,
        cache: emptyCache('v0.2'),
        cacheFile,
        onUsage: (usage) => reported.push(usage),
      })
    )
    expect(reported).toEqual([STUB_USAGE])
    // The spend never changes the outcome: rules still answer.
    expect(outcome.byName.get('Gula Pasir')).toMatchObject({ source: 'rules' })
  })

  it('reports nothing for a cache hit — no call, no spend (issue #537)', async () => {
    const dir = await tempStateDir('rumaq-classify')
    const cacheFile = path.join(dir, 'category-cache.json')
    const first = decisionStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })
    await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: first.client,
        cache: emptyCache('v0.2'),
        cacheFile,
      })
    )
    const loaded = await Effect.runPromise(loadCategoryCache(cacheFile, 'v0.2'))
    const second = decisionStub({})
    const reported: OpenRouterUsage[] = []
    await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: second.client,
        cache: loaded,
        cacheFile,
        onUsage: (usage) => reported.push(usage),
      })
    )
    expect(second.calls).toEqual([])
    expect(reported).toEqual([])
  })

  it('a rules-sourced cache entry upgrades to the decision model when it is reachable', async () => {
    const dir = await tempStateDir('rumaq-classify')
    const cacheFile = path.join(dir, 'category-cache.json')
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Tepung Terigu 1kg')] = {
      category: 'tepung-bahan-kue',
      taxoVersion: 'v0.2',
      confidence: null,
      source: 'rules',
    }
    const decision = decisionStub({
      'Tepung Terigu 1kg': { choice: 'tepung-bahan-kue', confidence: 0.98 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Tepung Terigu 1kg')], {
        decision: decision.client,
        cache,
        cacheFile,
      })
    )
    expect(decision.calls).toEqual(['Tepung Terigu 1kg'])
    expect(outcome.byName.get('Tepung Terigu 1kg')).toMatchObject({ source: 'model' })
  })

  it('a decision-model failure degrades to the rules head; a no-hit name stays null and never throws', async () => {
    const failing = decisionStub({ 'Beras Ramos 5kg': 'FAIL', 'ZZZX Gadget Pro': 'FAIL' })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg'), item('ZZZX Gadget Pro')], {
        decision: failing.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(outcome.byName.get('Beras Ramos 5kg')).toMatchObject({
      category: 'beras',
      confidence: null,
      source: 'rules',
    })
    expect(outcome.byName.get('ZZZX Gadget Pro')).toMatchObject({ category: null, source: 'rules' })
    expect(outcome.stats.fallbackRules).toBe(2)
    expect(outcome.flags).toEqual([])
  })

  it('a failing decision client answers offline from the rules head', async () => {
    const decision = decisionStub({})
    const outcome = await Effect.runPromise(
      classifyItems([item('Indomie Goreng 85g')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(decision.calls).toEqual(['Indomie Goreng 85g'])
    expect(outcome.byName.get('Indomie Goreng 85g')).toMatchObject({
      category: 'mi-instan-pasta',
      source: 'rules',
    })
  })

  it('bounds an outage: stops calling the decision model after consecutive failures', async () => {
    const names = Array.from(
      { length: TAXONOMY_BREAKER_THRESHOLD + 2 },
      (_, i) => `Unknown Thing ${i}`
    )
    const decision = decisionStub({}) // every name fails
    const logs: string[] = []
    const outcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: decision.client,
          cache: emptyCache('v0.2'),
          cacheFile: null,
          // Serial so the exact streak bound is the assertion; the concurrent
          // bound is pinned separately below.
          concurrency: 1,
          log: (message) => logs.push(message),
        }
      )
    )
    // Only the threshold's worth of calls is paid; the rest never touch it.
    expect(decision.calls).toHaveLength(TAXONOMY_BREAKER_THRESHOLD)
    // Every name still gets an answer (null when the rules head has no hit).
    for (const name of names) expect(outcome.byName.has(name)).toBe(true)
    expect(outcome.stats.fallbackRules).toBe(names.length)
    expect(logs).toContain(
      `[taxonomy] decision calls failed ${TAXONOMY_BREAKER_THRESHOLD} times in a row — the rules head answers the rest of this run`
    )
  })

  it('a successful answer resets the outage counter', async () => {
    // Two failures, a success, then five more failures: only the SECOND
    // streak may trip the breaker (8 calls), not the cumulative count.
    const names = Array.from({ length: 9 }, (_, i) => `Streak Thing ${i}`)
    const decision = decisionStub({ 'Streak Thing 2': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: decision.client,
          cache: emptyCache('v0.2'),
          cacheFile: null,
          concurrency: 1,
        }
      )
    )
    expect(decision.calls).toEqual(names.slice(0, 8))
    expect(decision.calls).not.toContain('Streak Thing 8')
    expect(outcome.stats.fallbackRules).toBe(8)
  })

  it('a cache hit keeps the review flag: doubtful answers stay flagged every run', async () => {
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Onigiri Aneh XYZ')] = {
      category: 'makanan-siap-saji',
      taxoVersion: 'v0.2',
      confidence: 0.25,
      source: 'model',
    }
    cache.entries[nameHash('Susu Dancow Full Cream 800gr')] = {
      category: 'susu-uht',
      taxoVersion: 'v0.2',
      confidence: 0.9,
      source: 'model',
    }
    const decision = decisionStub({})
    const outcome = await Effect.runPromise(
      classifyItems([item('Onigiri Aneh XYZ'), item('Susu Dancow Full Cream 800gr')], {
        decision: decision.client,
        cache,
        cacheFile: null,
      })
    )
    // Zero calls, but the cached answers are still audited like fresh ones.
    expect(decision.calls).toEqual([])
    expect(outcome.stats).toMatchObject({ cacheHits: 2, lowConfidence: 1, disagreements: 1 })
    expect(outcome.flags.map((flag) => flag.kind).sort()).toEqual([
      'disagreement',
      'low_confidence',
    ])
  })

  it('low-confidence the decision model answers publish but flag to the review queue (self-pair, reason taxonomy)', async () => {
    const decision = decisionStub({
      'Onigiri Aneh XYZ': { choice: 'makanan-siap-saji', confidence: 0.25 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Onigiri Aneh XYZ')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(outcome.stats.lowConfidence).toBe(1)
    expect(outcome.flags).toHaveLength(1)
    const record = outcome.flags[0]!.record
    expect(record.reason).toBe('taxonomy')
    expect(record.matchMethod).toBe('ai')
    expect(record.confidence).toBe(0.25)
    // Self-pair: the classification flag references the same product.
    expect(record.entryProductKey).toBe(record.itemProductKey)
    expect(record.itemName).toBe('Onigiri Aneh XYZ')
    expect(record.itemStore).toBe('superindo')
    expect(record.itemBrochureUrl).toBe('/api/brochures/superindo/20261101/p.jpg')
    // Issue #626 part 2: the flag context rides on the pair itself, not just
    // the status.json wrapper — and a rules-AGREED answer still flags
    // low-confidence with a non-null rulesCategory (kind is the authority;
    // rulesCategory's presence never implies disagreement).
    expect(record.kind).toBe('low_confidence')
    expect(record.rulesCategory).toBe('makanan-siap-saji')
    expect(TAXONOMY_LOW_CONFIDENCE).toBe(0.5)
  })

  it('a rules↔model disagreement flags without suppressing the decision model answer', async () => {
    const decision = decisionStub({
      // the model says susu-uht; the sealed head says susu-formula (dancow).
      'Susu Dancow Full Cream 800gr': { choice: 'susu-uht', confidence: 0.9 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Susu Dancow Full Cream 800gr')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    const classification = outcome.byName.get('Susu Dancow Full Cream 800gr')
    expect(classification).toMatchObject({ category: 'susu-uht', flagged: 'disagreement' })
    expect(outcome.stats.disagreements).toBe(1)
    expect(outcome.flags[0]!.kind).toBe('disagreement')
    expect(outcome.flags[0]!.rulesCategory).toBe('susu-formula')
    expect(outcome.flags[0]!.record.confidence).toBe(0.9)
    // The pair carries the same context as the wrapper (issue #626 part 2).
    expect(outcome.flags[0]!.record.kind).toBe('disagreement')
    expect(outcome.flags[0]!.record.rulesCategory).toBe('susu-formula')
  })

  it('a flag whose rules answer is null carries rulesCategory: null on the pair (issue #626 part 2)', async () => {
    // The rules head has no answer for this name (it falls through every
    // sealed bucket), so the pair's rulesCategory is null — nullish in the
    // contract, where null and absent both parse. kind stays the authority.
    const decision = decisionStub({
      'Zzq Barang Aneh 123': { choice: 'makanan-siap-saji', confidence: 0.2 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Zzq Barang Aneh 123')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(outcome.stats.lowConfidence).toBe(1)
    const flag = outcome.flags[0]!
    expect(flag.kind).toBe('low_confidence')
    expect(flag.record.kind).toBe('low_confidence')
    expect(flag.rulesCategory).toBeNull()
    expect(flag.record.rulesCategory).toBeNull()
  })

  it('an agreeing high-confidence answer flags nothing', async () => {
    const decision = decisionStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(outcome.stats).toMatchObject({
      classified: 1,
      cacheHits: 0,
      fallbackRules: 0,
      lowConfidence: 0,
      disagreements: 0,
    })
    // No pair at all — kind/rulesCategory never ride a non-flagged pair
    // (issue #626 part 2: only taxonomy flags carry the context).
    expect(outcome.flags).toEqual([])
  })

  it('the same name in two stores classifies once but counts per store', async () => {
    const decision = decisionStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg', 'superindo'), item('Beras Ramos 5kg', 'lotte-mart')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(decision.calls).toEqual(['Beras Ramos 5kg'])
    // Per-store view: each store sees the name classified once.
    const { storeTaxonomy } = await import('../../src/categorize/classify.js')
    const superindo = storeTaxonomy([item('Beras Ramos 5kg', 'superindo')], outcome.byName)
    expect(superindo).toEqual({
      taxoVersion: 'v0.4',
      classified: 1,
      cacheHits: 0,
      fallbackRules: 0,
      lowConfidence: 0,
      disagreements: 0,
    })
    // A store with no items carries no taxonomy object.
    expect(storeTaxonomy([], outcome.byName)).toBeUndefined()
  })
})

// The cold-pass cost (issue #373's taxonomy bump wipes category-cache.json, so
// the next run re-decides every distinct name): on 2026-11-09 the production
// catalogue measured 1,500 distinct names at ~0.85 s per serial decision call,
// ≈21 minutes of the run. These tests pin the bounded pool that fixes it —
// without changing a single answer — and the breaker that must keep bounding a
// dead endpoint across workers rather than per worker.
describe('classifyItems — bounded name pass (concurrency)', () => {
  it('defaults to 4 in-flight calls and clamps an explicit/env value to 1..8', () => {
    expect(CLASSIFY_CONCURRENCY_DEFAULT).toBe(4)
    expect(CLASSIFY_CONCURRENCY_MAX).toBe(8)
    expect(resolveClassifyConcurrency()).toBe(4)
    expect(resolveClassifyConcurrency(1)).toBe(1)
    expect(resolveClassifyConcurrency(4)).toBe(4)
    expect(resolveClassifyConcurrency(99)).toBe(8)
    expect(resolveClassifyConcurrency(0)).toBe(1)
    expect(resolveClassifyConcurrency(-3)).toBe(1)
    expect(resolveClassifyConcurrency(Number.NaN)).toBe(4)

    // The env var is the production knob (systemd EnvironmentFile); a typo
    // means "default", never "serialize" or "unbounded".
    const previous = process.env.CLASSIFY_CONCURRENCY
    try {
      process.env.CLASSIFY_CONCURRENCY = '6'
      expect(resolveClassifyConcurrency()).toBe(6)
      process.env.CLASSIFY_CONCURRENCY = '99'
      expect(resolveClassifyConcurrency()).toBe(8)
      process.env.CLASSIFY_CONCURRENCY = '0'
      expect(resolveClassifyConcurrency()).toBe(1)
      process.env.CLASSIFY_CONCURRENCY = ''
      expect(resolveClassifyConcurrency()).toBe(4)
      process.env.CLASSIFY_CONCURRENCY = 'four'
      expect(resolveClassifyConcurrency()).toBe(4)
    } finally {
      if (previous === undefined) delete process.env.CLASSIFY_CONCURRENCY
      else process.env.CLASSIFY_CONCURRENCY = previous
    }
  })

  it('overlaps calls (wall time scales with concurrency) and answers exactly like the serial path', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `Latency Thing ${i}`)
    const answers = Object.fromEntries(
      names.map((name, i) => [name, { choice: 'snack', confidence: 0.9 - i * 0.01 }])
    )
    const latencyMs = 25

    const serial = latencyStub(latencyMs, answers)
    const serialStart = performance.now()
    const serialOutcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: serial.client,
          cache: emptyCache('v0.4'),
          cacheFile: null,
          concurrency: 1,
        }
      )
    )
    const serialMs = performance.now() - serialStart

    const bounded = latencyStub(latencyMs, answers)
    const boundedStart = performance.now()
    const boundedOutcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: bounded.client,
          cache: emptyCache('v0.4'),
          cacheFile: null,
          concurrency: 4,
        }
      )
    )
    const boundedMs = performance.now() - boundedStart

    // One call per distinct name either way — the pool changes the schedule,
    // never the number of decisions.
    expect(serial.calls).toHaveLength(names.length)
    expect([...bounded.calls].sort()).toEqual([...serial.calls].sort())
    expect(bounded.maxInFlight()).toBe(4)
    expect(serial.maxInFlight()).toBe(1)

    // Identical answers, flags and counters: `byName` is keyed by name and the
    // second pass walks first-seen order, so the fast path cannot reorder them.
    expect([...boundedOutcome.byName.entries()]).toEqual([...serialOutcome.byName.entries()])
    expect(boundedOutcome.stats).toEqual(serialOutcome.stats)
    expect(boundedOutcome.flags).toEqual(serialOutcome.flags)
    expect(Object.entries(boundedOutcome.cache.entries)).toEqual(
      Object.entries(serialOutcome.cache.entries)
    )

    // 8 calls × 25 ms: ~200 ms serial vs ~50 ms at 4 in flight. The margin is
    // wide enough for a loaded CI box; the deterministic proof is maxInFlight.
    expect(serialMs).toBeGreaterThanOrEqual(latencyMs * names.length * 0.9)
    expect(boundedMs).toBeLessThan(serialMs * 0.7)
  })

  it('writes the same cache bytes whatever order the calls finish in', async () => {
    const names = ['Slow Thing A', 'Slow Thing B', 'Slow Thing C', 'Slow Thing D']
    const answers = Object.fromEntries(
      names.map((name) => [name, { choice: 'snack', confidence: 0.9 }])
    )
    const dir = await tempStateDir('rumaq-classify')
    // Same names and answers, opposite completion orders: concurrency 1 with a
    // uniform latency writes A,B,C,D; concurrency 1 on the reversed list writes
    // D,C,B,A. The saved file must not care.
    const forward = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          // A finishes first, D last: the serial completion order.
          decision: latencyStub((name) => names.indexOf(name) * 4, answers).client,
          cache: emptyCache('v0.4'),
          cacheFile: path.join(dir, 'forward.json'),
          concurrency: 4,
        }
      )
    )
    const reverse = await Effect.runPromise(
      classifyItems(
        [...names].reverse().map((name) => item(name)),
        {
          // Dispatch order D,C,B,A but the completion order is A,D,C,B — the
          // opposite of the dispatch order the first run recorded.
          decision: latencyStub((name) => (names.length - names.indexOf(name)) * 4, answers).client,
          cache: emptyCache('v0.4'),
          cacheFile: path.join(dir, 'reverse.json'),
          concurrency: 4,
        }
      )
    )
    const forwardText = await readFile(path.join(dir, 'forward.json'), 'utf8')
    const reverseText = await readFile(path.join(dir, 'reverse.json'), 'utf8')
    expect(reverseText).toBe(forwardText)
    // Sorted hash keys, and each entry's fields in a fixed order.
    const keys = Object.keys(JSON.parse(forwardText).entries)
    expect(keys).toEqual([...keys].sort())
    expect(Object.keys(JSON.parse(forwardText).entries[keys[0]!])).toEqual([
      'category',
      'taxoVersion',
      'confidence',
      'source',
    ])
    expect(forward.cacheSaveFailed).toBe(false)
    expect(reverse.cacheSaveFailed).toBe(false)
  })

  it('the breaker counts failures across workers and stops the pass', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Down Thing ${i}`)
    const decision = decisionStub({}) // every call fails
    const logs: string[] = []
    const outcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: decision.client,
          cache: emptyCache('v0.4'),
          cacheFile: null,
          concurrency: 4,
          log: (message) => logs.push(message),
        }
      )
    )
    // A shared counter trips on the 5th consecutive failure; the calls already
    // in flight when it trips are the only overshoot (≤ concurrency − 1).
    expect(decision.calls.length).toBeGreaterThanOrEqual(TAXONOMY_BREAKER_THRESHOLD)
    expect(decision.calls.length).toBeLessThanOrEqual(TAXONOMY_BREAKER_THRESHOLD + 4 - 1)
    // The rest of the run still answers — from the rules head — and no name is
    // lost to the trip.
    for (const name of names) expect(outcome.byName.has(name)).toBe(true)
    expect(outcome.stats.fallbackRules).toBe(names.length)
    // One operator line, not one per worker.
    expect(logs.filter((line) => line.includes('the rules head answers the rest'))).toHaveLength(1)
  })

  it('a dead endpoint with no concurrency override is still bounded by the default', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Down Default ${i}`)
    const decision = decisionStub({})
    await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          decision: decision.client,
          cache: emptyCache('v0.4'),
          cacheFile: null,
          log: () => {},
        }
      )
    )
    expect(decision.calls.length).toBeLessThanOrEqual(
      TAXONOMY_BREAKER_THRESHOLD + CLASSIFY_CONCURRENCY_DEFAULT - 1
    )
    expect(decision.calls.length).toBeLessThan(names.length)
  })
})

// The production client constructor stays exercised (shape only — no
// network): the injected-stub tests above carry the behavior.
describe('createDecisionClient default wiring', () => {
  it('constructs a client whose classify returns an Effect', async () => {
    const client = createDecisionClient({
      apiKey: 'test',
      fetch: (async () => new Response(null)) as never,
    })
    expect(typeof client.classify).toBe('function')
  })
})

describe('classifyItems — sealed-domain guard (thermos A2, #373)', () => {
  it('an out-of-bucket model choice is not an answer: the rules head decides', async () => {
    const decision = decisionStub({
      'Beras Ramos 5kg': { choice: 'bukan-bucket', confidence: 0.99 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
        log: () => {},
      })
    )
    // the model was called, but its non-sealed choice never rides: the rules head
    // answers instead (a guessed bucket is worse than none).
    expect(decision.calls).toEqual(['Beras Ramos 5kg'])
    expect(outcome.byName.get('Beras Ramos 5kg')).toMatchObject({
      category: 'beras',
      source: 'rules',
      confidence: null,
    })
    expect(outcome.stats.fallbackRules).toBe(1)
    // The cache holds the rules answer — not the out-of-domain choice.
    expect(Object.values(outcome.cache.entries)).toEqual([
      { category: 'beras', taxoVersion: 'v0.4', confidence: null, source: 'rules' },
    ])
  })

  it('an out-of-bucket choice for a rules-null name stays null (never a guessed bucket)', async () => {
    const decision = decisionStub({
      'ZZZX Gadget Pro': { choice: 'garbage-slug', confidence: 0.9 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('ZZZX Gadget Pro')], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
        log: () => {},
      })
    )
    expect(outcome.byName.get('ZZZX Gadget Pro')).toMatchObject({ category: null, source: 'rules' })
    // Nothing cached — a re-run retries the model once the classifier behaves.
    expect(Object.keys(outcome.cache.entries)).toEqual([])
  })

  it('freezes the flag-time entry evidence on the self-pair (RC3)', async () => {
    // Issue #142's RC3 rider (RumaQ #697): a taxonomy flag is a self-pair, so
    // the entry evidence IS this item's own sighting — the observation the
    // frozen entry price came from.
    const decision = decisionStub({
      'Onigiri Aneh XYZ': { choice: 'makanan-siap-saji', confidence: 0.25 },
    })
    const outcome = await Effect.runPromise(
      classifyItems(
        [
          {
            ...item('Onigiri Aneh XYZ'),
            observedAt: '2026-11-01',
          },
        ],
        { decision: decision.client, cache: emptyCache('v0.2'), cacheFile: null }
      )
    )
    expect(outcome.flags).toHaveLength(1)
    const record = outcome.flags[0]!.record
    expect(record.reason).toBe('taxonomy')
    expect(record.entryBrochureUrl).toBe(record.itemBrochureUrl)
    expect(record.entryBrochureUrl).toBe('/api/brochures/superindo/20261101/p.jpg')
    expect(record.entrySourceUrl).toBe('https://www.superindo.co.id/promosi/')
    expect(record.entryObservedAt).toBe('2026-11-01')
  })

  it('clamps the pair URL evidence at the contract cap of 500 (RC3)', async () => {
    // A >500 URL would 400 the WHOLE run report at publish (the #697 pair
    // schema caps item and entry URL fields alike); truncate-or-null is the
    // hard emission requirement, pinned at exactly 500 UTF-16 units.
    const decision = decisionStub({
      'Onigiri Aneh XYZ': { choice: 'makanan-siap-saji', confidence: 0.25 },
    })
    const longBrochure = '/api/brochures/x/' + 'a'.repeat(600)
    const outcome = await Effect.runPromise(
      classifyItems(
        [
          {
            ...item('Onigiri Aneh XYZ'),
            itemBrochureUrl: longBrochure,
            observedAt: '2026-11-01',
          },
        ],
        { decision: decision.client, cache: emptyCache('v0.2'), cacheFile: null }
      )
    )
    const record = outcome.flags[0]!.record
    expect(record.itemBrochureUrl).toHaveLength(500)
    expect(record.entryBrochureUrl).toHaveLength(500)
    expect(longBrochure.startsWith(record.itemBrochureUrl!)).toBe(true)
    expect(longBrochure.startsWith(record.entryBrochureUrl!)).toBe(true)
  })

  it('a call without the sighting fields emits nullish evidence (RC3, additive-nullish)', async () => {
    // Old callers (and tests) construct ClassifyItem without observedAt; the
    // record normalizes absence to null per field so the additive-nullish
    // contract stays valid and RumaQ's live lookup remains the fallback.
    const decision = decisionStub({
      'Onigiri Aneh XYZ': { choice: 'makanan-siap-saji', confidence: 0.25 },
    })
    const bare = item('Onigiri Aneh XYZ')
    const outcome = await Effect.runPromise(
      classifyItems([{ ...bare, itemBrochureUrl: null, itemSourceUrl: null }], {
        decision: decision.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    const record = outcome.flags[0]!.record
    expect(record.itemBrochureUrl).toBeNull()
    expect(record.itemSourceUrl).toBeNull()
    expect(record.entryBrochureUrl).toBeNull()
    expect(record.entrySourceUrl).toBeNull()
    expect(record.entryObservedAt).toBeNull()
  })
})
