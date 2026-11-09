// Shared fixtures for the benchmark test suite. Not a test file: it builds
// throwaway repos under os.tmpdir() — the entrypoint's run-scoped TMPDIR when
// the suite runs through scripts/test.sh — with the frozen-sample layout and
// run files, so every test exercises the real store/loader without touching the
// committed sample set.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  loadSamples,
  modelSlug,
  runSlug,
  sha256,
  stableJson,
  visionPagePath,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'
import type {
  EmbeddingItemRun,
  EmbeddingRun,
  EmbeddingTotals,
  Samples,
  SamplesCounts,
  SamplesVersionFile,
  Task,
  UsageRecord,
  VisionPageRun,
  VisionPageSample,
  VisionRun,
  VisionTotals,
} from './types.js'
import { emptyRejectHistogram, REJECT_REASONS, type RejectHistogram } from '../../src/ocr/parse.js'
import type { ChatReasoning } from '../../src/util/openrouter.js'
import { tempStateDirSync } from '../../test/support/temp-dir.js'

export interface PageFixture {
  id?: string
  store: string
  period: string
  filename: string
  /** Exact bytes written to the local pages dir AND the committed sample dir. */
  bytes: Uint8Array
}

export interface ItemFixture {
  text: string
  entryId: string
  hard?: boolean
}

export interface EntryFixture {
  id: string
  name: string
}

export interface RepoFixture {
  root: string
  pagesDir: string
  samples: Samples
  cleanup(): void
}

export interface MakeRepoOptions {
  pages?: PageFixture[]
  items?: ItemFixture[]
  entries?: EntryFixture[]
  version?: number
  created?: string
}

export const DEFAULT_ENTRIES: EntryFixture[] = [
  { id: 'entry-coklat', name: 'Susu UHT Coklat' },
  { id: 'entry-beras', name: 'Beras Pandan Wangi' },
  { id: 'entry-sabun', name: 'Sabun Mandi Wangi' },
]

export const DEFAULT_ITEMS: ItemFixture[] = [
  { text: 'Susu Coklat UHT', entryId: 'entry-coklat', hard: true },
  { text: 'Beras Pandan', entryId: 'entry-beras', hard: false },
]

export const DEFAULT_PAGES: PageFixture[] = [
  {
    id: 'p01',
    store: 'hypermart',
    period: '20260101',
    filename: 'page-a.jpg',
    bytes: new TextEncoder().encode('fake-jpeg-page-a'),
  },
  {
    id: 'p02',
    store: 'yogya',
    period: '20260101',
    filename: 'page-b.png',
    bytes: new TextEncoder().encode('fake-png-page-b'),
  },
]

/**
 * Create a temp repo root with a valid `benchmarks/samples` set plus the page
 * images those samples hash. The sample files are written with the same
 * serializer and hashed from the exact bytes, so `loadSamples` runs for real.
 */
export function makeRepo(options: MakeRepoOptions = {}): RepoFixture {
  const root = tempStateDirSync('rumaq-bench')
  const pagesDir = path.join(root, 'pages')
  const pages = options.pages ?? DEFAULT_PAGES
  const items = options.items ?? DEFAULT_ITEMS
  const entries = options.entries ?? DEFAULT_ENTRIES

  const version = options.version ?? 1
  const pageSamples = pages.map((page, index) => {
    // Two copies of the same bytes: the lab layout a `--pages-dir` override
    // reads, and the committed layout a default run reads.
    const labPath = path.join(pagesDir, page.store, 'images', page.period, page.filename)
    const committedPath = path.join(root, ...visionPagePath(version, page).split('/'))
    mkdirSync(path.dirname(labPath), { recursive: true })
    writeFileSync(labPath, page.bytes)
    mkdirSync(path.dirname(committedPath), { recursive: true })
    writeFileSync(committedPath, page.bytes)
    return {
      id: page.id ?? `p${String(index + 1).padStart(2, '0')}`,
      store: page.store,
      period: page.period,
      filename: page.filename,
      path: visionPagePath(version, page),
      bytes: page.bytes.byteLength,
      sha256: sha256(page.bytes),
    }
  })
  const itemSamples = items.map((item, index) => ({
    id: `v${String(index + 1).padStart(3, '0')}`,
    text: item.text,
    entryId: item.entryId,
    hard: item.hard ?? false,
  }))
  const counts: SamplesCounts = {
    visionPages: pageSamples.length,
    embeddingItems: itemSamples.length,
    embeddingHardItems: itemSamples.filter((item) => item.hard).length,
    embeddingEntries: entries.length,
  }

  const files: [keyof SamplesVersionFile['hashes'], string, unknown][] = [
    ['visionPages', 'vision-pages.json', pageSamples],
    ['embeddingItems', 'embedding-items.json', itemSamples],
    ['embeddingEntries', 'embedding-entries.json', entries],
  ]
  const hashes = {} as SamplesVersionFile['hashes']
  for (const [key, fileName, value] of files) {
    const text = stableJson(value)
    writeTextAtomic(path.join(root, 'benchmarks', 'samples', fileName), text)
    hashes[key] = `sha256:${sha256(text)}`
  }
  const versionFile: SamplesVersionFile = {
    version,
    tasks: ['vision', 'embedding'],
    hashes,
    counts,
    created: options.created ?? '2026-01-01T00:00:00.000Z',
    sources: { canonicalIndexVersion: 22, catalogEntries: counts.embeddingEntries },
  }
  writeJsonAtomic(path.join(root, 'benchmarks', 'samples', 'version.json'), versionFile)

  return {
    root,
    pagesDir,
    samples: loadSamples(root),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** Rewrite the sample set at a new version (used by the version-mismatch tests). */
export function bumpSamples(root: string, version: number): Samples {
  const versionPath = path.join(root, 'benchmarks', 'samples', 'version.json')
  const current = JSON.parse(readFileSync(versionPath, 'utf8')) as SamplesVersionFile
  const next: SamplesVersionFile = { ...current, version }
  // A version owns its page directory: move the same bytes to
  // `vision/v<n>/…`, repoint the manifest and reseal it (the path is part of
  // the hashed text). This is the README's v2 migration, not a bare renumber.
  const pagesPath = path.join(root, 'benchmarks', 'samples', 'vision-pages.json')
  const pages = JSON.parse(readFileSync(pagesPath, 'utf8')) as VisionPageSample[]
  for (const page of pages) {
    const from = path.join(root, ...page.path.split('/'))
    page.path = visionPagePath(version, page)
    const to = path.join(root, ...page.path.split('/'))
    mkdirSync(path.dirname(to), { recursive: true })
    renameSync(from, to)
  }
  const text = stableJson(pages)
  writeTextAtomic(pagesPath, text)
  next.hashes = { ...current.hashes, visionPages: `sha256:${sha256(text)}` }
  writeJsonAtomic(versionPath, next)
  return loadSamples(root)
}

export function emptyRejects(overrides: Partial<RejectHistogram> = {}): RejectHistogram {
  return { ...emptyRejectHistogram(), ...overrides }
}

export function usage(
  promptTokens = 10,
  completionTokens = 5,
  cost: number | null = 0.001
): UsageRecord {
  return { promptTokens, completionTokens, cost }
}

export function visionPage(overrides: Partial<VisionPageRun> & { id: string }): VisionPageRun {
  return {
    store: 'hypermart',
    period: '20260101',
    filename: `${overrides.id}.jpg`,
    sha256: 'a'.repeat(64),
    ok: true,
    error: null,
    parsedRows: 0,
    validRows: 0,
    validItems: [],
    invalidJson: false,
    rejects: emptyRejects(),
    usage: { promptTokens: 0, completionTokens: 0, cost: null },
    latencyMs: 100,
    ...overrides,
  }
}

export interface VisionRunInput {
  model: string
  /** Reasoning budget the fixture run records (unset = the default run). */
  reasoning?: ChatReasoning
  version?: number
  /** Defaults to 1: the pre-capture shape the committed runs use. */
  schema?: 1 | 2
  pages?: VisionPageRun[]
  totals?: Partial<VisionTotals>
  startedAt?: string
}

/** A schema-1 vision run whose totals default to zeros (tests set what they read). */
export function visionRunFixture(input: VisionRunInput): VisionRun {
  const pages = input.pages ?? [visionPage({ id: 'p01' })]
  const rejects = emptyRejects()
  for (const page of pages) {
    for (const reason of REJECT_REASONS) rejects[reason] += page.rejects[reason]
    rejects.other += page.rejects.other
  }
  return {
    schema: input.schema ?? 1,
    task: 'vision',
    model: input.model,
    modelSlug: runSlug(input.model, input.reasoning),
    samples: { version: input.version ?? 1, manifestHash: 'manifest' },
    prompt: { id: 'ocr-brochure-v1', hash: 'sha256:test' },
    generation: { temperature: 0, seed: 42 },
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
    pagesDir: '/tmp/ocr-pages',
    startedAt: input.startedAt ?? '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    pages,
    totals: {
      pages: pages.length,
      pagesOk: pages.filter((page) => page.ok).length,
      parsedRows: 0,
      validRows: pages.reduce((sum, page) => sum + page.validItems.length, 0),
      invalidJson: pages.filter((page) => page.invalidJson).length,
      bannerRows: rejects.banner_like,
      rejects,
      usage: { promptTokens: 0, completionTokens: 0, cost: 0, costMissing: 0 },
      latencyMs: { p50: 100, max: 100 },
      ...input.totals,
    },
  }
}

export interface EmbeddingRunInput {
  model: string
  version?: number
  items?: EmbeddingItemRun[]
  totals?: Partial<EmbeddingTotals>
}

/** A schema-1 embedding run with recall derived from the items unless overridden. */
export function embeddingRunFixture(input: EmbeddingRunInput): EmbeddingRun {
  const items = input.items ?? [
    {
      id: 'v001',
      entryId: 'entry-coklat',
      predictedEntryId: 'entry-coklat',
      top1Similarity: 0.9,
      trueSimilarity: 0.9,
      runnerUpSimilarity: 0.4,
      correct: true,
    },
    {
      id: 'v002',
      entryId: 'entry-beras',
      predictedEntryId: 'entry-sabun',
      top1Similarity: 0.4,
      trueSimilarity: 0.2,
      runnerUpSimilarity: 0.4,
      correct: false,
    },
  ]
  const correct = items.filter((item) => item.correct).length
  const batches = [
    {
      index: 0,
      texts: 5,
      usage: { promptTokens: 10, completionTokens: 0, cost: 0.002 },
      latencyMs: 200,
    },
  ]
  return {
    schema: 1,
    task: 'embedding',
    model: input.model,
    modelSlug: modelSlug(input.model),
    samples: { version: input.version ?? 1, manifestHash: 'manifest' },
    batchSize: 100,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    batches,
    items,
    totals: {
      batches: batches.length,
      texts: 5,
      entries: 3,
      items: items.length,
      correct,
      recallAt1: correct / items.length,
      hardItems: 1,
      hardCorrect: correct,
      hardRecallAt1: correct,
      usage: { promptTokens: 10, completionTokens: 0, cost: 0.002, costMissing: 0 },
      latencyMs: { p50: 200, max: 200 },
      ...input.totals,
    },
  }
}

/** Write one run file where `listRuns` expects it. */
export function writeRunFixture(root: string, task: Task, run: VisionRun | EmbeddingRun): string {
  const filePath = path.join(root, 'benchmarks', 'runs', task, `${run.modelSlug}.json`)
  writeJsonAtomic(filePath, run)
  return filePath
}
