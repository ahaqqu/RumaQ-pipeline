// Pipeline lab CLI glue (issue #161): the paths a unit test cannot cover
// because main.ts is an entrypoint. Spawns the real script with bun and no env
// file, so `--dry-run` is proven keyless and write-free, the missing-key refusal
// is proven explicit, and no secret is ever echoed.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { tempStateDir } from '../support/temp-dir.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..')
const MAIN = path.join(REPO_ROOT, 'groceries', 'scraper', 'scripts', 'pipeline-lab', 'main.ts')
const BUN_AVAILABLE = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env): CliResult {
  const result = spawnSync('bun', ['--no-env-file', MAIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe.skipIf(!BUN_AVAILABLE)('pipeline-lab CLI', () => {
  it('help exits 0 and documents the safety posture', () => {
    const result = runCli(['help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('forced dry-run')
    expect(result.stdout).toContain('OPEN_ROUTER_KEY')
  })

  it('run --dry-run prints the plan, needs no key and writes nothing', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const out = path.join(root, 'plan-out')
    const seed = path.join(root, 'seed')
    await mkdir(seed, { recursive: true })
    await writeFile(path.join(seed, 'canonical-index.json'), '{}\n', 'utf8')
    const candidate = path.join(root, 'candidate.md')
    await writeFile(candidate, 'Candidate prompt {{store}}\n', 'utf8')

    // A key in the environment must not be read (or echoed) in plan mode.
    const env: NodeJS.ProcessEnv = { ...process.env, OPEN_ROUTER_KEY: 'sk-or-v1-never-echoed' }
    const result = runCli(
      [
        'run',
        '--dry-run',
        '--out',
        out,
        '--stores=tip-top',
        '--seed-from',
        seed,
        '--prompt-file',
        candidate,
        '--max-calls=7',
        '--label=plan only',
      ],
      env
    )

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('plan only (--dry-run: nothing runs, nothing is written)')
    expect(result.stdout).toContain('tip-top')
    expect(result.stdout).toContain('candidate.md')
    expect(result.stdout).toContain('copy (allowlist only): canonical-index.json')
    expect(result.stdout).toContain('7 AI call(s)')
    expect(result.stdout).toContain('credential     not read')
    // Nothing written: no out dir, no state dir, no artifacts.
    expect(existsSync(out)).toBe(false)
    // The key is never echoed, even when the environment carries one.
    expect(result.stdout).not.toContain('sk-or-v1-never-echoed')
    expect(result.stderr).not.toContain('sk-or-v1-never-echoed')
  })

  it('run --dry-run refuses an --out that overlaps production state', () => {
    // The repo's own production state path is protected lexically, so no
    // production directory has to exist for the refusal.
    const result = runCli(['run', '--dry-run', '--out', 'groceries/scraper/state/lab-run'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('overlaps the production state dir')
    expect(existsSync(path.join(REPO_ROOT, 'groceries', 'scraper', 'state', 'lab-run'))).toBe(false)
  })

  it('run without a key fails before anything else, naming OPEN_ROUTER_KEY', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.OPEN_ROUTER_KEY
    const out = path.join(root, 'keyless-run')
    const result = runCli(['run', '--out', out], env)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('OPEN_ROUTER_KEY is not exported')
    expect(result.stderr).toContain('./scripts/pipeline-lab.sh run')
    expect(result.stderr).toContain('--dry-run')
    expect(existsSync(out)).toBe(false)
  })

  it('has no publish switch: --publish is a usage error (exit 2)', () => {
    const result = runCli(['run', '--publish'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--publish does not exist')
    expect(result.stderr).toContain('forced dry-run')
  })

  it('inspect without a run.json fails with the path', async () => {
    const root = await tempStateDir('rumaq-pipeline-lab')
    const result = runCli(['inspect', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('no run.json at')
  })
})
