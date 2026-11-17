// Pipeline lab end-to-end (issue #161): the REAL runPipeline, driven by the
// lab's own composition with fake clients and a fake store fetch. Proves the
// artifacts exist, the run was a dry-run, zero mutating publish calls were
// made, a production-looking state dir was untouched, the candidate prompt
// reaches the real createOcr call and the call budget fails the run through
// the pipeline's normal path.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { tempStateDir } from '../support/temp-dir.js'
import { fakeChatClient } from '../helpers.js'
import {
  canonicalIndexFixture,
  noSleep,
  ocrItems,
  stubDecisionClient,
  stubEmbedClient,
  stubVerifyClient,
} from '../pipeline/stubs.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL } from '../../src/config.js'
import { OCR_PROMPT_ID } from '../../src/ocr/vision.js'
import type { LabRunJson } from '../../scripts/pipeline-lab/report.js'
import { runLab } from '../../scripts/pipeline-lab/run.js'
import { LabSafetyError } from '../../scripts/pipeline-lab/seed.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(HERE, '..', 'fixtures')
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..')
const MAIN = path.join(REPO_ROOT, 'groceries', 'scraper', 'scripts', 'pipeline-lab', 'main.ts')
const BUN_AVAILABLE = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0

/** The run clock: after the canonical index fixture's generatedAt, within 48 h. */
const NOW = new Date('2026-11-05T23:00:05.000Z')
const NOW_ISO = NOW.toISOString()

/**
 * The fixture JPEG shape the pipeline test uses, padded past the 50 KB gate.
 * `salt` makes each page's bytes distinct so the content fingerprint (novelty)
 * treats every fetched page as fresh — the lab's page count must be real, not
 * one deduped image repeated.
 */
function fakeJpegBytes(salt = 0, size = 64 + 60 * 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xffd8)
  view.setUint8(2, 0xff)
  view.setUint8(3, 0xe0)
  view.setUint16(4, 16)
  view.setUint8(20, 0xff)
  view.setUint8(21, 0xc0)
  view.setUint16(22, 17)
  view.setUint8(24, 8)
  view.setUint16(25, 800)
  view.setUint16(27, 600)
  view.setUint32(29, salt)
  bytes.fill(0xee, 33)
  return bytes
}

function urlSalt(url: string): number {
  let hash = 7
  for (const char of url) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash
}

async function superindoFetch(): Promise<(url: string, init?: RequestInit) => Promise<Response>> {
  const katalogHtml = await readFile(
    path.join(FIXTURES, 'superindo', 'katalog-super-hemat.html'),
    'utf8'
  )
  const koranHtml = await readFile(path.join(FIXTURES, 'superindo', 'promo-koran.html'), 'utf8')
  return async (url: string) => {
    if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
    if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
    return new Response(fakeJpegBytes(urlSalt(url)), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    })
  }
}

/** A seeded `canonical-index.json` in the cache shape the pipeline reads. */
async function seedDir(root: string): Promise<string> {
  const seed = path.join(root, 'seed-state')
  await mkdir(seed, { recursive: true })
  const index = canonicalIndexFixture() as {
    generatedAt: string
    indexVersion: number
    [key: string]: unknown
  }
  await writeFile(
    path.join(seed, 'canonical-index.json'),
    `${JSON.stringify(
      {
        fetchedAt: index.generatedAt,
        generatedAt: index.generatedAt,
        indexVersion: index.indexVersion,
        index,
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  return seed
}

/** A production-looking repo root with a sentinel state dir that must not change. */
async function fakeRepo(root: string): Promise<{
  repoRoot: string
  productionState: string
  sentinel: string
}> {
  const repoRoot = path.join(root, 'repo')
  const productionState = path.join(repoRoot, 'groceries', 'scraper', 'state')
  await mkdir(productionState, { recursive: true })
  const sentinel = path.join(productionState, 'sentinel.json')
  await writeFile(sentinel, 'untouched\n', 'utf8')
  return { repoRoot, productionState, sentinel }
}

interface LabFixture {
  root: string
  outDir: string
  seed: string
  repo: Awaited<ReturnType<typeof fakeRepo>>
  fetch: (url: string, init?: RequestInit) => Promise<Response>
}

async function makeFixture(name: string): Promise<LabFixture> {
  const root = await tempStateDir('rumaq-pipeline-lab')
  return {
    root,
    outDir: path.join(root, name),
    seed: await seedDir(root),
    repo: await fakeRepo(root),
    fetch: await superindoFetch(),
  }
}

function labOptions(
  fixture: LabFixture,
  ocrClient: ReturnType<typeof fakeChatClient>,
  overrides: Partial<Parameters<typeof runLab>[0]> = {}
): Parameters<typeof runLab>[0] {
  return {
    outDir: fixture.outDir,
    repoRoot: fixture.repo.repoRoot,
    stores: ['superindo'],
    seedFrom: fixture.seed,
    maxCalls: 100,
    clients: {
      ocr: ocrClient,
      verify: stubVerifyClient,
      embed: stubEmbedClient,
      decision: stubDecisionClient,
    },
    fetch: fixture.fetch,
    sleep: noSleep,
    now: () => NOW,
    commitOverride: 'test-commit-sha',
    ...overrides,
  }
}

async function readRunJson(outDir: string): Promise<LabRunJson> {
  return JSON.parse(await readFile(path.join(outDir, 'run.json'), 'utf8')) as LabRunJson
}

describe('runLab — end to end with fake clients (issue #161)', () => {
  it('runs the real pipeline dry, writes every artifact and touches no production state', async () => {
    const fixture = await makeFixture('run')
    const ocr = fakeChatClient(() => JSON.stringify(ocrItems))

    const result = await runLab(labOptions(fixture, ocr))

    expect(result.exitCode).toBe(0)
    for (const name of ['run.json', 'payload.json', 'run.log', 'summary.md']) {
      expect(existsSync(path.join(fixture.outDir, name)), name).toBe(true)
    }
    const run = await readRunJson(fixture.outDir)
    expect(run.labVersion).toBe(1)
    expect(run.exitCode).toBe(0)
    expect(run.failure).toBeNull()
    expect(run.commit).toBe('test-commit-sha')
    expect(run.stores).toEqual(['superindo'])
    expect(run.startedAt).toBe(NOW_ISO)
    expect(run.status.stage).toBe('done')
    expect(run.status.publish?.mode).toBe('dry-run')

    // Isolation: forced dry-run, zero mutating calls, only the synthetic index GET.
    expect(run.isolation.dryRun).toBe(true)
    expect(run.isolation.publishMode).toBe('dry-run')
    expect(run.isolation.mutatingCalls).toBe(0)
    expect(run.isolation.fetchCalls.length).toBeGreaterThanOrEqual(1)
    for (const call of run.isolation.fetchCalls) {
      expect(call.method).toBe('GET')
      expect(new URL(call.url).pathname).toBe('/api/internal/canonical-index')
    }

    // Real payload, derived metrics, and the effective configuration.
    expect(run.derived.items).toBeGreaterThan(0)
    expect(run.payload).not.toBeNull()
    expect(run.payload!.file).toBe('payload.json')
    expect(run.payload!.items).toBe(run.derived.items)
    expect(run.payload!.byStore['superindo']).toBe(run.derived.items)
    expect(run.derived.rejects).toBeGreaterThan(0)
    expect(run.derived.match.exact + run.derived.match.solo).toBeGreaterThan(0)
    expect(run.config.models.ocr).toBe(DEFAULT_VISION_MODEL)
    expect(run.config.models.embedding).toBe(DEFAULT_EMBEDDING_MODEL)
    expect(run.config.prompt).toEqual({
      id: OCR_PROMPT_ID,
      hash: expect.stringMatching(/^sha256:[0-9a-f]{16}$/),
      overrideFile: null,
      overrideSha256: null,
    })
    // The budget records what the stages actually spent.
    expect(run.config.cap.maxCalls).toBe(100)
    expect(run.config.cap.used).toBeGreaterThan(0)
    expect(run.config.cap.used).toBeLessThanOrEqual(100)
    expect(run.config.cap.byStage.ocr).toBeGreaterThanOrEqual(1)

    // Seed provenance: the allowlisted canonical index was imported.
    expect(run.seed.from).toBe(await realpath(fixture.seed))
    expect(run.seed.files.map((file) => file.name)).toEqual(['canonical-index.json'])
    expect(run.seed.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(run.seed.canonicalIndexMissing).toBe(false)

    // The log keeps pipeline lines plus the lab lifecycle.
    const log = await readFile(path.join(fixture.outDir, 'run.log'), 'utf8')
    expect(log).toContain('[lab] pipeline-lab v1')
    expect(log).toContain('[publish] Dry-run')
    expect(log).toContain('[lab] done:')
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /)

    const summary = await readFile(path.join(fixture.outDir, 'summary.md'), 'utf8')
    expect(summary).toContain('# Pipeline lab run')
    expect(summary).toContain('## Isolation')
    expect(summary).toContain('| Mutating publish calls (POST/PUT/PATCH/DELETE) | 0 |')
    expect(summary).toContain('Nothing was published.')
    expect(summary).toContain('canonical-index.json')

    // A production-looking state dir next to the lab is untouched.
    expect(await readFile(fixture.repo.sentinel, 'utf8')).toBe('untouched\n')
    expect((await readdir(fixture.repo.productionState)).sort()).toEqual(['sentinel.json'])
  })

  it('sends the candidate prompt through the real createOcr call', async () => {
    const fixture = await makeFixture('candidate')
    const texts: string[] = []
    const ocr = fakeChatClient((request) => {
      texts.push(request.text)
      return JSON.stringify(ocrItems)
    })
    const template = 'LAB-CANDIDATE-MARKER {{store}} — return []'
    const fileSha = `sha256:${'a'.repeat(64)}`

    const result = await runLab(
      labOptions(fixture, ocr, {
        promptOverride: { text: template, file: 'candidate.md', sha256: fileSha },
      })
    )

    expect(result.exitCode).toBe(0)
    expect(texts.length).toBeGreaterThan(0)
    for (const text of texts) expect(text).toBe('LAB-CANDIDATE-MARKER superindo — return []')
    const run = await readRunJson(fixture.outDir)
    expect(run.config.prompt.id).toBe('lab-candidate')
    expect(run.config.prompt.overrideFile).toBe('candidate.md')
    expect(run.config.prompt.overrideSha256).toBe(fileSha)
    expect(run.config.prompt.hash).toBe(
      `sha256:${createHash('sha256').update(template).digest('hex').slice(0, 16)}`
    )
    const summary = await readFile(path.join(fixture.outDir, 'summary.md'), 'utf8')
    expect(summary).toContain('candidate.md')
  })

  it('neutralizes RUMAQ_OCR_AUDIT: no shipped-prompt shadow call, env restored (finding A2)', async () => {
    const fixture = await makeFixture('audit-off')
    const texts: string[] = []
    const ocr = fakeChatClient((request) => {
      texts.push(request.text)
      return JSON.stringify(ocrItems)
    })
    const template = 'LAB-CANDIDATE-MARKER {{store}} — return []'
    const previous = process.env.RUMAQ_OCR_AUDIT
    process.env.RUMAQ_OCR_AUDIT = 'all'
    try {
      const result = await runLab(
        labOptions(fixture, ocr, {
          promptOverride: {
            text: template,
            file: 'candidate.md',
            sha256: `sha256:${'b'.repeat(64)}`,
          },
        })
      )

      expect(result.exitCode).toBe(0)
      // Every OCR call carries the candidate. With the production gate left
      // active, the shadow OCR adds a shipped-prompt call per fresh page (the
      // A2 regression: extra spend and a candidate-vs-shipped diff).
      expect(texts.length).toBeGreaterThan(0)
      for (const text of texts) expect(text).toBe('LAB-CANDIDATE-MARKER superindo — return []')
      // The gate is restored for the caller's process, not left at off.
      expect(process.env.RUMAQ_OCR_AUDIT).toBe('all')
      const log = await readFile(path.join(fixture.outDir, 'run.log'), 'utf8')
      expect(log).toContain("RUMAQ_OCR_AUDIT='all' forced off")
    } finally {
      if (previous === undefined) delete process.env.RUMAQ_OCR_AUDIT
      else process.env.RUMAQ_OCR_AUDIT = previous
    }
  })

  it('fails the run through the pipeline’s normal path when the call cap is spent', async () => {
    const fixture = await makeFixture('capped')
    const ocr = fakeChatClient(() => JSON.stringify(ocrItems))

    const result = await runLab(labOptions(fixture, ocr, { maxCalls: 1 }))

    expect(result.exitCode).toBe(1)
    expect(existsSync(path.join(fixture.outDir, 'run.json'))).toBe(true)
    const run = await readRunJson(fixture.outDir)
    expect(run.exitCode).toBe(1)
    expect(run.config.cap).toEqual({ maxCalls: 1, used: 1, byStage: { ocr: 1 } })
    expect(run.failure).not.toBeNull()
    expect(run.failure!.code).toBe('store_failed')
    expect(run.failure!.message).toContain('call budget exhausted')
    // The dry-run publish still ran on the already-staged (empty) set, so the
    // artifact is honest: zero items, no publish call, zero mutating calls.
    expect(run.status.publish?.mode).toBe('dry-run')
    expect(run.payload).not.toBeNull()
    expect(run.payload!.items).toBe(0)
    expect(run.isolation.mutatingCalls).toBe(0)
    const log = await readFile(path.join(fixture.outDir, 'run.log'), 'utf8')
    expect(log).toContain('call budget exhausted')
  })

  it('fails honestly at the match stage on a cold start with no canonical index', async () => {
    const fixture = await makeFixture('cold')
    const ocr = fakeChatClient(() => JSON.stringify(ocrItems))

    const result = await runLab(labOptions(fixture, ocr, { seedFrom: undefined }))

    expect(result.exitCode).toBe(1)
    const run = await readRunJson(fixture.outDir)
    expect(run.seed).toEqual({
      from: null,
      files: [],
      missing: [],
      canonicalIndexMissing: true,
    })
    // The production failure, not a lab fallback: no catalog fallback exists.
    expect(run.failure).not.toBeNull()
    expect(run.failure!.message).toContain('no cached snapshot exists')
    expect(run.status.stage).toBe('match')
    // Publish was never reached, so there is no payload artifact.
    expect(run.payload).toBeNull()
    expect(existsSync(path.join(fixture.outDir, 'payload.json'))).toBe(false)
    expect(run.isolation.mutatingCalls).toBe(0)
    const log = await readFile(path.join(fixture.outDir, 'run.log'), 'utf8')
    expect(log).toContain('no canonical-index.json was seeded')
    expect(log).toContain('no cached snapshot exists')
    // The sentinel production dir is still untouched.
    expect(await readFile(fixture.repo.sentinel, 'utf8')).toBe('untouched\n')
  })

  it('refuses an out dir that overlaps production state, before writing anything', async () => {
    const fixture = await makeFixture('overlap')
    const outDir = path.join(fixture.repo.productionState, 'lab-run')
    const ocr = fakeChatClient(() => JSON.stringify(ocrItems))

    await expect(runLab(labOptions(fixture, ocr, { outDir }))).rejects.toThrow(LabSafetyError)
    expect(existsSync(outDir)).toBe(false)
    expect(await readFile(fixture.repo.sentinel, 'utf8')).toBe('untouched\n')
    expect((await readdir(fixture.repo.productionState)).sort()).toEqual(['sentinel.json'])
  })
})

describe.skipIf(!BUN_AVAILABLE)('inspect CLI (issue #161)', () => {
  it('re-renders summary.md from run.json without rerunning anything', async () => {
    const fixture = await makeFixture('cli-inspect')
    const ocr = fakeChatClient(() => JSON.stringify(ocrItems))
    const result = await runLab(labOptions(fixture, ocr))
    expect(result.exitCode).toBe(0)

    const summaryFile = path.join(fixture.outDir, 'summary.md')
    await rm(summaryFile)
    const cli = spawnSync('bun', ['--no-env-file', MAIN, 'inspect', fixture.outDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env },
    })
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain('# Pipeline lab run')
    expect(cli.stderr).toContain('re-rendered')
    expect(await readFile(summaryFile, 'utf8')).toContain('## Isolation')
  })
})
