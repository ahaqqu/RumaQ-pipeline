// End to end: the run closes its own `scrape_commands` row (issue #56), with no
// agent in the loop.
//
// The other #56 tests prove the agent-side halves (the log file, the backstop,
// the lock). Nothing yet proved the run-side composition in `main.ts`: parse
// `--command-id` → build the reporter → post the contract-shaped finish → exit
// with the pipeline's own code. A regression there is silent — the agent's
// backstop still closes the row while the agent is alive, so only a deploy (the
// exact scenario #56 exists for) would show it.
//
// The run is the real `bun src/main.ts` under the real `flock` wrapper, the
// same command shape the agent spawns. It is scoped to a store and has no
// OPEN_ROUTER_KEY, so the issue #58 preflight fails in the first second —
// before any fetch, browser, model call or network reach for a real host.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { tempStateDir } from './support/temp-dir.js'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const MAIN_ENTRY = path.resolve(SRC_DIR, '../src/main.ts')
const FLOCK = '/usr/bin/flock'

/**
 * The bun binary. `vp test` runs a plain-node worker, so process.execPath is
 * not bun and the sources' `./x.js` imports only resolve under bun.
 */
function resolveBun(): string | null {
  const candidates = [
    process.env.RUMAQ_TEST_BUN,
    process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin', 'bun') : undefined,
    'bun',
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  for (const candidate of candidates) {
    if (spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0) return candidate
  }
  return null
}

const BUN = resolveBun()

type RecordedFinish = { commandId: string; body: Record<string, unknown>; auth?: string }

/** A Worker stand-in: it records the finish the run posts for itself. */
async function startFakeWorker(): Promise<{
  url: string
  finishes: RecordedFinish[]
  close: () => Promise<void>
}> {
  const finishes: RecordedFinish[] = []
  const server: Server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += String(chunk)
    })
    request.on('end', () => {
      const url = request.url ?? ''
      response.setHeader('content-type', 'application/json')
      const finish = /\/commands\/([^/]+)\/finish$/.exec(url)
      if (finish) {
        finishes.push({
          commandId: finish[1]!,
          body: JSON.parse(raw || '{}') as Record<string, unknown>,
          auth: request.headers.authorization,
        })
        response.end('{"ok":true}')
        return
      }
      // The pipeline's own run report (publish/runs.ts) rides the ingest
      // channel; answering it keeps the test at one second instead of a 5 s
      // retry backoff. No other route is reachable from a run that stops at
      // the preflight.
      response.end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    finishes,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

describe('the run reports its own terminal state (issue #56)', () => {
  const canRun = process.platform === 'linux' && BUN !== null

  it.skipIf(!canRun)(
    'posts the contract finish for a failed scoped run, with no agent to do it',
    async () => {
      const stateDir = await tempStateDir('rumaq-run-self-report')
      const commandId = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'
      const worker = await startFakeWorker()
      let output = ''
      try {
        // The agent's exact command shape, minus the store list it validates.
        const run = spawn(
          FLOCK,
          [
            '-w',
            '30',
            path.join(stateDir, 'run.lock'),
            BUN!,
            MAIN_ENTRY,
            '--publish',
            '--stores=superindo',
            `--state-dir=${stateDir}`,
            `--command-id=${commandId}`,
          ],
          {
            env: {
              ...process.env,
              // The ingest channel the run already inherits from the unit.
              RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
              RUMAQ_INGEST_SECRET: 'self-report-secret',
              // Issue #58: no key means the preflight fails before any fetch.
              OPEN_ROUTER_KEY: '',
              RUMAQ_PUBLISH: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        )
        run.stdout?.on('data', (chunk) => {
          output += String(chunk)
        })
        run.stderr?.on('data', (chunk) => {
          output += String(chunk)
        })
        const exitCode = await new Promise<number | null>((resolve) => {
          run.on('close', (code) => resolve(code))
        })

        // The pipeline's real exit code for a scoped failure, unchanged.
        expect(exitCode).toBe(1)
        // Exactly one report, posted by the run itself and shaped per the
        // contract (status/exitCode/error; logTruncated is optional there).
        expect(worker.finishes).toHaveLength(1)
        expect(worker.finishes[0]).toMatchObject({
          commandId,
          auth: 'Bearer self-report-secret',
        })
        expect(worker.finishes[0]!.body).toMatchObject({ status: 'failed', exitCode: 1 })
        expect(String(worker.finishes[0]!.body.error)).toContain('missing credential')
        expect(Object.keys(worker.finishes[0]!.body).sort()).toEqual([
          'error',
          'exitCode',
          'status',
        ])
      } catch (cause) {
        throw new Error(`${String(cause)}\n--- run output ---\n${output}`)
      } finally {
        await worker.close()
      }
    },
    30_000
  )

  it.skipIf(!canRun)(
    'stays silent on a direct CLI run (no --command-id), and still exits 1',
    async () => {
      const stateDir = await tempStateDir('rumaq-run-nightly')
      const worker = await startFakeWorker()
      let output = ''
      try {
        const run = spawn(
          FLOCK,
          [
            '-w',
            '30',
            path.join(stateDir, 'run.lock'),
            BUN!,
            MAIN_ENTRY,
            '--publish',
            '--stores=superindo',
            `--state-dir=${stateDir}`,
          ],
          {
            env: {
              ...process.env,
              RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
              RUMAQ_INGEST_SECRET: 'self-report-secret',
              OPEN_ROUTER_KEY: '',
              RUMAQ_PUBLISH: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        )
        run.stdout?.on('data', (chunk) => {
          output += String(chunk)
        })
        run.stderr?.on('data', (chunk) => {
          output += String(chunk)
        })
        const exitCode = await new Promise<number | null>((resolve) => {
          run.on('close', (code) => resolve(code))
        })
        expect(exitCode).toBe(1)
        expect(worker.finishes).toEqual([])
      } catch (cause) {
        throw new Error(`${String(cause)}\n--- run output ---\n${output}`)
      } finally {
        await worker.close()
      }
    },
    30_000
  )
})

// Issue #219: the PAUSED gate at the run entry. These spawn the REAL entry
// (bun src/main.ts) because main.ts is side-effectful on import; the paused
// path exits before the lock, the reporter and any store work, so no flock
// wrapper and no OPEN_ROUTER preflight are needed — the run must be gone in
// well under a second, having written nothing.
describe('the PAUSED gate short-circuits the run entry (issue #219)', () => {
  const canRun = process.platform === 'linux' && BUN !== null

  async function spawnPaused(
    argv: string[]
  ): Promise<{ exitCode: number | null; output: string; stateDir: string }> {
    const stateDir = await tempStateDir('rumaq-run-paused')
    await writeFile(path.join(stateDir, 'PAUSED'), '')
    let output = ''
    const run = spawn(BUN!, [MAIN_ENTRY, `--state-dir=${stateDir}`, ...argv], {
      env: { ...process.env, OPEN_ROUTER_KEY: '', RUMAQ_PUBLISH: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    run.stdout?.on('data', (chunk) => {
      output += String(chunk)
    })
    run.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    const exitCode = await new Promise<number | null>((resolve) => {
      run.on('close', (code) => resolve(code))
    })
    return { exitCode, output, stateDir }
  }

  it.skipIf(!canRun)(
    'exits 0 with the resume line on the nightly shape, having written nothing',
    async () => {
      const { exitCode, output, stateDir } = await spawnPaused(['--publish'])
      expect(exitCode).toBe(0)
      expect(output).toContain('paused; delete the file to resume')
      // Nothing else was written: no status.json, no lock sidecar, no runs dir.
      expect(existsSync(path.join(stateDir, 'status.json'))).toBe(false)
      expect(existsSync(path.join(stateDir, 'run.lock.json'))).toBe(false)
    },
    15_000
  )

  it.skipIf(!canRun)(
    'exits 0 on the agent spawn shape with NO finish posted (the reporter is never created)',
    async () => {
      const worker = await startFakeWorker()
      try {
        const stateDir = await tempStateDir('rumaq-run-paused-scoped')
        await writeFile(path.join(stateDir, 'PAUSED'), '')
        let output = ''
        // The agent's exact command shape minus the flock wrapper (the gate
        // fires before the lock is even attempted).
        const run = spawn(
          BUN!,
          [
            MAIN_ENTRY,
            '--publish',
            '--stores=superindo',
            `--state-dir=${stateDir}`,
            '--command-id=5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11',
          ],
          {
            env: {
              ...process.env,
              RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
              RUMAQ_INGEST_SECRET: 'self-report-secret',
              OPEN_ROUTER_KEY: '',
              RUMAQ_PUBLISH: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        )
        run.stdout?.on('data', (chunk) => {
          output += String(chunk)
        })
        run.stderr?.on('data', (chunk) => {
          output += String(chunk)
        })
        const exitCode = await new Promise<number | null>((resolve) => {
          run.on('close', (code) => resolve(code))
        })
        expect(exitCode).toBe(0)
        expect(output).toContain('paused; delete the file to resume')
        // No finish was posted: the row closes through the agent's backstop,
        // which is alive by construction (it spawned this run).
        expect(worker.finishes).toEqual([])
      } finally {
        await worker.close()
      }
    },
    15_000
  )
})
