// The categorizer (classifyItems) — Jev primary over the name-hash cache,
// rules fallback, and the low-confidence / rules↔Jev-disagreement guard
// (issue #373 checklist items 1/6/7). Jev is always a stub here.

import { describe, expect, it } from 'vite-plus/test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Effect } from 'effect'

import { emptyCache, loadCategoryCache, nameHash } from '../../src/categorize/cache.js'
import {
  classifyItems,
  TAXONOMY_BREAKER_THRESHOLD,
  TAXONOMY_LOW_CONFIDENCE,
  type ClassifyItem,
} from '../../src/categorize/classify.js'
import { createJevClient, type JevClient } from '../../src/categorize/jev.js'

function jevStub(answers: Record<string, { choice: string; confidence: number } | 'FAIL'>) {
  const calls: string[] = []
  const client: JevClient = {
    classify(name) {
      calls.push(name)
      const answer = answers[name]
      if (answer === 'FAIL' || answer === undefined) {
        return Effect.fail({ _tag: 'JevError', message: 'stub failure' } as never)
      }
      return Effect.succeed({ choice: answer.choice, confidence: answer.confidence })
    },
  }
  return { client, calls }
}

function item(name: string, storeSlug = 'superindo'): ClassifyItem {
  return {
    product: {
      name,
      brand: null,
      unit: null,
      price: 10000,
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
  it('Jev answers first; the cache answers on the second run with zero calls', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-classify-'))
    const cacheFile = path.join(dir, 'category-cache.json')
    const first = jevStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })

    const run1 = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        jev: first.client,
        cache: emptyCache('v0.2'),
        cacheFile,
      })
    )
    expect(run1.byName.get('Beras Ramos 5kg')).toMatchObject({
      category: 'beras',
      confidence: 1,
      source: 'jev',
      flagged: null,
    })
    expect(first.calls).toEqual(['Beras Ramos 5kg'])
    expect(run1.stats).toMatchObject({ classified: 1, cacheHits: 0 })

    // Second run loads the persisted cache: same answer, ZERO Jev calls.
    const loaded = await Effect.runPromise(loadCategoryCache(cacheFile, 'v0.2'))
    const second = jevStub({})
    const run2 = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        jev: second.client,
        cache: loaded,
        cacheFile,
      })
    )
    expect(run2.byName.get('Beras Ramos 5kg')).toMatchObject({ category: 'beras', source: 'cache' })
    expect(second.calls).toEqual([])
    expect(run2.stats).toMatchObject({ classified: 1, cacheHits: 1 })
  })

  it('a rules-sourced cache entry upgrades to Jev when Jev is reachable', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-classify-'))
    const cacheFile = path.join(dir, 'category-cache.json')
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Tepung Terigu 1kg')] = {
      category: 'tepung-bahan-kue',
      taxoVersion: 'v0.2',
      confidence: null,
      source: 'rules',
    }
    const jev = jevStub({ 'Tepung Terigu 1kg': { choice: 'tepung-bahan-kue', confidence: 0.98 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Tepung Terigu 1kg')], {
        jev: jev.client,
        cache,
        cacheFile,
      })
    )
    expect(jev.calls).toEqual(['Tepung Terigu 1kg'])
    expect(outcome.byName.get('Tepung Terigu 1kg')).toMatchObject({ source: 'jev' })
  })

  it('a Jev failure degrades to the rules head; a no-hit name stays null and never throws', async () => {
    const failing = jevStub({ 'Beras Ramos 5kg': 'FAIL', 'ZZZX Gadget Pro': 'FAIL' })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg'), item('ZZZX Gadget Pro')], {
        jev: failing.client,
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

  it('a failing Jev client answers offline from the rules head', async () => {
    const jev = jevStub({})
    const outcome = await Effect.runPromise(
      classifyItems([item('Indomie Goreng 85g')], {
        jev: jev.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(jev.calls).toEqual(['Indomie Goreng 85g'])
    expect(outcome.byName.get('Indomie Goreng 85g')).toMatchObject({
      category: 'mi-instan-pasta',
      source: 'rules',
    })
  })

  it('bounds an outage: stops calling Jev after consecutive failures', async () => {
    const names = Array.from(
      { length: TAXONOMY_BREAKER_THRESHOLD + 2 },
      (_, i) => `Unknown Thing ${i}`
    )
    const jev = jevStub({}) // every name fails
    const logs: string[] = []
    const outcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        {
          jev: jev.client,
          cache: emptyCache('v0.2'),
          cacheFile: null,
          log: (message) => logs.push(message),
        }
      )
    )
    // Only the threshold's worth of calls is paid; the rest never touch Jev.
    expect(jev.calls).toHaveLength(TAXONOMY_BREAKER_THRESHOLD)
    // Every name still gets an answer (null when the rules head has no hit).
    for (const name of names) expect(outcome.byName.has(name)).toBe(true)
    expect(outcome.stats.fallbackRules).toBe(names.length)
    expect(logs).toContain(
      `[taxonomy] Jev failed ${TAXONOMY_BREAKER_THRESHOLD} times in a row — the rules head answers the rest of this run`
    )
  })

  it('a successful answer resets the outage counter', async () => {
    // Two failures, a success, then five more failures: only the SECOND
    // streak may trip the breaker (8 calls), not the cumulative count.
    const names = Array.from({ length: 9 }, (_, i) => `Streak Thing ${i}`)
    const jev = jevStub({ 'Streak Thing 2': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems(
        names.map((name) => item(name)),
        { jev: jev.client, cache: emptyCache('v0.2'), cacheFile: null }
      )
    )
    expect(jev.calls).toEqual(names.slice(0, 8))
    expect(jev.calls).not.toContain('Streak Thing 8')
    expect(outcome.stats.fallbackRules).toBe(8)
  })

  it('a cache hit keeps the review flag: doubtful answers stay flagged every run', async () => {
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Onigiri Aneh XYZ')] = {
      category: 'makanan-siap-saji',
      taxoVersion: 'v0.2',
      confidence: 0.25,
      source: 'jev',
    }
    cache.entries[nameHash('Susu Dancow Full Cream 800gr')] = {
      category: 'susu-uht',
      taxoVersion: 'v0.2',
      confidence: 0.9,
      source: 'jev',
    }
    const jev = jevStub({})
    const outcome = await Effect.runPromise(
      classifyItems([item('Onigiri Aneh XYZ'), item('Susu Dancow Full Cream 800gr')], {
        jev: jev.client,
        cache,
        cacheFile: null,
      })
    )
    // Zero calls, but the cached answers are still audited like fresh ones.
    expect(jev.calls).toEqual([])
    expect(outcome.stats).toMatchObject({ cacheHits: 2, lowConfidence: 1, disagreements: 1 })
    expect(outcome.flags.map((flag) => flag.kind).sort()).toEqual([
      'disagreement',
      'low_confidence',
    ])
  })

  it('low-confidence Jev answers publish but flag to the review queue (self-pair, reason taxonomy)', async () => {
    const jev = jevStub({ 'Onigiri Aneh XYZ': { choice: 'makanan-siap-saji', confidence: 0.25 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Onigiri Aneh XYZ')], {
        jev: jev.client,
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
    expect(TAXONOMY_LOW_CONFIDENCE).toBe(0.5)
  })

  it('a rules↔Jev disagreement flags without suppressing the Jev answer', async () => {
    const jev = jevStub({
      // Jev says susu-uht; the sealed head says susu-formula (dancow).
      'Susu Dancow Full Cream 800gr': { choice: 'susu-uht', confidence: 0.9 },
    })
    const outcome = await Effect.runPromise(
      classifyItems([item('Susu Dancow Full Cream 800gr')], {
        jev: jev.client,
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
  })

  it('an agreeing high-confidence answer flags nothing', async () => {
    const jev = jevStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        jev: jev.client,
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
    expect(outcome.flags).toEqual([])
  })

  it('the same name in two stores classifies once but counts per store', async () => {
    const jev = jevStub({ 'Beras Ramos 5kg': { choice: 'beras', confidence: 1 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg', 'superindo'), item('Beras Ramos 5kg', 'lotte-mart')], {
        jev: jev.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
      })
    )
    expect(jev.calls).toEqual(['Beras Ramos 5kg'])
    // Per-store view: each store sees the name classified once.
    const { storeTaxonomy } = await import('../../src/categorize/classify.js')
    const superindo = storeTaxonomy([item('Beras Ramos 5kg', 'superindo')], outcome.byName)
    expect(superindo).toEqual({
      taxoVersion: 'v0.2',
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

// The production client constructor stays exercised (shape only — no
// network): the injected-stub tests above carry the behavior.
describe('createJevClient default wiring', () => {
  it('constructs a client whose classify returns an Effect', async () => {
    const client = createJevClient({
      apiKey: 'test',
      fetch: (async () => new Response(null)) as never,
    })
    expect(typeof client.classify).toBe('function')
  })
})

describe('classifyItems — sealed-domain guard (thermos A2, #373)', () => {
  it('an out-of-bucket Jev choice is not an answer: the rules head decides', async () => {
    const jev = jevStub({ 'Beras Ramos 5kg': { choice: 'bukan-bucket', confidence: 0.99 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('Beras Ramos 5kg')], {
        jev: jev.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
        log: () => {},
      })
    )
    // Jev was called, but its non-sealed choice never rides: the rules head
    // answers instead (a guessed bucket is worse than none).
    expect(jev.calls).toEqual(['Beras Ramos 5kg'])
    expect(outcome.byName.get('Beras Ramos 5kg')).toMatchObject({
      category: 'beras',
      source: 'rules',
      confidence: null,
    })
    expect(outcome.stats.fallbackRules).toBe(1)
    // The cache holds the rules answer — not the out-of-domain choice.
    expect(Object.values(outcome.cache.entries)).toEqual([
      { category: 'beras', taxoVersion: 'v0.2', confidence: null, source: 'rules' },
    ])
  })

  it('an out-of-bucket choice for a rules-null name stays null (never a guessed bucket)', async () => {
    const jev = jevStub({ 'ZZZX Gadget Pro': { choice: 'garbage-slug', confidence: 0.9 } })
    const outcome = await Effect.runPromise(
      classifyItems([item('ZZZX Gadget Pro')], {
        jev: jev.client,
        cache: emptyCache('v0.2'),
        cacheFile: null,
        log: () => {},
      })
    )
    expect(outcome.byName.get('ZZZX Gadget Pro')).toMatchObject({ category: null, source: 'rules' })
    // Nothing cached — a re-run retries Jev once the classifier behaves.
    expect(Object.keys(outcome.cache.entries)).toEqual([])
  })
})
