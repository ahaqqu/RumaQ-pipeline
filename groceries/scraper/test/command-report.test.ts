// The run's own finish report (issue #56): the half of the deploy-safety fix
// that lives in the run. The point of these tests is that the report is a
// plain, bounded POST whose failure is never fatal — the run is already over
// when it happens, and the agent's backstop covers a miss.

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  clampScrapeError,
  clampScrapeExitCode,
  clearRunHandshake,
  commandFinishUrl,
  createCommandReporter,
  createSignalReport,
  DEFAULT_DRAIN_TIMEOUT_MS,
  deriveScrapeBase,
  FINISH_ERROR_MAX,
  installCrashReport,
  readRunEnd,
  runLogMarkerOwner,
  runLogMarkerTempPath,
  runLogPaths,
  waitForRunDrained,
  writeRunDrained,
  writeRunDraining,
  writeRunEnd,
  type CommandReporter,
} from '../src/command-report.js'

import { tempStateDir } from './support/temp-dir.js'

const INGEST = 'https://rumaq.ahaqqu.com/api/internal/ingest/prices'
const ENV = { RUMAQ_INGEST_URL: INGEST, RUMAQ_INGEST_SECRET: 's3cret' }
const COMMAND_ID = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'

type RecordedPost = { url: string; body: Record<string, unknown>; auth: string | undefined }

/** Fake Worker that records finish posts; `respond` may override the status. */
function fakeApi(respond: (attempt: number) => number = () => 200) {
  const posts: RecordedPost[] = []
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    posts.push({
      url: String(url),
      body,
      auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
    })
    const status = respond(posts.length)
    return new Response(JSON.stringify({ ok: status < 400 }), { status })
  }
  return { fetch: fetch as typeof globalThis.fetch, posts }
}

describe('deriveScrapeBase / commandFinishUrl', () => {
  it('derives the scrape base from the ingest URL (same rule as the agent)', () => {
    expect(deriveScrapeBase(INGEST)).toBe('https://rumaq.ahaqqu.com/api/internal/scrape')
    expect(commandFinishUrl(INGEST, COMMAND_ID)).toBe(
      `https://rumaq.ahaqqu.com/api/internal/scrape/commands/${COMMAND_ID}/finish`
    )
  })
})

describe('clampScrapeExitCode / clampScrapeError', () => {
  it('keeps only the pipeline contract codes (0 ok, 2 quota, everything else 1)', () => {
    expect(clampScrapeExitCode(0)).toBe(0)
    expect(clampScrapeExitCode(2)).toBe(2)
    expect(clampScrapeExitCode(1)).toBe(1)
    expect(clampScrapeExitCode(7)).toBe(1)
    expect(clampScrapeExitCode(null)).toBe(1)
  })

  it('trims and caps the error at the contract limit, keeping its head', () => {
    expect(clampScrapeError(null)).toBeNull()
    expect(clampScrapeError('   ')).toBeNull()
    expect(clampScrapeError('  boom  ')).toBe('boom')
    const long = 'E'.repeat(FINISH_ERROR_MAX + 50)
    expect(clampScrapeError(long)).toHaveLength(FINISH_ERROR_MAX)
    expect(clampScrapeError(long)!.startsWith('E')).toBe(true)
  })
})

describe('createCommandReporter', () => {
  it('is null without a command id (the nightly and direct CLI runs)', () => {
    expect(createCommandReporter({ commandId: undefined, env: ENV })).toBeNull()
    expect(createCommandReporter({ commandId: '', env: ENV })).toBeNull()
  })

  it('refuses a command id that is not a URL/path-safe token, loudly', () => {
    const lines: string[] = []
    const reporter = createCommandReporter({
      commandId: '../../etc/passwd',
      env: ENV,
      log: (message) => lines.push(message),
    })
    expect(reporter).toBeNull()
    expect(lines.join('\n')).toContain('not a command id')
  })

  it('is null (not fatal) when the run cannot know where to report', () => {
    const lines: string[] = []
    expect(
      createCommandReporter({ commandId: COMMAND_ID, env: {}, log: (m) => lines.push(m) })
    ).toBeNull()
    expect(lines.join('\n')).toContain('cannot report')
  })

  it('posts the contract-shaped finish with the bearer secret', async () => {
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
    })!
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    expect(api.posts).toHaveLength(1)
    expect(api.posts[0]).toEqual({
      url: `https://rumaq.ahaqqu.com/api/internal/scrape/commands/${COMMAND_ID}/finish`,
      body: { status: 'success', exitCode: 0, error: null },
      auth: 'Bearer s3cret',
    })
  })

  it('reports a SIGTERM as failed with one attempt (a stopping run exits fast)', async () => {
    const api = fakeApi(() => 503)
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
    })!
    expect(await reporter.finishForSignal('SIGTERM')).toBe(false)
    expect(api.posts).toHaveLength(1)
    expect(api.posts[0]!.body).toMatchObject({
      status: 'failed',
      exitCode: 1,
      error: 'scrape terminated by SIGTERM before it finished',
    })
  })

  it('never throws: a dead Worker is a false, not a crashed run', async () => {
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      env: ENV,
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED')
      }) as unknown as typeof globalThis.fetch,
      log: () => {},
      attempts: 2,
      timeoutMs: 50,
    })!
    await expect(reporter.finish({ status: 'failed', exitCode: 1, error: 'boom' })).resolves.toBe(
      false
    )
  })

  it('gives up on a non-retryable 4xx instead of retrying it', async () => {
    const api = fakeApi(() => 401)
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
    })!
    expect(await reporter.finish({ status: 'failed', exitCode: 1, error: 'boom' })).toBe(false)
    expect(api.posts).toHaveLength(1)
  })
})

describe('createSignalReport (issue #56: a SIGTERM closes the row)', () => {
  /** A reporter whose post outcome the test controls. */
  function fakeReporter(result: boolean) {
    const signals: string[] = []
    const reporter: CommandReporter = {
      commandId: COMMAND_ID,
      finish: async () => result,
      finishForSignal: async (signal) => {
        signals.push(signal)
        return result
      },
    }
    return { reporter, signals }
  }

  it('is undefined without a reporter (the nightly keeps exiting at once)', () => {
    expect(createSignalReport(null)).toBeUndefined()
  })

  it('reports, then exits 143 on SIGTERM and 130 on SIGINT', async () => {
    for (const [signal, code] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
    ] as const) {
      const { reporter, signals } = fakeReporter(true)
      const codes: number[] = []
      const handler = createSignalReport(reporter, (value) => codes.push(value))!
      handler(signal)
      // The report is awaited before the exit: a process that dies first
      // leaves exactly the `running` row this path exists to avoid.
      expect(codes).toEqual([])
      await Promise.resolve()
      await Promise.resolve()
      expect(signals).toEqual([signal])
      expect(codes).toEqual([code])
    }
  })

  it('still exits when the Worker refuses the report (a stopping run must stop)', async () => {
    const { reporter } = fakeReporter(false)
    const codes: number[] = []
    createSignalReport(reporter, (value) => codes.push(value))!('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(codes).toEqual([143])
  })

  it('still exits when the report rejects, instead of hanging on a SIGTERM', async () => {
    const reporter: CommandReporter = {
      commandId: COMMAND_ID,
      finish: async () => true,
      finishForSignal: async () => {
        throw new Error('boom')
      },
    }
    const codes: number[] = []
    createSignalReport(reporter, (value) => codes.push(value))!('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(codes).toEqual([143])
  })
})

describe('installCrashReport (issue #56: a crashed run still closes its row)', () => {
  type Handler = (cause: unknown) => void

  /**
   * Install with an injected exit, hand back the handlers it registered (and
   * detach them again — the tests call them by hand, and leaving them on the
   * process would make a later real crash call a dead reporter).
   */
  function install(reporter: CommandReporter | null, exitCodes: number[]) {
    const before = {
      crash: new Set(process.listeners('uncaughtException')),
      rejection: new Set(process.listeners('unhandledRejection')),
    }
    const lines: string[] = []
    installCrashReport(reporter, {
      exit: (code) => exitCodes.push(code),
      writeStderr: (message) => lines.push(message),
    })
    const take = (
      event: 'uncaughtException' | 'unhandledRejection',
      seen: Set<Function>
    ): Handler[] => {
      const added = process
        .listeners(event)
        .filter((listener) => !seen.has(listener)) as unknown as Handler[]
      for (const listener of added) process.removeListener(event, listener)
      return added
    }
    return {
      crash: take('uncaughtException', before.crash),
      rejection: take('unhandledRejection', before.rejection),
      lines,
    }
  }

  function reporterRecording(into: Record<string, unknown>[]): CommandReporter {
    return {
      commandId: COMMAND_ID,
      finish: async (outcome) => {
        into.push(outcome as unknown as Record<string, unknown>)
        return true
      },
      finishForSignal: async () => true,
    }
  }

  it('installs nothing without a reporter (the nightly and a direct CLI run)', () => {
    const exitCodes: number[] = []
    const before = {
      crash: process.listeners('uncaughtException').length,
      rejection: process.listeners('unhandledRejection').length,
    }
    installCrashReport(null, { exit: (code) => exitCodes.push(code) })
    expect(process.listeners('uncaughtException')).toHaveLength(before.crash)
    expect(process.listeners('unhandledRejection')).toHaveLength(before.rejection)
  })

  it('reports an uncaught exception as failed/1, keeps the reason on stderr, exits 1', async () => {
    const reported: Record<string, unknown>[] = []
    const exitCodes: number[] = []
    const { crash, rejection, lines } = install(reporterRecording(reported), exitCodes)
    expect(crash).toHaveLength(1)
    expect(rejection).toHaveLength(1)
    crash[0]!(new Error('kaboom'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({ status: 'failed', exitCode: 1 })
    expect(String(reported[0]!.error)).toContain('kaboom')
    // A report never costs the operator the reason.
    expect(lines.join('\n')).toContain('kaboom')
    expect(exitCodes).toEqual([1])
  })

  it('reports a stray rejected promise the same way', async () => {
    const reported: Record<string, unknown>[] = []
    const exitCodes: number[] = []
    const { rejection } = install(reporterRecording(reported), exitCodes)
    rejection[0]!(new Error('nobody awaited me'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reported).toHaveLength(1)
    expect(String(reported[0]!.error)).toContain('nobody awaited me')
    expect(exitCodes).toEqual([1])
  })
})

/** Poll until `predicate` holds; the message names what we waited for. */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('run-log handshake (issue #56 review A1)', () => {
  /** A run that the agent is tailing: the log file exists. */
  async function seededRun(commandId: string) {
    const stateDir = await tempStateDir('rumaq-handshake')
    const paths = runLogPaths(stateDir, commandId)
    await mkdir(path.dirname(paths.logPath), { recursive: true })
    await writeFile(paths.logPath, '2026-11-09T01:52:41.000Z [pipeline] started\n')
    return { stateDir, paths }
  }

  it('derives the three paths from the state dir and the command id', () => {
    const paths = runLogPaths('/var/lib/rumaq-scraper', COMMAND_ID)
    expect(paths.logPath).toBe(`/var/lib/rumaq-scraper/runs/${COMMAND_ID}.log`)
    expect(paths.endPath).toBe(`${paths.logPath}.end`)
    expect(paths.drainingPath).toBe(`${paths.logPath}.draining`)
    expect(paths.drainedPath).toBe(`${paths.logPath}.drained`)
  })

  // Issue #81 D6: the marker write is atomic, so a crash leaves
  // `<marker>.<pid>.tmp` behind. The run-log prune has to name that temp as
  // the marker it belongs to — the builder and the recogniser are one
  // contract, and drift between them is how the temp leaks again.
  it('recognises the marker temp writeRunEnd leaves behind (issue #81 D6)', () => {
    const paths = runLogPaths('/var/lib/rumaq-scraper', COMMAND_ID)
    const temp = runLogMarkerTempPath(paths.endPath, 4242)
    expect(temp).toBe(`${paths.endPath}.4242.tmp`)
    expect(runLogMarkerOwner(temp)).toBe(paths.logPath)
    expect(runLogMarkerOwner(paths.endPath)).toBe(paths.logPath)
    expect(runLogMarkerOwner(paths.drainedPath)).toBe(paths.logPath)
    // Issue #90: the drain heartbeat is a marker too, and it is pruned with
    // its log like the other two (a file per drain would otherwise accumulate).
    expect(runLogMarkerOwner(paths.drainingPath)).toBe(paths.logPath)
    expect(runLogMarkerOwner(runLogMarkerTempPath(paths.drainingPath, 4100))).toBe(paths.logPath)
    expect(runLogMarkerOwner('run-1000.log.drainingish')).toBeNull()
  })

  // The dangerous direction is the other one: a rule one character too greedy
  // would delete a log (or a stranger's file) instead of a marker temp.
  it('never mistakes a log or a plain temp-looking name for a marker', () => {
    const paths = runLogPaths('/var/lib/rumaq-scraper', 'run-1000')
    expect(paths.logPath).toBe('/var/lib/rumaq-scraper/runs/run-1000.log')
    expect(runLogMarkerOwner(paths.logPath)).toBeNull()
    // A temp tail is not enough: only `<marker>.<pid>.tmp` belongs to a log.
    expect(runLogMarkerOwner('run-1000.log.4100.tmp')).toBeNull()
    expect(runLogMarkerOwner('notes.1000.tmp')).toBeNull()
    // The log's own digits are not a pid: the pid+tmp tail is taken from the end.
    expect(runLogMarkerOwner(runLogMarkerTempPath(paths.endPath, 4100))).toBe(paths.logPath)
    expect(runLogMarkerOwner(runLogMarkerTempPath(paths.drainedPath, 4100))).toBe(paths.logPath)
  })

  it('publishes the outcome in `.end` and reads it back', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    expect(await readRunEnd(paths)).toBeNull()
    expect(
      await writeRunEnd(paths, { status: 'failed', exitCode: 2, error: '  embedding quota  ' })
    ).toBe(true)
    expect(await readRunEnd(paths)).toEqual({
      status: 'failed',
      exitCode: 2,
      error: 'embedding quota',
    })
    // Not a partial file: whatever the agent reads is a complete outcome.
    expect(JSON.parse(await readFile(paths.endPath, 'utf8'))).toMatchObject({ exitCode: 2 })
  })

  it('treats an unreadable `.end` as absent instead of guessing', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    await writeFile(paths.endPath, '{"status":"success","exitCode":7}')
    expect(await readRunEnd(paths)).toBeNull()
    await writeFile(paths.endPath, 'not json')
    expect(await readRunEnd(paths)).toBeNull()
  })

  it('clears the heartbeat with the other markers when a new run starts', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    for (const marker of [paths.endPath, paths.drainingPath, paths.drainedPath]) {
      await writeFile(marker, 'stale')
    }
    expect(await clearRunHandshake(paths)).toBe(true)
    for (const marker of [paths.endPath, paths.drainingPath, paths.drainedPath]) {
      expect(existsSync(marker)).toBe(false)
    }
  })

  // Issue #90: the wait is a STALL bound, not a wall clock. The run renews it
  // while the agent's heartbeat advances, so a live-but-slow agent (a stalled
  // events POST, production 30 s) still delivers the tail; a dead one stops
  // beating and is bounded exactly as before.
  it('keeps waiting while the agent heartbeat advances past the window', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    const started = Date.now()
    const beating = setInterval(() => void writeRunDraining(paths), 25)
    const acking = setTimeout(() => void writeRunDrained(paths), 700)
    try {
      expect(await waitForRunDrained(paths, 200, 5)).toBe(true)
    } finally {
      clearInterval(beating)
      clearTimeout(acking)
    }
    // It waited well past its 200 ms patience: the beat renewed the window.
    expect(Date.now() - started).toBeGreaterThanOrEqual(600)
  })

  it('reports itself after a quiet window once the agent stops beating', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    // A stale heartbeat from an earlier invocation is not progress this wait
    // can credit: without new beats the window still expires.
    await writeRunDraining(paths)
    const started = Date.now()
    expect(await waitForRunDrained(paths, 60, 5)).toBe(false)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(55)
    expect(elapsed).toBeLessThan(2_000)
  })

  it('does not renew on progress when asked not to (the signal path)', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    const started = Date.now()
    const beating = setInterval(() => void writeRunDraining(paths), 10)
    try {
      // A stopping run keeps its hard bound: its supervisor is the deadline.
      expect(await waitForRunDrained(paths, 60, 5, { progress: false })).toBe(false)
    } finally {
      clearInterval(beating)
    }
    expect(Date.now() - started).toBeLessThan(300)
  })

  it('keeps the report with the agent when its events POST is slow (issue #90)', async () => {
    const { stateDir, paths } = await seededRun(COMMAND_ID)
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 300,
      pollMs: 5,
    })!
    const finishing = reporter.finish({ status: 'success', exitCode: 0, error: null })
    await waitFor(
      async () => (await readRunEnd(paths)) !== null,
      2_000,
      'the run to announce `.end`'
    )
    // The agent is alive and its events POST is stalled (30 s in production,
    // far past the run's 300 ms window): it renews the heartbeat while it
    // works, so the run must keep waiting instead of posting a finish the
    // Worker would refuse the late events for.
    const started = Date.now()
    const beating = setInterval(() => void writeRunDraining(paths), 30)
    await new Promise((resolve) => setTimeout(resolve, 900))
    clearInterval(beating)
    expect(api.posts).toHaveLength(0)
    await writeRunDrained(paths)
    expect(await finishing).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(850)
    // The ack landed, so the run never posted its own finish.
    expect(api.posts).toHaveLength(0)
  })

  // The ordering guarantee: the run that finished its log waits to be drained
  // instead of posting a finish the agent's next event batch would 409 on.
  it('leaves the report to the agent when the drain ack arrives', async () => {
    const { stateDir, paths } = await seededRun(COMMAND_ID)
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 5_000,
      pollMs: 5,
    })!
    const finishing = reporter.finish({ status: 'success', exitCode: 0, error: null })
    await waitFor(
      async () => (await readRunEnd(paths)) !== null,
      2_000,
      'the run to announce `.end`'
    )
    // The agent is still draining: the run must not have posted anything yet.
    expect(api.posts).toHaveLength(0)
    expect(await waitForRunDrained(paths, 10, 5)).toBe(false)
    await writeRunDrained(paths)
    expect(await finishing).toBe(true)
    // The agent's own finish is the only one; the run stays silent.
    expect(api.posts).toHaveLength(0)
  })

  it('reports itself when no agent answers the handshake (a deploy killed it)', async () => {
    const { stateDir } = await seededRun(COMMAND_ID)
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 30,
      pollMs: 5,
    })!
    const started = Date.now()
    expect(await reporter.finish({ status: 'failed', exitCode: 1, error: 'boom' })).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(25)
    expect(api.posts).toHaveLength(1)
    expect(api.posts[0]!.body).toMatchObject({ status: 'failed', exitCode: 1, error: 'boom' })
  })

  it('reports at once when no agent ever tailed the run (a direct CLI run)', async () => {
    const stateDir = await tempStateDir('rumaq-handshake-direct')
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT_MS,
      pollMs: 5,
    })!
    const started = Date.now()
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(api.posts).toHaveLength(1)
  })

  it('hands off on a signal too, and falls back to posting when unacked', async () => {
    const { stateDir, paths } = await seededRun(COMMAND_ID)
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 30,
      pollMs: 5,
    })!
    expect(await reporter.finishForSignal('SIGTERM')).toBe(true)
    expect(await readRunEnd(paths)).toMatchObject({
      status: 'failed',
      exitCode: 1,
      error: 'scrape terminated by SIGTERM before it finished',
    })
    expect(api.posts).toHaveLength(1)
  })
})
