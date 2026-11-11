// OCR prompt lab: CLI-level resume/--only dry-run. Spawns the real entrypoint
// in a temporary run directory with no API key and no network: --dry-run must
// print the resume accounting and the worst-case send count, then exit 0.
// This is the glue test the fake-client unit tests cannot cover (main.ts is a
// CLI entrypoint, so importing it would execute it).

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import { OCR_PROMPT_HASH } from '../../src/ocr/vision.js'
import { tempStateDirSync } from '../support/temp-dir.js'
import type { CallRecord, LabRunPlan } from '../../scripts/ocr-lab/types.js'

const MAIN = path.resolve(import.meta.dirname, '../../scripts/ocr-lab/main.ts')
const BUN_AVAILABLE = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0
const fixtureRoots: string[] = []

afterAll(() => {
  for (const root of fixtureRoots) rmSync(root, { force: true, recursive: true })
})

/** A run directory with one success, one recorded 503 and one never-attempted cell. */
function fixture(
  options: {
    root?: string
    name?: string
    matrix?: Record<string, unknown>
    /** What the recorded cells claim they sent; a legacy run recorded `{}`. */
    generation?: Record<string, unknown>
  } = {}
): { runDir: string; pagesDir: string } {
  const root = options.root ?? tempStateDirSync('ocr-lab-cli')
  if (!options.root) fixtureRoots.push(root)
  const pagesDir = path.join(root, 'pages')
  const runDir = path.join(root, options.name ?? 'run')
  mkdirSync(runDir, { recursive: true })
  const pages = [
    { store: 'hypermart', period: '20261106', filename: 'JAWA-01.jpg' },
    { store: 'hypermart', period: '20261106', filename: 'JAWA-02.jpg' },
    { store: 'yogya', period: '20261105', filename: 'NAT-01.jpg' },
  ]
  const plan: LabRunPlan = {
    generatedAt: '2026-11-07T04:30:00.000Z',
    pagesDir,
    period: 'latest',
    stores: ['hypermart', 'yogya'],
    pages: pages.map((page) => {
      const dir = path.join(pagesDir, page.store, 'images', page.period)
      mkdirSync(dir, { recursive: true })
      const file = path.join(dir, page.filename)
      writeFileSync(file, 'fake-jpeg')
      return { ...page, path: file }
    }),
  }
  const cell = (store: string, period: string, filename: string): string =>
    `current-r1__${store}__${period}__${filename.replace(/\.[^.]+$/, '')}`
  const base = {
    variantId: 'current-r1',
    model: 'gemini-3.8-flash',
    promptHash: 'sha256:test',
    generation: options.generation ?? { temperature: 0, seed: 42 },
    startedAt: '2026-11-07T04:30:00.000Z',
    latencyMs: 63000,
  }
  const ok: CallRecord = {
    ...base,
    id: cell('hypermart', '20261106', 'JAWA-01.jpg'),
    store: 'hypermart',
    period: '20261106',
    filename: 'JAWA-01.jpg',
    ok: true,
    attempts: 1,
    textPath: 'raw/current-r1__hypermart__20261106__JAWA-01.txt',
  }
  mkdirSync(path.join(runDir, 'raw'), { recursive: true })
  writeFileSync(path.join(runDir, ok.textPath!), '[]\n')
  const failed: CallRecord = {
    ...base,
    id: cell('hypermart', '20261106', 'JAWA-02.jpg'),
    store: 'hypermart',
    period: '20261106',
    filename: 'JAWA-02.jpg',
    ok: false,
    attempts: 2,
    error: '{"error":{"code":503,"status":"UNAVAILABLE"}}',
  }
  writeFileSync(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2))
  writeFileSync(
    path.join(runDir, 'matrix.json'),
    JSON.stringify(
      {
        generatedAt: '2026-11-07T04:30:00.000Z',
        model: 'gemini-3.8-flash',
        maxCalls: 3,
        totalCalls: 3,
        candidate: null,
        candidatePages: 0,
        pinnedPages: 0,
        // What a run written by this code records (issue #50); override with
        // `shippingPromptHash: undefined` to fixture a pre-#50 run.
        shippingPromptHash: OCR_PROMPT_HASH,
        dropped: [],
        variants: [{ id: 'current-r1', prompt: 'current', config: 'default', pages: 3 }],
        ...options.matrix,
      },
      null,
      2
    )
  )
  writeFileSync(
    path.join(runDir, 'calls.jsonl'),
    `${JSON.stringify(ok)}\n${JSON.stringify(failed)}\n`
  )
  return { runDir, pagesDir }
}

function runCli(
  args: string[],
  cwd = path.dirname(MAIN)
): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env }
  delete env.GEMINI_API_KEY
  const result = spawnSync('bun', ['--no-env-file', MAIN, ...args], {
    cwd,
    encoding: 'utf8',
    env,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe.skipIf(!BUN_AVAILABLE)('ocr-lab CLI resume (dry run)', () => {
  it('reports skipped successes, re-attempted failures and the worst case', () => {
    const { runDir } = fixture()
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'resume: 1 succeeded skipped; 1 transient + 0 deterministic failure(s) re-attempted; 1 new cell(s)'
    )
    expect(result.stdout).toContain('calls to send: 2 cell(s) → worst case 4 send(s)')
    expect(result.stdout).toContain('(dry run — 0 calls made')
    // Inherited cap 3 < worst case 4: the hard-stop warning must be explicit.
    expect(result.stderr).toContain('WARNING: worst case 4 send(s) exceeds --max-calls 3')
    // Dry run must never mutate the interrupted run.
    expect(existsSync(path.join(runDir, 'calls.jsonl'))).toBe(true)
  })

  it('restricts the matrix with --only for a targeted fill', () => {
    const { runDir } = fixture()
    const result = runCli(['run', '--resume', '--out', runDir, '--only', 'yogya/NAT', '--dry-run'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('only: yogya/NAT → 1/3 page(s)')
    expect(result.stdout).toContain('resume: 0 succeeded skipped; 0 transient + 0 deterministic')
    expect(result.stdout).toContain('calls to send: 1 cell(s) → worst case 2 send(s)')
  })

  it('refuses an --only that matches nothing', () => {
    const { runDir } = fixture()
    const result = runCli(['run', '--resume', '--out', runDir, '--only', 'nope/NOPE', '--dry-run'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--only nope/NOPE matched no page')
  })

  it('refuses to overwrite recorded calls without --resume', () => {
    const { runDir } = fixture()
    const result = runCli(['run', '--out', runDir, '--plan', path.join(runDir, 'plan.json')])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('already has 2 recorded call(s); pass --resume')
  })

  it('refuses a resume with a different model', () => {
    const { runDir } = fixture()
    const result = runCli([
      'run',
      '--resume',
      '--out',
      runDir,
      '--model',
      'gemini-9-other',
      '--dry-run',
    ])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("differs from the run's model")
  })

  it('refuses a resume whose recorded generation config changed since the run started', () => {
    // The lab's `default` arm used to send NO generation config; it now sends
    // production's deterministicConfig(). Filling that old run's gaps would
    // mix two sampling configs under one variant id.
    const { runDir } = fixture({ generation: {} })
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('current-r1 generation config differs (\u007b\u007d)')
    expect(result.stderr).toContain('a resumed matrix must use the same config')
  })

  it('resumes when the shipping OCR prompt hash is unchanged', () => {
    const { runDir } = fixture()
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('resume: 1 succeeded skipped')
    expect(result.stderr).not.toContain('shipping prompt')
  })

  it('refuses a resume whose shipping OCR prompt changed since the run started', () => {
    // Issue #50: the `current` arm replays src/ocr/vision.ts as it ships today.
    // Filling an old run's gaps after a prompt edit would put two prompts under
    // one variant id and the agreement rows would silently compare them.
    const { runDir } = fixture({ matrix: { shippingPromptHash: 'sha256:oldprompt' } })
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      `the shipping OCR prompt changed since the run started (sha256:oldprompt → ${OCR_PROMPT_HASH})`
    )
    expect(result.stderr).toContain('a resumed matrix must send the same prompt')
  })

  it('warns, but still resumes, a run written before the prompt-hash check', () => {
    // The field is absent on pre-#50 runs. Unknown is not "changed": the lab
    // warns (like a resume with no matrix.json at all) instead of bricking a
    // run it cannot judge, and keeps the field absent so a later resume still
    // sees "unknown" rather than today's hash.
    const { runDir } = fixture({ matrix: { shippingPromptHash: undefined } })
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('records no shipping prompt hash')
    expect(result.stderr).toContain(OCR_PROMPT_HASH)
  })

  it('refuses a resume whose candidate prompt text changed since the run started', () => {
    const root = tempStateDirSync('ocr-lab-candidate')
    fixtureRoots.push(root)
    const candidatePath = path.join(root, 'candidate.md')
    writeFileSync(candidatePath, '# candidate prompt v2\n')
    const { runDir } = fixture({
      root,
      // Same path, but the recorded hash is from an older revision of the file.
      matrix: { candidate: candidatePath, candidateHash: 'sha256:stale' },
    })
    const result = runCli(['run', '--resume', '--out', runDir, '--dry-run'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('candidate prompt file changed since the run started')
  })

  it('bare --resume targets the newest run under .ocr-lab/', () => {
    const root = tempStateDirSync('ocr-lab-newest')
    fixtureRoots.push(root)
    const older = fixture({ root, name: '.ocr-lab/run-20260101-000000' })
    const newer = fixture({ root, name: '.ocr-lab/run-20260202-000000' })
    // Deterministic mtimes: calls.jsonl age is what "newest" means.
    const old = new Date('2026-01-01T00:00:00.000Z')
    const recent = new Date('2026-02-02T00:00:00.000Z')
    utimesSync(path.join(older.runDir, 'calls.jsonl'), old, old)
    utimesSync(path.join(newer.runDir, 'calls.jsonl'), recent, recent)
    const result = runCli(['run', '--resume', '--dry-run'], root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('resume: .ocr-lab/run-20260202-000000')
    expect(result.stdout).toContain('resume: 1 succeeded skipped')
  })
})
