// Embedding task tests: batch size 100, input order preserved into the
// prediction, top-1 cosine math, recall@1 overall and on the hard slice, and
// the guarantee that no raw vectors land in the run file. Fake client only.

import { existsSync } from 'node:fs'

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import { cosineSimilarity, type EmbeddingClient } from '../../src/match/embedding.js'
import { OpenRouterError } from '../../src/util/openrouter.js'
import {
  bestWrongEntry,
  EMBEDDING_BATCH_SIZE,
  planTexts,
  plannedBatchCount,
  runEmbedding,
  topEntry,
} from './embedding.js'
import { runFile, stableJson } from './store.js'
import { makeRepo, type EntryFixture, type ItemFixture } from './test-helpers.js'

const MODEL = 'openai/text-embedding-3-small'
const ENTRY_COUNT = 120

function oneHot(index: number, dimension: number): number[] {
  const vector = new Array<number>(dimension).fill(0)
  vector[index] = 1
  return vector
}

interface Fixture {
  root: string
  entries: EntryFixture[]
  items: ItemFixture[]
  vectors: Map<string, number[]>
  cleanup: () => void
}

function fixture(): Fixture {
  const entries: EntryFixture[] = Array.from({ length: ENTRY_COUNT }, (_, index) => ({
    id: `e${String(index).padStart(3, '0')}`,
    name: `Entry ${String(index).padStart(3, '0')}`,
  }))
  const items: ItemFixture[] = [
    { text: 'Variant zero', entryId: 'e000', hard: true },
    { text: 'Variant one', entryId: 'e001', hard: false },
  ]
  const repo = makeRepo({ entries, items })
  const vectors = new Map<string, number[]>()
  entries.forEach((entry, index) => vectors.set(entry.name, oneHot(index, ENTRY_COUNT)))
  vectors.set('Variant zero', oneHot(0, ENTRY_COUNT))
  // Deliberately wrong: the nearest entry is e005, not the labelled e001.
  vectors.set('Variant one', oneHot(5, ENTRY_COUNT))
  return { root: repo.root, entries, items, vectors, cleanup: repo.cleanup }
}

interface RecordingClient {
  client: EmbeddingClient
  inputs: string[][]
}

/** One-hot vectors per text, so the expected top-1 is unambiguous. */
function recordingClient(
  vectors: Map<string, number[]>,
  cost: number | null = 0.001
): RecordingClient {
  const inputs: string[][] = []
  return {
    inputs,
    client: {
      embed: ({ input }) => {
        inputs.push([...input])
        return Effect.succeed({
          vectors: input.map((text) => [...vectors.get(text)!]),
          model: MODEL,
          usage: { promptTokens: 100, completionTokens: 0, cost },
        })
      },
    },
  }
}

/** 2 items + 120 entries = 122 distinct texts, so the batches are 100 + 22. */
function assertBatches(run: Awaited<ReturnType<typeof runEmbedding>>): void {
  expect(run.batches.map((batch) => batch.texts)).toEqual([100, 22])
  expect(run.batches.map((batch) => batch.index)).toEqual([0, 1])
}

describe('batch planning', () => {
  it('dedupes texts in first-seen order and sizes batches at 100', () => {
    expect(planTexts(['A', 'B', 'A'], ['C', 'B', 'D'])).toEqual(['A', 'B', 'C', 'D'])
    expect(plannedBatchCount(1)).toBe(1)
    expect(plannedBatchCount(100)).toBe(1)
    expect(plannedBatchCount(101)).toBe(2)
    expect(EMBEDDING_BATCH_SIZE).toBe(100)
  })
})

describe('topEntry', () => {
  it('picks the highest cosine and breaks ties by sample order', () => {
    const entries = [
      { id: 'first', name: 'First' },
      { id: 'second', name: 'Second' },
    ]
    const vectors = new Map<string, number[]>([
      ['first', [1, 0]],
      ['second', [1, 0]],
    ])
    expect(topEntry([1, 0], entries, vectors)).toEqual({ entryId: 'first', similarity: 1 })
    expect(topEntry([0, 1], entries, vectors).similarity).toBe(0)
  })
})

describe('bestWrongEntry', () => {
  it('takes the best entry whose name differs from the true entry', () => {
    const entries = [
      { id: 'true', name: 'Indomie Goreng' },
      { id: 'close', name: 'Indomie Goreng Jumbo' },
      { id: 'far', name: 'Ultra Milk' },
    ]
    const vectors = new Map<string, number[]>([
      ['true', [1, 0]],
      ['close', [2, 0.5]],
      ['far', [0, 1]],
    ])
    const wrong = bestWrongEntry([1, 0], entries[0]!, entries, vectors)
    expect(wrong).toEqual({ entryId: 'close', similarity: cosineSimilarity([1, 0], [2, 0.5]) })
  })

  it('ignores a duplicate canonical name — the same product under another id', () => {
    const entries = [
      { id: 'true', name: 'AQUVIVA Air Mineral' },
      { id: 'duplicate-name', name: 'AQUVIVA Air Mineral' },
      { id: 'other', name: 'Ultra Milk' },
    ]
    const vectors = new Map<string, number[]>([
      ['true', [1, 0]],
      ['duplicate-name', [1, 0]],
      ['other', [0, 1]],
    ])
    // The duplicate scores 1.0 but is the same name; it cannot discriminate.
    expect(bestWrongEntry([1, 0], entries[0]!, entries, vectors)).toEqual({
      entryId: 'other',
      similarity: 0,
    })
  })

  it('returns null when the entry set has no other name', () => {
    const entries = [{ id: 'only', name: 'Only Product' }]
    const vectors = new Map<string, number[]>([['only', [1, 0]]])
    expect(bestWrongEntry([1, 0], entries[0]!, entries, vectors)).toBeNull()
  })
})

describe('runEmbedding', () => {
  it('embeds items + entries in batches of 100, preserving input order', async () => {
    const repo = fixture()
    try {
      const fake = recordingClient(repo.vectors)
      let tick = 0
      const run = await runEmbedding({
        root: repo.root,
        model: MODEL,
        client: fake.client,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        clock: () => (tick += 7),
      })

      assertBatches(run)
      expect(fake.inputs.flat()).toEqual(
        planTexts(
          repo.items.map((item) => item.text),
          repo.entries.map((entry) => entry.name)
        )
      )

      expect(run.items).toEqual([
        {
          id: 'v001',
          entryId: 'e000',
          predictedEntryId: 'e000',
          top1Similarity: 1,
          trueSimilarity: 1,
          runnerUpSimilarity: 0,
          correct: true,
        },
        {
          id: 'v002',
          entryId: 'e001',
          predictedEntryId: 'e005',
          top1Similarity: 1,
          trueSimilarity: 0,
          runnerUpSimilarity: 1,
          correct: false,
        },
      ])
      expect(run.totals.batches).toBe(2)
      expect(run.totals.items).toBe(2)
      expect(run.totals.correct).toBe(1)
      expect(run.totals.recallAt1).toBe(0.5)
      expect(run.totals.hardItems).toBe(1)
      expect(run.totals.hardCorrect).toBe(1)
      expect(run.totals.hardRecallAt1).toBe(1)
      expect(run.totals.entries).toBe(ENTRY_COUNT)
      expect(run.totals.texts).toBe(122)
      expect(run.totals.usage.cost).toBeCloseTo(0.002, 12)
      expect(run.totals.usage.costMissing).toBe(0)
      expect(run.totals.latencyMs).toEqual({ p50: 7, max: 7 })
      expect(run.batchSize).toBe(100)

      // No raw vectors in the file: only predictions, similarities and usage.
      const text = stableJson(run)
      expect(text).not.toContain('"vectors"')
      expect(text).not.toContain('"vector"')
      expect(run.items.every((item) => !('vector' in item))).toBe(true)
    } finally {
      repo.cleanup()
    }
  })

  it('counts a null usage.cost as unpriced instead of inventing zero', async () => {
    const repo = fixture()
    try {
      const fake = recordingClient(repo.vectors, null)
      const run = await runEmbedding({
        root: repo.root,
        model: MODEL,
        client: fake.client,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        clock: () => 0,
      })
      expect(run.totals.usage.cost).toBe(0)
      expect(run.totals.usage.costMissing).toBe(2)
    } finally {
      repo.cleanup()
    }
  })

  it('aborts without writing a run file when a batch fails', async () => {
    const repo = fixture()
    try {
      let calls = 0
      const client: EmbeddingClient = {
        embed: () => {
          calls += 1
          if (calls === 2) {
            return Effect.fail(
              new OpenRouterError({
                message: 'HTTP 429: rate limited',
                status: 429,
                retryable: true,
              })
            )
          }
          return Effect.succeed({
            vectors: Array.from({ length: 100 }, () => [1, 0]),
            model: MODEL,
            usage: { promptTokens: 1, completionTokens: 0, cost: 0.001 },
          })
        },
      }
      await expect(
        runEmbedding({
          root: repo.root,
          model: MODEL,
          client,
          now: () => new Date('2026-01-01T00:00:00.000Z'),
          clock: () => 0,
        })
      ).rejects.toThrow(/batch 2\/2 failed/)
      expect(existsSync(runFile(repo.root, 'embedding', MODEL))).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses vectors whose dimensions change inside a run', async () => {
    const repo = fixture()
    try {
      let calls = 0
      const client: EmbeddingClient = {
        embed: ({ input }) => {
          calls += 1
          return Effect.succeed({
            vectors: input.map((_, index) => (calls === 2 && index === 0 ? [1, 0] : [1, 0, 0])),
            model: MODEL,
            usage: { promptTokens: 1, completionTokens: 0, cost: 0.001 },
          })
        },
      }
      await expect(
        runEmbedding({
          root: repo.root,
          model: MODEL,
          client,
          now: () => new Date('2026-01-01T00:00:00.000Z'),
          clock: () => 0,
        })
      ).rejects.toThrow(/vector dimensions changed/)
    } finally {
      repo.cleanup()
    }
  })
})
