// Name-hash category cache tests (issue #373): the state-dir derived state —
// keyed by sha-256 of the name, invalidated by a taxoVersion bump, atomic
// saves, corrupt-file tolerance (the catalog/embedding-cache precedents).

import { describe, expect, it } from 'vite-plus/test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Effect } from 'effect'

import {
  emptyCache,
  loadCategoryCache,
  nameHash,
  saveCategoryCache,
} from '../../src/categorize/cache.js'

describe('category cache (#373)', () => {
  it('keys are sha-256 of the exact name', () => {
    const a = nameHash('Indomie Goreng 85g')
    expect(a).toMatch(/^[a-f0-9]{64}$/)
    expect(a).toBe(nameHash('Indomie Goreng 85g'))
    expect(a).not.toBe(nameHash('indomie goreng 85g')) // case-sensitive by design
  })

  it('saves and loads a round trip', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-catcache-'))
    const file = path.join(dir, 'category-cache.json')
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Beras Ramos 5kg')] = {
      category: 'beras',
      taxoVersion: 'v0.2',
      confidence: 1,
      source: 'model',
    }
    await Effect.runPromise(saveCategoryCache(cache, file))
    // The save is atomic-compact JSON + newline.
    expect(await readFile(file, 'utf8')).toMatch(/\n$/)

    const loaded = await Effect.runPromise(loadCategoryCache(file, 'v0.2'))
    expect(loaded.entries[nameHash('Beras Ramos 5kg')]).toEqual({
      category: 'beras',
      taxoVersion: 'v0.2',
      confidence: 1,
      source: 'model',
    })
  })

  it('a taxoVersion bump invalidates wholesale', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-catcache-'))
    const file = path.join(dir, 'category-cache.json')
    const cache = emptyCache('v0.2')
    cache.entries[nameHash('Beras Ramos 5kg')] = {
      category: 'beras',
      taxoVersion: 'v0.2',
      confidence: 1,
      source: 'model',
    }
    await Effect.runPromise(saveCategoryCache(cache, file))

    const bumped = await Effect.runPromise(loadCategoryCache(file, 'v0.3'))
    expect(bumped).toEqual(emptyCache('v0.3'))
  })

  it('ENOENT is a fresh cache and a corrupt file starts fresh, not a crash', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-catcache-'))
    const missing = path.join(dir, 'missing.json')
    expect(await Effect.runPromise(loadCategoryCache(missing, 'v0.2'))).toEqual(emptyCache('v0.2'))

    const corrupt = path.join(dir, 'corrupt.json')
    await writeFile(corrupt, '{"taxoVersion":"v0.2","entri', 'utf8')
    expect(await Effect.runPromise(loadCategoryCache(corrupt, 'v0.2'))).toEqual(emptyCache('v0.2'))
  })

  it('junk entries are dropped, not fatal', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-catcache-'))
    const file = path.join(dir, 'junk.json')
    await writeFile(
      file,
      JSON.stringify({
        taxoVersion: 'v0.2',
        entries: {
          [nameHash('good')]: {
            category: 'beras',
            taxoVersion: 'v0.2',
            confidence: 1,
            source: 'model',
          },
          [nameHash('bad-cat')]: {
            category: '',
            taxoVersion: 'v0.2',
            confidence: 1,
            source: 'model',
          },
          [nameHash('bad-src')]: {
            category: 'snack',
            taxoVersion: 'v0.2',
            confidence: 1,
            source: 'oracle',
          },
          // A well-formed entry whose category is not a sealed bucket slug
          // (thermos A2): dropped too — the name recomputes instead of
          // propagating a non-bucket string into the payload/filter domain.
          [nameHash('bad-bucket')]: {
            category: 'not-a-bucket',
            taxoVersion: 'v0.2',
            confidence: 1,
            source: 'model',
          },
          'garbage-key': 'garbage',
        },
      }),
      'utf8'
    )
    const loaded = await Effect.runPromise(loadCategoryCache(file, 'v0.2'))
    expect(Object.keys(loaded.entries)).toEqual([nameHash('good')])
  })
})
