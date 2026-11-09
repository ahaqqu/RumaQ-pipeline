// Store semantics: deterministic serialization, frozen-sample integrity, and
// the append-only guards (overwrite refusal, samples-version refusal, slug
// collision). No network anywhere in this file.

import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  assertAppendable,
  BenchError,
  listRuns,
  loadSamples,
  modelSlug,
  parseRunFile,
  reasoningLabel,
  reasoningOf,
  runFile,
  runFileName,
  runSlug,
  stableJson,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'
import {
  bumpSamples,
  embeddingRunFixture,
  makeRepo,
  visionPage,
  visionRunFixture,
  writeRunFixture,
} from './test-helpers.js'
import type { SamplesVersionFile } from './types.js'

describe('stableJson', () => {
  it('sorts object keys at every depth, keeps array order, ends with a newline', () => {
    const text = stableJson({ b: 1, a: { d: [3, 1, 2], c: 2 } })
    expect(text.endsWith('\n')).toBe(true)
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"b"'))
    expect(text.indexOf('"c"')).toBeLessThan(text.indexOf('"d"'))
    expect(JSON.parse(text)).toEqual({ a: { c: 2, d: [3, 1, 2] }, b: 1 })
    expect(text).toContain('[\n      3,\n      1,\n      2\n    ]')
  })

  it('serializes the same content to the same bytes regardless of insertion order', () => {
    const left = stableJson({ z: 1, a: [{ y: 2, b: 3 }] })
    const right = stableJson({ a: [{ b: 3, y: 2 }], z: 1 })
    expect(left).toBe(right)
  })

  it('writes atomic JSON byte-identically on repeat', () => {
    const { root, cleanup } = makeRepo()
    try {
      const file = path.join(root, 'out.json')
      writeJsonAtomic(file, { b: [2, 1], a: 'x' })
      const first = readFileSync(file, 'utf8')
      writeJsonAtomic(file, { a: 'x', b: [2, 1] })
      expect(readFileSync(file, 'utf8')).toBe(first)
    } finally {
      cleanup()
    }
  })
})

describe('modelSlug', () => {
  it('collapses an OpenRouter id into a stable file name', () => {
    expect(modelSlug('google/gemini-3.8-flash')).toBe('google-gemini-3-8-flash')
    expect(modelSlug('~typesafe/jev-latest')).toBe('typesafe-jev-latest')
    expect(modelSlug('  google/gemini-3.8-flash  ')).toBe('google-gemini-3-8-flash')
  })

  it('refuses an id with no slug characters', () => {
    expect(() => modelSlug('///')).toThrow(/empty file slug/)
  })
})

describe('run identity: one file per model AND reasoning setting', () => {
  it('suffixes the slug only when a budget was sent', () => {
    expect(runSlug('google/gemini-3.8-flash')).toBe('google-gemini-3-8-flash')
    expect(runSlug('google/gemini-3.8-flash', { max_tokens: 0 })).toBe(
      'google-gemini-3-8-flash-reasoning-off'
    )
    expect(runSlug('google/gemini-3.8-flash', { effort: 'low' })).toBe(
      'google-gemini-3-8-flash-reasoning-low'
    )
    expect(runSlug('google/gemini-3.8-flash', { effort: 'high' })).toBe(
      'google-gemini-3-8-flash-reasoning-high'
    )
    expect(runFileName('google/gemini-3.8-flash', { effort: 'medium' })).toBe(
      'google-gemini-3-8-flash-reasoning-medium.json'
    )
    // Unset stays the bare model slug: no pre-existing run file moves.
    expect(runFileName('google/gemini-3.8-flash')).toBe('google-gemini-3-8-flash.json')
  })

  it('labels the wire shape back to the CLI vocabulary', () => {
    expect(reasoningLabel(undefined)).toBe('default')
    expect(reasoningLabel({ max_tokens: 0 })).toBe('off')
    expect(reasoningLabel({ effort: 'low' })).toBe('low')
  })
})

describe('loadSamples', () => {
  it('loads a valid fixture and exposes counts + manifest hash', () => {
    const { samples, cleanup } = makeRepo()
    try {
      expect(samples.version).toBe(1)
      expect(samples.counts).toEqual({
        visionPages: 2,
        embeddingItems: 2,
        embeddingHardItems: 1,
        embeddingEntries: 3,
      })
      expect(samples.manifestHash).toMatch(/^[0-9a-f]{64}$/)
      expect(samples.pages.map((page) => page.id)).toEqual(['p01', 'p02'])
      expect(samples.items[0]!.entryId).toBe('entry-coklat')
    } finally {
      cleanup()
    }
  })

  it('refuses a sample file that does not match version.json', () => {
    const { root, cleanup } = makeRepo()
    try {
      appendFileSync(path.join(root, 'benchmarks', 'samples', 'vision-pages.json'), ' ')
      expect(() => loadSamples(root)).toThrow(/does not match version.json/)
    } finally {
      cleanup()
    }
  })

  it('refuses a manifest whose counts disagree with the files', () => {
    const { root, cleanup } = makeRepo()
    try {
      const versionPath = path.join(root, 'benchmarks', 'samples', 'version.json')
      const manifest = JSON.parse(readFileSync(versionPath, 'utf8')) as SamplesVersionFile
      manifest.counts.embeddingItems = 99
      writeJsonAtomic(versionPath, manifest)
      expect(() => loadSamples(root)).toThrow(/counts\.embeddingItems is 99/)
    } finally {
      cleanup()
    }
  })

  it('refuses an item that points at a canonical entry that is not in the sample', () => {
    const { root, cleanup } = makeRepo()
    try {
      const itemsPath = path.join(root, 'benchmarks', 'samples', 'embedding-items.json')
      const items = JSON.parse(readFileSync(itemsPath, 'utf8')) as { entryId: string }[]
      items[0]!.entryId = 'missing-entry'
      const text = stableJson(items)
      writeTextAtomic(itemsPath, text)
      // Keep the manifest honest about the new bytes so ONLY the unknown-entry
      // check can fail (not the integrity check above it).
      const versionPath = path.join(root, 'benchmarks', 'samples', 'version.json')
      const manifest = JSON.parse(readFileSync(versionPath, 'utf8')) as SamplesVersionFile
      manifest.hashes.embeddingItems = `sha256:${sha256Of(text)}`
      writeJsonAtomic(versionPath, manifest)
      expect(() => loadSamples(root)).toThrow(/points at unknown entry "missing-entry"/)
    } finally {
      cleanup()
    }
  })
})

function sha256Of(text: string): string {
  // Local copy of the store's digest so the test can build a consistent manifest.
  return createHash('sha256').update(text).digest('hex')
}

/** Rewrite one committed page field and reseal the manifest, so ONLY the
 * path/bytes guard under test can fail. */
function mutatePages(
  root: string,
  mutate: (pages: { path: string; bytes: number }[]) => void
): void {
  const pagesPath = path.join(root, 'benchmarks', 'samples', 'vision-pages.json')
  const pages = JSON.parse(readFileSync(pagesPath, 'utf8')) as {
    path: string
    bytes: number
  }[]
  mutate(pages)
  const text = stableJson(pages)
  writeTextAtomic(pagesPath, text)
  const versionPath = path.join(root, 'benchmarks', 'samples', 'version.json')
  const manifest = JSON.parse(readFileSync(versionPath, 'utf8')) as SamplesVersionFile
  manifest.hashes.visionPages = `sha256:${sha256Of(text)}`
  writeJsonAtomic(versionPath, manifest)
}

describe('vision page manifest', () => {
  it('accepts the committed layout and records a positive byte size', () => {
    const { samples, cleanup } = makeRepo()
    try {
      expect(samples.pages[0]!.path).toMatch(/^benchmarks\/samples\/vision\//)
      expect(samples.pages[0]!.bytes).toBeGreaterThan(0)
    } finally {
      cleanup()
    }
  })

  it('refuses a page path outside the committed vision directory', () => {
    const { root, cleanup } = makeRepo()
    try {
      mutatePages(root, (pages) => {
        pages[0]!.path = '../../etc/passwd'
      })
      expect(() => loadSamples(root)).toThrow(/must be the committed path for samples v1/)
    } finally {
      cleanup()
    }
  })

  it('refuses a page path whose trailing identity disagrees with the fields', () => {
    const { root, cleanup } = makeRepo()
    try {
      mutatePages(root, (pages) => {
        pages[0]!.path = 'benchmarks/samples/vision/hypermart/20260101/other.jpg'
      })
      expect(() => loadSamples(root)).toThrow(/must be the committed path for samples v1/)
    } finally {
      cleanup()
    }
  })

  it("refuses a path in another samples version's directory", () => {
    const { root, cleanup } = makeRepo()
    try {
      mutatePages(root, (pages) => {
        pages[0]!.path = pages[0]!.path.replace('/vision/', '/vision/v2/')
      })
      expect(() => loadSamples(root)).toThrow(/must be the committed path for samples v1/)
    } finally {
      cleanup()
    }
  })

  it('refuses a non-positive byte size', () => {
    const { root, cleanup } = makeRepo()
    try {
      mutatePages(root, (pages) => {
        pages[0]!.bytes = 0
      })
      expect(() => loadSamples(root)).toThrow(/bytes must be a positive integer/)
    } finally {
      cleanup()
    }
  })
})

describe('parseRunFile', () => {
  it('accepts a schema-1 vision run with no rawReply (the committed history)', () => {
    const run = visionRunFixture({ model: 'google/gemini-3.8-flash' })
    expect(run.schema).toBe(1)
    expect(parseRunFile(run, 'run.json').schema).toBe(1)
  })

  it('accepts schema 2 when every page carries the raw reply', () => {
    const run = visionRunFixture({
      model: 'google/gemini-3.8-flash',
      schema: 2,
      pages: [visionPage({ id: 'p01', rawReply: '[]' })],
    })
    const parsed = parseRunFile(run, 'run.json')
    expect(parsed.schema).toBe(2)
    expect(parsed.task === 'vision' && parsed.pages[0]!.rawReply).toBe('[]')
  })

  it('refuses schema 2 with a page that has no rawReply key', () => {
    const run = visionRunFixture({
      model: 'google/gemini-3.8-flash',
      schema: 2,
      pages: [visionPage({ id: 'p01' })],
    })
    expect(() => parseRunFile(run, 'run.json')).toThrow(/declares vision schema 2 .* rawReply/)
  })

  it('refuses a schema-1 file that carries the schema-2 field', () => {
    const run = visionRunFixture({
      model: 'google/gemini-3.8-flash',
      pages: [visionPage({ id: 'p01', rawReply: null })],
    })
    expect(() => parseRunFile(run, 'run.json')).toThrow(/declares vision schema 1 .* rawReply/)
  })
})

describe('assertAppendable', () => {
  it('allows a new model and returns its path', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      const target = assertAppendable(root, 'vision', 'google/gemini-3.8-flash', samples, false)
      expect(target.overwritten).toBe(false)
      expect(target.filePath).toBe(runFile(root, 'vision', 'google/gemini-3.8-flash'))
    } finally {
      cleanup()
    }
  })

  it('refuses to overwrite an existing run without --force', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      expect(() =>
        assertAppendable(root, 'vision', 'google/gemini-3.8-flash', samples, false)
      ).toThrow(/refusing to overwrite/)
    } finally {
      cleanup()
    }
  })

  it('allows --force to overwrite a same-version run', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      const target = assertAppendable(root, 'vision', 'google/gemini-3.8-flash', samples, true)
      expect(target.overwritten).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('lets --dry-run inspect an existing target without overwriting', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      const target = assertAppendable(root, 'vision', 'google/gemini-3.8-flash', samples, false, {
        dryRun: true,
      })
      expect(target.overwritten).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('refuses a new run when the store is at a different samples version', () => {
    const { root, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      const samplesV2 = bumpSamples(root, 2)
      expect(() =>
        assertAppendable(root, 'vision', 'google/gemini-3.7-flash', samplesV2, true)
      ).toThrow(/run store is at samples v1 but samples\/version\.json is v2/)
    } finally {
      cleanup()
    }
  })

  it('refuses a store that already mixes samples versions', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/a', version: 1 }))
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/b', version: 2 }))
      expect(() => assertAppendable(root, 'vision', 'google/c', samples, false)).toThrow(
        /mixes samples versions 1, 2/
      )
    } finally {
      cleanup()
    }
  })

  it('refuses two different model ids that share one file slug', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      // Both ids slug to "a-b"; write the first under the shared file name.
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'a.b' }))
      expect(() => assertAppendable(root, 'vision', 'a/b', samples, true)).toThrow(
        /model slug collision/
      )
    } finally {
      cleanup()
    }
  })

  it('does not touch the other task store', () => {
    const { root, samples, cleanup } = makeRepo()
    try {
      writeRunFixture(root, 'embedding', embeddingRunFixture({ model: 'google/embed' }))
      expect(() =>
        assertAppendable(root, 'vision', 'google/gemini-3.8-flash', samples, false)
      ).not.toThrow()
    } finally {
      cleanup()
    }
  })
})

describe('listRuns', () => {
  it('ignores .gitkeep and returns runs in file-name order', () => {
    const { root, cleanup } = makeRepo()
    try {
      writeTextAtomic(path.join(root, 'benchmarks', 'runs', 'vision', '.gitkeep'), '')
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/zeta' }))
      writeRunFixture(root, 'vision', visionRunFixture({ model: 'google/alpha' }))
      expect(listRuns(root, 'vision').map((run) => run.model)).toEqual([
        'google/alpha',
        'google/zeta',
      ])
    } finally {
      cleanup()
    }
  })

  it('refuses a run file whose declared slug does not match its name', () => {
    const { root, cleanup } = makeRepo()
    try {
      const run = visionRunFixture({ model: 'google/gemini-3.8-flash' })
      writeJsonAtomic(path.join(root, 'benchmarks', 'runs', 'vision', 'renamed.json'), run)
      expect(() => listRuns(root, 'vision')).toThrow(/file name must match/)
    } finally {
      cleanup()
    }
  })

  it('refuses a run file for the wrong task', () => {
    const { root, cleanup } = makeRepo()
    try {
      const run = visionRunFixture({ model: 'google/gemini-3.8-flash' })
      writeJsonAtomic(
        path.join(root, 'benchmarks', 'runs', 'embedding', `${run.modelSlug}.json`),
        run
      )
      expect(() => listRuns(root, 'embedding')).toThrow(/declares task "vision"/)
    } finally {
      cleanup()
    }
  })

  it('is an empty list when the task directory does not exist', () => {
    const { root, cleanup } = makeRepo()
    try {
      expect(listRuns(root, 'embedding')).toEqual([])
    } finally {
      cleanup()
    }
  })

  it('keeps the default run and every reasoning variant as separate runs', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      writeRunFixture(
        repo.root,
        'vision',
        visionRunFixture({ model: 'google/gemini-3.8-flash', reasoning: { max_tokens: 0 } })
      )
      writeRunFixture(
        repo.root,
        'vision',
        visionRunFixture({ model: 'google/gemini-3.8-flash', reasoning: { effort: 'low' } })
      )
      const runs = listRuns(repo.root, 'vision')
      expect(runs.map((run) => run.modelSlug)).toEqual([
        'google-gemini-3-8-flash-reasoning-low',
        'google-gemini-3-8-flash-reasoning-off',
        'google-gemini-3-8-flash',
      ])
      expect(runs.map((run) => reasoningLabel(reasoningOf(run)))).toEqual(['low', 'off', 'default'])
      // Every run names the same model; only the budget distinguishes them.
      expect(new Set(runs.map((run) => run.model))).toEqual(new Set(['google/gemini-3.8-flash']))
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run whose reasoning field contradicts its slug', () => {
    const repo = makeRepo()
    try {
      // A hand-edit: the header claims `off` but the model slug has no suffix.
      const run = { ...visionRunFixture({ model: 'google/gemini-3.8-flash' }) }
      writeJsonAtomic(
        path.join(repo.root, 'benchmarks', 'runs', 'vision', `${run.modelSlug}.json`),
        {
          ...run,
          reasoning: { max_tokens: 0 },
        }
      )
      expect(() => listRuns(repo.root, 'vision')).toThrow(/does not match|derivedSlug|is "/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a reasoning shape the wire does not accept', () => {
    const repo = makeRepo()
    try {
      const run = visionRunFixture({ model: 'google/gemini-3.8-flash' })
      writeJsonAtomic(
        path.join(repo.root, 'benchmarks', 'runs', 'vision', `${run.modelSlug}.json`),
        {
          ...run,
          reasoning: { effort: 'extreme' },
        }
      )
      expect(() => listRuns(repo.root, 'vision')).toThrow(/reasoning/)
    } finally {
      repo.cleanup()
    }
  })

  it('surfaces a BenchError for unusable JSON', () => {
    const { root, cleanup } = makeRepo()
    try {
      writeTextAtomic(path.join(root, 'benchmarks', 'runs', 'vision', 'broken.json'), '{')
      expect(() => listRuns(root, 'vision')).toThrow(BenchError)
    } finally {
      cleanup()
    }
  })
})
