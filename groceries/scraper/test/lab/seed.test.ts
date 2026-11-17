// Pipeline lab state guards + seeding (issue #161). The seed allowlist is the
// only thing a lab run may import from outside its own out dir, and the path
// guards are what keep a mistyped --out away from production state.

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { tempStateDir } from '../support/temp-dir.js'
import {
  assertOutDirFresh,
  assertSafeLabState,
  LabSafetyError,
  liveRunLockPid,
  prepareLabPaths,
  previewSeed,
  seedState,
  SEED_ALLOWLIST,
} from '../../scripts/pipeline-lab/seed.js'

/** A source state dir with every allowlisted file plus every decoy. */
async function makeSeedSource(root: string): Promise<string> {
  const source = path.join(root, 'production-state')
  await mkdir(source, { recursive: true })
  for (const name of SEED_ALLOWLIST) {
    await writeFile(path.join(source, name), `content:${name}`, 'utf8')
  }
  await mkdir(path.join(source, 'superindo', 'images', '20261114'), { recursive: true })
  await mkdir(path.join(source, 'outbox'), { recursive: true })
  await writeFile(path.join(source, 'status.json'), '{"stage":"done"}', 'utf8')
  await writeFile(path.join(source, 'run.lock'), '', 'utf8')
  await writeFile(path.join(source, 'rejected-items.log'), 'reject\n', 'utf8')
  await writeFile(path.join(source, 'superindo', 'state.json'), '{}', 'utf8')
  await writeFile(path.join(source, 'superindo', 'x-state.json'), '{}', 'utf8')
  await writeFile(path.join(source, 'superindo', 'images', '20261114', 'page.jpg'), 'jpg', 'utf8')
  await writeFile(path.join(source, 'outbox', 'superindo.jsonl'), '{}\n', 'utf8')
  await mkdir(path.join(source, 'runs'), { recursive: true })
  await writeFile(path.join(source, 'runs', 'run.json'), '{}', 'utf8')
  return source
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

describe('seedState — allowlist only', () => {
  it('copies exactly the four global match caches, as real copies with hashes', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const source = await makeSeedSource(root)
    const stateDir = path.join(root, 'lab-out', 'state')

    const result = await seedState(stateDir, source)

    expect(result.from).toBe(await realpath(source))
    expect(result.files.map((file) => file.name).sort()).toEqual([...SEED_ALLOWLIST].sort())
    expect(result.missing).toEqual([])
    for (const file of result.files) {
      const content = `content:${file.name}`
      expect(file.bytes).toBe(Buffer.byteLength(content))
      expect(file.sha256).toBe(sha256(content))
    }
    // Nothing outside the allowlist reached the lab state.
    expect((await readdir(stateDir)).sort()).toEqual([...SEED_ALLOWLIST].sort())
    expect(existsSync(path.join(stateDir, 'status.json'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'run.lock'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'outbox'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'runs'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'superindo'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'rejected-items.log'))).toBe(false)
  })

  it('copies bytes rather than hardlinking: a lab edit never reaches the source', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const source = await makeSeedSource(root)
    const stateDir = path.join(root, 'lab-out', 'state')

    await seedState(stateDir, source)
    const destCatalog = path.join(stateDir, 'catalog.json')
    const sourceCatalog = path.join(source, 'catalog.json')
    // A different inode and a single link: copyFile, not copyFileSync-with-link.
    expect((await stat(destCatalog)).ino).not.toBe((await stat(sourceCatalog)).ino)
    expect((await stat(destCatalog)).nlink).toBe(1)

    await writeFile(destCatalog, 'CHANGED-IN-LAB', 'utf8')
    expect(await readFile(sourceCatalog, 'utf8')).toBe('content:catalog.json')
  })

  it('reports missing allowlisted files and still copies the present ones', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const source = path.join(root, 'partial')
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, 'catalog.json'), 'cat', 'utf8')
    await writeFile(path.join(source, 'category-cache.json'), 'cache', 'utf8')
    const stateDir = path.join(root, 'lab-out', 'state')

    const result = await seedState(stateDir, source)

    expect(result.files.map((file) => file.name)).toEqual(['catalog.json', 'category-cache.json'])
    expect(result.missing).toEqual(['canonical-index.json', 'embeddings.json'])
    expect((await readdir(stateDir)).sort()).toEqual(['catalog.json', 'category-cache.json'])
  })

  it('is a cold start when --seed-from is absent (and writes nothing)', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const stateDir = path.join(root, 'lab-out', 'state')
    expect(await seedState(stateDir, undefined)).toEqual({ from: null, files: [], missing: [] })
    expect(existsSync(stateDir)).toBe(false)
  })

  it('refuses the lab state dir as its own seed source', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const stateDir = path.join(root, 'lab-out', 'state')
    await seedState(stateDir)
    await expect(seedState(stateDir, stateDir)).rejects.toThrow(LabSafetyError)
    await expect(seedState(stateDir, stateDir)).rejects.toThrow('must not be the lab state dir')
  })

  it('refuses an unreadable or non-directory seed source', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const stateDir = path.join(root, 'lab-out', 'state')
    await expect(seedState(stateDir, path.join(root, 'does-not-exist'))).rejects.toThrow(
      'is not readable'
    )
    const file = path.join(root, 'not-a-dir')
    await writeFile(file, 'x', 'utf8')
    await expect(seedState(stateDir, file)).rejects.toThrow('is not a directory')
  })
})

describe('previewSeed — plan mode', () => {
  it('lists present/missing files without writing anything', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const source = await makeSeedSource(root)
    const stateDir = path.join(root, 'lab-out', 'state')

    const preview = await previewSeed(source, stateDir)

    expect(preview.from).toBe(await realpath(source))
    expect(preview.present.sort()).toEqual([...SEED_ALLOWLIST].sort())
    expect(preview.missing).toEqual([])
    expect(existsSync(stateDir)).toBe(false)
  })

  it('flags a missing canonical index as missing (the match stage needs one)', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const source = path.join(root, 'partial')
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, 'catalog.json'), 'cat', 'utf8')
    const preview = await previewSeed(source, path.join(root, 'lab-out', 'state'))
    expect(preview.missing).toContain('canonical-index.json')
  })
})

describe('assertSafeLabState — production overlap', () => {
  it('accepts a state dir under its own out dir', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const fakeRepo = path.join(root, 'repo')
    await expect(
      assertSafeLabState(path.join(root, 'lab-out', 'state'), fakeRepo)
    ).resolves.toBeUndefined()
  })

  it('refuses the repo-local production state dir and anything under or above it', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const fakeRepo = path.join(root, 'repo')
    const production = path.join(fakeRepo, 'groceries', 'scraper', 'state')
    await mkdir(production, { recursive: true })
    await expect(assertSafeLabState(production, fakeRepo)).rejects.toThrow('overlaps')
    await expect(
      assertSafeLabState(path.join(production, 'lab', 'state'), fakeRepo)
    ).rejects.toThrow('overlaps')
    // A state dir that CONTAINS the production dir is just as unsafe.
    await expect(assertSafeLabState(fakeRepo, fakeRepo)).rejects.toThrow('overlaps')
  })

  it('refuses the VPS state dir lexically (no filesystem access needed)', async () => {
    await expect(
      assertSafeLabState('/var/lib/rumaq-scraper/lab-161-state', '/tmp/repo')
    ).rejects.toThrow('/var/lib/rumaq-scraper')
  })

  it('follows a symlink: a link to production is refused', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const fakeRepo = path.join(root, 'repo')
    const production = path.join(fakeRepo, 'groceries', 'scraper', 'state')
    await mkdir(production, { recursive: true })
    const link = path.join(root, 'sneaky')
    await symlink(production, link)
    await expect(assertSafeLabState(link, fakeRepo)).rejects.toThrow('overlaps')
  })

  it('refuses a symlinked out dir whose <out>/state does not exist yet (finding A1)', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const fakeRepo = path.join(root, 'repo')
    const production = path.join(fakeRepo, 'groceries', 'scraper', 'state')
    await mkdir(production, { recursive: true })
    const link = path.join(root, 'out-link')
    await symlink(production, link)
    const stateDir = path.join(link, 'state')
    // The reviewer's reproduction: the lexical path does not exist, so the old
    // guard compared `/…/out-link/state` (not under production) and passed,
    // while mkdir would have written `<production>/state`.
    expect(existsSync(stateDir)).toBe(false)
    await expect(assertSafeLabState(stateDir, fakeRepo)).rejects.toThrow(LabSafetyError)
    await expect(assertSafeLabState(stateDir, fakeRepo)).rejects.toThrow('overlaps')
    // The same holds for deeper missing segments under the symlinked out dir.
    await expect(assertSafeLabState(path.join(link, 'nested', 'state'), fakeRepo)).rejects.toThrow(
      'overlaps'
    )
    // The check is read-only: nothing under production was created.
    expect(await readdir(production)).toEqual([])
  })
})

describe('assertSafeLabState — live run lock', () => {
  it('refuses a state dir whose run.lock.json names a live pid', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const stateDir = path.join(root, 'lab-out', 'state')
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, 'run.lock.json'),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8'
    )
    expect(await liveRunLockPid(stateDir)).toBe(process.pid)
    await expect(assertSafeLabState(stateDir, path.join(root, 'repo'))).rejects.toThrow(
      `run.lock is held by live pid ${process.pid}`
    )
  })

  it('ignores a dead pid and a corrupt sidecar', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const stateDir = path.join(root, 'lab-out', 'state')
    await mkdir(stateDir, { recursive: true })
    const sidecar = path.join(stateDir, 'run.lock.json')
    // Above the kernel pid_max: process.kill() answers ESRCH.
    await writeFile(sidecar, JSON.stringify({ pid: 2_147_483_647 }), 'utf8')
    expect(await liveRunLockPid(stateDir)).toBeNull()
    await writeFile(sidecar, 'not json', 'utf8')
    expect(await liveRunLockPid(stateDir)).toBeNull()
    await writeFile(sidecar, JSON.stringify({ startedAt: '2026-01-01T00:00:00Z' }), 'utf8')
    expect(await liveRunLockPid(stateDir)).toBeNull()
    await expect(assertSafeLabState(stateDir, path.join(root, 'repo'))).resolves.toBeUndefined()
  })
})

describe('assertOutDirFresh', () => {
  it('accepts a missing or empty --out and refuses a reused one', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    await expect(assertOutDirFresh(path.join(root, 'new'))).resolves.toBeUndefined()
    const empty = path.join(root, 'empty')
    await mkdir(empty)
    await expect(assertOutDirFresh(empty)).resolves.toBeUndefined()
    await writeFile(path.join(empty, 'stale.json'), '{}', 'utf8')
    await expect(assertOutDirFresh(empty)).rejects.toThrow('is not empty')

    const file = path.join(root, 'a-file')
    await writeFile(file, 'x', 'utf8')
    await expect(assertOutDirFresh(file)).rejects.toThrow('is not a directory')
  })
})

describe('prepareLabPaths — one fence composition (finding B1)', () => {
  it('resolves --out, derives <out>/state and writes nothing', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const repoRoot = path.join(root, 'repo')

    const prepared = await prepareLabPaths(path.join(root, 'lab-out'), repoRoot)

    expect(prepared).toEqual({
      outDir: path.join(root, 'lab-out'),
      stateDir: path.join(root, 'lab-out', 'state'),
    })
    expect(existsSync(prepared.outDir)).toBe(false)
  })

  it('runs every fence: a reused out, or a symlinked out reaching production, is refused', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const repoRoot = path.join(root, 'repo')
    const production = path.join(repoRoot, 'groceries', 'scraper', 'state')
    await mkdir(production, { recursive: true })

    // The A1 case through the shared entry point: `<link>/state` is missing,
    // but the nearest existing ancestor resolves into production.
    const link = path.join(root, 'out-link')
    await symlink(production, link)
    await expect(prepareLabPaths(link, repoRoot)).rejects.toThrow('overlaps')

    const used = path.join(root, 'used')
    await mkdir(used)
    await writeFile(path.join(used, 'stale.json'), '{}', 'utf8')
    await expect(prepareLabPaths(used, repoRoot)).rejects.toThrow('is not empty')
  })
})
