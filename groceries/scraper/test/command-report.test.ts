// The run's own finish report (issue #56): the half of the deploy-safety fix
// that lives in the run. The point of these tests is that the report is a
// plain, bounded POST whose failure is never fatal — the run is already over
// when it happens, and the agent's backstop covers a miss.

import { appendFileSync, existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  clampScrapeError,
  clampScrapeExitCode,
  clearRunHandshake,
  commandEventsUrl,
  commandFinishUrl,
  createCommandReporter,
  createSignalReport,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DRAIN_MAX_WAIT_MS,
  deriveScrapeBase,
  FINISH_ERROR_MAX,
  FINISH_POST_TIMEOUT_MS,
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
import {
  RUN_TAIL_MAX_EVENTS,
  RUN_TAIL_MAX_LINE_BYTES,
  RUN_TAIL_READ_CHUNK_BYTES,
  createEventStamper,
  lineToEvent,
  readRunLogTail,
} from '../src/run-tail.js'
import { POST_ATTEMPTS, POST_TIMEOUT_MS } from '../src/util/post.js'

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

/**
 * A Worker stand-in with the two rules the real ingest routes enforce
 * (`appendScrapeEvents` / `finishScrapeCommand`): `(command_id, seq)` is the
 * event key with ON CONFLICT DO NOTHING, and events are refused once the
 * command is terminal. Arrival order is recorded so a test can prove the
 * events precede the finish.
 */
function fakeCommandWorker(seed: Array<ReturnType<typeof lineToEvent>> = []) {
  const events = new Map<number, ReturnType<typeof lineToEvent> & { order: number }>()
  for (const [index, event] of seed.entries()) events.set(event.seq, { ...event, order: index })
  let order = seed.length
  const finishes: Array<{
    body: Record<string, unknown>
    order: number
    auth: string | undefined
  }> = []
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      events?: Array<ReturnType<typeof lineToEvent>>
    } & Record<string, unknown>
    if (target.endsWith('/events')) {
      if (finishes.length > 0) {
        return new Response('{"error":"Command already finished"}', { status: 409 })
      }
      for (const event of body.events ?? []) {
        if (!events.has(event.seq)) events.set(event.seq, { ...event, order: order++ })
      }
      return new Response('{"ok":true}')
    }
    if (target.endsWith('/finish')) {
      finishes.push({
        body,
        order: order++,
        auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      })
      return new Response('{"ok":true}')
    }
    return new Response('{"error":"not found"}', { status: 404 })
  }
  return { fetch: fetch as typeof globalThis.fetch, events, finishes }
}

/** A command whose run log holds the lines the agent stopped short of. */
async function seededTailLog(commandId: string, lines: string[]) {
  const stateDir = await tempStateDir('rumaq-run-tail')
  const paths = runLogPaths(stateDir, commandId)
  await mkdir(path.dirname(paths.logPath), { recursive: true })
  await writeFile(paths.logPath, lines.length === 0 ? '' : `${lines.join('\n')}\n`)
  return { stateDir, paths }
}

describe('deriveScrapeBase / commandFinishUrl', () => {
  it('derives the scrape base from the ingest URL (same rule as the agent)', () => {
    expect(deriveScrapeBase(INGEST)).toBe('https://rumaq.ahaqqu.com/api/internal/scrape')
    expect(commandFinishUrl(INGEST, COMMAND_ID)).toBe(
      `https://rumaq.ahaqqu.com/api/internal/scrape/commands/${COMMAND_ID}/finish`
    )
    // Issue #105: the run posts its final tail on the same channel.
    expect(commandEventsUrl(INGEST, COMMAND_ID)).toBe(
      `https://rumaq.ahaqqu.com/api/internal/scrape/commands/${COMMAND_ID}/events`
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

/**
 * Record every `AbortSignal.timeout` a reporter's POSTs arm, then restore the
 * global. Issue #111 review B3: the policy claims must be pinned by the values
 * the code actually passes, not only by counting attempts.
 */
async function capturePostTimeouts(run: () => Promise<unknown>): Promise<number[]> {
  const timeouts: number[] = []
  const original = AbortSignal.timeout
  AbortSignal.timeout = ((ms: number) => {
    timeouts.push(ms)
    return original.call(AbortSignal, ms)
  }) as typeof AbortSignal.timeout
  try {
    await run()
  } finally {
    AbortSignal.timeout = original
  }
  return timeouts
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
      expect(await waitForRunDrained(paths, 200, 5)).toBe('drained')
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
    expect(await waitForRunDrained(paths, 60, 5)).toBe('quiet')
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
      expect(await waitForRunDrained(paths, 60, 5, { progress: false })).toBe('quiet')
    } finally {
      clearInterval(beating)
    }
    expect(Date.now() - started).toBeLessThan(300)
  })

  // Issue #102: progress renewal alone has no ceiling. An agent that keeps
  // beating but never settles (a retry loop, a stuck outbox flush) must be cut
  // off at the absolute cap, and the reporter must say so in the run log.
  it('caps the drain well above the quiet window but far below the run deadline', () => {
    // 30 s production POST × 3 attempts + backoff ≈ 93 s must fit; 8× the quiet
    // window is the deliberate small-multiple bound.
    expect(DRAIN_MAX_WAIT_MS).toBe(120_000)
    expect(DRAIN_MAX_WAIT_MS).toBeGreaterThanOrEqual(8 * DEFAULT_DRAIN_TIMEOUT_MS)
    expect(DRAIN_MAX_WAIT_MS).toBeLessThan(90 * 60 * 1000)
  })

  it('cuts a never-settling heartbeat off at the absolute cap', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    const started = Date.now()
    const beating = setInterval(() => void writeRunDraining(paths), 10)
    try {
      expect(await waitForRunDrained(paths, 50, 5, { maxWaitMs: 160 })).toBe('capped')
    } finally {
      clearInterval(beating)
    }
    const elapsed = Date.now() - started
    // It honoured the heartbeat past the 50 ms quiet window, then stopped at
    // the 160 ms cap instead of waiting for an ack that never comes.
    expect(elapsed).toBeGreaterThanOrEqual(150)
    expect(elapsed).toBeLessThan(2_000)
  })

  it('bounds a dead agent at the quiet window, not the absolute cap', async () => {
    const { paths } = await seededRun(COMMAND_ID)
    const started = Date.now()
    expect(await waitForRunDrained(paths, 60, 5, { maxWaitMs: 10_000 })).toBe('quiet')
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(55)
    expect(elapsed).toBeLessThan(2_000)
  })

  it('logs the typed "tail abandoned" warning before the fallback tail', async () => {
    const { stateDir, paths } = await seededRun(COMMAND_ID)
    // The production `log` is stderr, which the agent redirects into this same
    // file, so writing the captured line back is what makes the ordering
    // observable: `postTail` must read a log that already contains it.
    const lines: string[] = []
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: (message) => {
        lines.push(message)
        appendFileSync(paths.logPath, `${message}\n`)
      },
      // The heartbeat keeps the quiet window from ever expiring; only the cap
      // can end this wait.
      drainTimeoutMs: 50,
      drainMaxWaitMs: 160,
      pollMs: 5,
    })!
    const started = Date.now()
    const beating = setInterval(() => void writeRunDraining(paths), 10)
    try {
      expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    } finally {
      clearInterval(beating)
    }
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(150)
    expect(elapsed).toBeLessThan(2_000)
    const logged = lines.join('\n')
    // Exact ms text (issue #111 B2/review B3): a `toContain('tail abandoned
    // after')` alone would accept the old derived-seconds format.
    expect(logged).toContain(
      'tail abandoned after 160 ms of unbroken heartbeats — the run posts its own tail and finish'
    )
    // The run then owns the tail and the terminal state (issue #105), and the
    // warning is IN that tail: it was logged before `postTail` read the file.
    expect(api.posts.map((entry) => entry.url.split('/').pop())).toEqual(['events', 'finish'])
    const fallback = (api.posts[0]!.body as { events: Array<{ message: string }> }).events
    expect(fallback.map((event) => event.message)).toEqual([
      '2026-11-09T01:52:41.000Z [pipeline] started',
      logged,
    ])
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
    expect(await waitForRunDrained(paths, 10, 5)).toBe('quiet')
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
      // The cap is far away: a dead agent ends on the quiet window, not the cap.
      drainMaxWaitMs: 10_000,
      pollMs: 5,
    })!
    const started = Date.now()
    expect(await reporter.finish({ status: 'failed', exitCode: 1, error: 'boom' })).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(25)
    expect(Date.now() - started).toBeLessThan(2_000)
    // Issue #105: the run owns the tail too — the seeded log line is posted as
    // events BEFORE the finish, not only the terminal state.
    expect(api.posts.map((post) => post.url.split('/').pop())).toEqual(['events', 'finish'])
    expect(api.posts[1]!.body).toMatchObject({ status: 'failed', exitCode: 1, error: 'boom' })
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
    // A failed run still posts its typed failure tail, then the finish (#105).
    expect(api.posts.map((entry) => entry.url.split('/').pop())).toEqual(['events', 'finish'])
  })
})

// Issue #137 (audit S3 + machine M2, "terminal is immutable"): the terminal
// outcome is FIRST-WRITER-WINS. `.end` is published once and never replaced —
// a SIGTERM inside the drain window (a deploy, a stop, the agent's kill timer)
// must not turn a published run into `failed`, and every later poster
// republishes the recorded outcome (the Worker's 409 makes a repeat a no-op).
describe('the terminal outcome is first-writer-wins (issue #137, audit M2)', () => {
  // An empty run log: the handshake runs, but the rescue tail has nothing to
  // post, so every recorded request below is the finish itself.
  const emptyLog = () => seededTailLog(COMMAND_ID, [])

  it('writeRunEnd never replaces a published outcome (the first writer wins)', async () => {
    const { paths } = await emptyLog()
    expect(await writeRunEnd(paths, { status: 'success', exitCode: 0, error: null })).toBe(true)
    // A second publication — the signal path's `failed` — confirms the marker
    // is in place (the handshake can go on) but must not touch what it says.
    expect(await writeRunEnd(paths, { status: 'failed', exitCode: 1, error: 'late signal' })).toBe(
      true
    )
    expect(await readRunEnd(paths)).toEqual({ status: 'success', exitCode: 0, error: null })
  })

  it('a SIGTERM after `.end` keeps the published run published (the S3 scenario)', async () => {
    const { stateDir, paths } = await emptyLog()
    // The run reached its finish and published success; the deploy's SIGTERM
    // lands while that finish is still inside the drain window.
    await writeRunEnd(paths, { status: 'success', exitCode: 0, error: null })
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
    })!
    expect(await reporter.finishForSignal('SIGTERM')).toBe(true)
    // `.end` still says success — the run was published, not failed ...
    expect(await readRunEnd(paths)).toEqual({ status: 'success', exitCode: 0, error: null })
    // ... and the one attempt a stopping run gets posts exactly that outcome.
    expect(api.posts).toHaveLength(1)
    expect(api.posts[0]!.body).toEqual({ status: 'success', exitCode: 0, error: null })
  })

  it('a finish after `.end` reposts the recorded outcome instead of its own', async () => {
    const { stateDir, paths } = await emptyLog()
    // The signal path published the stop first (M2 row 3); a late finish — the
    // crash handler catching a throw inside the drain window, say — must
    // reuse the published outcome, never rewrite it with its own.
    await writeRunEnd(paths, {
      status: 'failed',
      exitCode: 1,
      error: 'scrape terminated by SIGTERM before it finished',
    })
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
    })!
    expect(await reporter.finish({ status: 'failed', exitCode: 1, error: 'kaboom' })).toBe(true)
    expect(await readRunEnd(paths)).toMatchObject({
      error: 'scrape terminated by SIGTERM before it finished',
    })
    expect(api.posts[0]!.body).toMatchObject({
      status: 'failed',
      exitCode: 1,
      error: 'scrape terminated by SIGTERM before it finished',
    })
  })

  it('the drain-window race ends in one outcome: finish publishes, the signal republishes it', async () => {
    const { stateDir, paths } = await emptyLog()
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 50,
      pollMs: 5,
    })!
    // finish() is the first terminal writer: its `.end` is up before the
    // signal starts, and the heartbeat keeps its drain window open — exactly
    // the deploy window the S3 finding describes.
    const finishing = reporter.finish({ status: 'success', exitCode: 0, error: null })
    await waitFor(
      async () => (await readRunEnd(paths)) !== null,
      2_000,
      'the run to publish `.end`'
    )
    const published = await stat(paths.endPath)
    const beating = setInterval(() => void writeRunDraining(paths), 10)
    try {
      expect(await reporter.finishForSignal('SIGTERM')).toBe(true)
    } finally {
      clearInterval(beating)
    }
    expect(await finishing).toBe(true)
    // Terminal is immutable: the marker is the same file, unmodified ...
    const after = await stat(paths.endPath)
    expect(after.ino).toBe(published.ino)
    expect(after.mtimeMs).toBe(published.mtimeMs)
    expect(await readRunEnd(paths)).toEqual({ status: 'success', exitCode: 0, error: null })
    // ... and both posters — the signal's reuse and finish's own — agree on
    // the one outcome, with no event batch between them (an empty log).
    expect(api.posts.length).toBeGreaterThan(0)
    expect(api.posts.map((entry) => entry.url.split('/').pop())).toEqual(['finish', 'finish'])
    for (const entry of api.posts) {
      expect(entry.body).toEqual({ status: 'success', exitCode: 0, error: null })
    }
  })
})

// Issue #105: the run's own final tail. The trigger is routine — a CI deploy
// restarts the agent on every merge — and the operator summary is exactly what
// the handshake exists to keep, so the run must be able to deliver it without
// a live agent. The dedupe key is the Worker's: (command_id, seq), with seq the
// log's line number, so a line the agent already posted is a no-op.
describe('the run posts its own final tail (issue #105)', () => {
  const SUMMARY = [
    '2026-11-11T01:52:42.000Z [pipeline] superindo: 4 pages, 2 new, 18 items, 0 rejected',
    '2026-11-11T01:52:42.100Z [pipeline] match: 12 exact, 3 embedding, 1 ai, 0 review',
    '2026-11-11T01:52:42.500Z [pipeline] published 16 prices (FINAL SUMMARY)',
  ]

  it('delivers the tail exactly once when the agent was restarted mid-run', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, SUMMARY)
    // The agent posted line 0 before the restart took it away. The run owns
    // the rest of the log; line 0 must not be duplicated.
    const worker = fakeCommandWorker([lineToEvent(0, SUMMARY[0]!, 'stdout')])
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: worker.fetch,
      log: () => {},
      drainTimeoutMs: 30,
      pollMs: 5,
    })!
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)

    // Exactly the three lines, each once: seq 0 was already there (ON CONFLICT
    // DO NOTHING), seq 1 and 2 are the run's own batch.
    expect([...worker.events.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2])
    expect(worker.events.get(0)!.message).toContain('superindo: 4 pages')
    expect(worker.events.get(1)!.message).toContain('match: 12 exact')
    expect(worker.events.get(2)!.message).toContain('published 16 prices')
    expect(worker.finishes).toHaveLength(1)
    // Events before the terminal finish (the Worker 409s events afterwards).
    expect(
      [...worker.events.values()].every((event) => event.order < worker.finishes[0]!.order)
    ).toBe(true)
  })

  it('stays silent when the live agent acked the drain (no double post)', async () => {
    const { stateDir, paths } = await seededTailLog(COMMAND_ID, SUMMARY)
    const worker = fakeCommandWorker()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: worker.fetch,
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
    // The agent is alive and draining: the run must not post anything, not
    // even the idempotent batch, or a normal run would double the requests.
    expect(worker.events.size).toBe(0)
    expect(worker.finishes).toHaveLength(0)
    await writeRunDrained(paths)
    expect(await finishing).toBe(true)
    // The ack landed: the agent owns both the events and the finish.
    expect(worker.events.size).toBe(0)
    expect(worker.finishes).toHaveLength(0)
  })

  it('posts a failed run’s typed failure tail before its finish', async () => {
    const failure =
      '2026-11-11T01:52:42.500Z [scraper] scoped run failed (exit 1): ' +
      'PipelineFailure: Store failure(s): superindo: boom'
    const { stateDir } = await seededTailLog(COMMAND_ID, [...SUMMARY.slice(0, 2), failure])
    const worker = fakeCommandWorker()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: worker.fetch,
      log: () => {},
      drainTimeoutMs: 30,
      pollMs: 5,
    })!
    const error = 'Store failure(s): superindo: boom'
    expect(await reporter.finish({ status: 'failed', exitCode: 1, error })).toBe(true)

    expect(worker.events.size).toBe(3)
    expect(worker.events.get(2)!.message).toContain('scoped run failed (exit 1)')
    expect(worker.events.get(2)!.level).toBe('error')
    expect(worker.finishes).toHaveLength(1)
    expect(worker.finishes[0]!.body).toMatchObject({ status: 'failed', exitCode: 1, error })
    expect(worker.finishes[0]!.auth).toBe('Bearer s3cret')
    expect(
      [...worker.events.values()].every((event) => event.order < worker.finishes[0]!.order)
    ).toBe(true)
  })

  // Issue #111 A5.2: the fallback batch's seqs must be the LOG's line indices,
  // not 0..99 of the window. A 130-line log makes the two unambiguous — the
  // window starts at seq 30 — which the real-bun deploy test's 2-line log
  // cannot show.
  it('numbers its fallback batch from the log origin, not from the window', async () => {
    const lines = Array.from({ length: 130 }, (_, index) => `line ${index}`)
    const { stateDir } = await seededTailLog(COMMAND_ID, lines)
    const worker = fakeCommandWorker()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: worker.fetch,
      log: () => {},
      drainTimeoutMs: 30,
      pollMs: 5,
    })!
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)

    expect(worker.events.size).toBe(RUN_TAIL_MAX_EVENTS)
    expect([...worker.events.keys()].sort((a, b) => a - b)).toEqual(
      Array.from({ length: RUN_TAIL_MAX_EVENTS }, (_, index) => index + 30)
    )
    expect(worker.events.has(29)).toBe(false)
    expect(worker.events.get(129)!.message).toBe('line 129')
  })

  // Issue #111 A5.2 (empty log): nothing to rescue, so the run must not send an
  // empty batch the schema (1..100 events) would reject — only the finish.
  it('posts no event batch for an empty log', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, [])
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
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    expect(api.posts.map((entry) => entry.url.split('/').pop())).toEqual(['finish'])
  })
})

describe('readRunLogTail (issue #105)', () => {
  it('numbers tail lines by their line in the whole log, so a shared line dedupes', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-numbering')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(logPath, 'zero\none\ntwo\n')
    const tail = await readRunLogTail(logPath, 2)
    expect(tail?.map((event) => event.seq)).toEqual([1, 2])
    expect(tail?.map((event) => event.message)).toEqual(['one', 'two'])
  })

  it('is bounded by the contract batch cap and keeps the newest lines', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-cap')
    const logPath = path.join(stateDir, 'run.log')
    const lines = Array.from({ length: 150 }, (_, index) => `line ${index}`)
    await writeFile(logPath, `${lines.join('\n')}\n`)
    const tail = await readRunLogTail(logPath)
    expect(tail).toHaveLength(RUN_TAIL_MAX_EVENTS)
    expect(tail![0]!.seq).toBe(50)
    expect(tail![tail!.length - 1]!.message).toBe('line 149')
  })

  // Issue #111 A5.2: 100/101 is where an off-by-one would drop the oldest line
  // or renumber the window; an empty log is the "nothing to tail" case. These
  // were only covered indirectly (150 lines, and the 2-line real-bun deploy
  // test, which cannot tell global from tail-relative numbering).
  it('returns the whole log at exactly the 100-line batch cap', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-100')
    const logPath = path.join(stateDir, 'run.log')
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`)
    await writeFile(logPath, `${lines.join('\n')}\n`)
    const tail = await readRunLogTail(logPath)
    expect(tail).toHaveLength(RUN_TAIL_MAX_EVENTS)
    expect(tail!.map((event) => event.seq)).toEqual(lines.map((_, index) => index))
    expect(tail![0]!.message).toBe('line 0')
    expect(tail![99]!.message).toBe('line 99')
  })

  it('drops exactly the oldest line at 101 and keeps the true indices', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-101')
    const logPath = path.join(stateDir, 'run.log')
    const lines = Array.from({ length: 101 }, (_, index) => `line ${index}`)
    await writeFile(logPath, `${lines.join('\n')}\n`)
    const tail = await readRunLogTail(logPath)
    expect(tail).toHaveLength(RUN_TAIL_MAX_EVENTS)
    expect(tail!.map((event) => event.seq)).toEqual(
      Array.from({ length: RUN_TAIL_MAX_EVENTS }, (_, index) => index + 1)
    )
    expect(tail![0]!.message).toBe('line 1')
    expect(tail![99]!.message).toBe('line 100')
  })

  it('treats an empty log as zero events, not as a missing log', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-empty')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(logPath, '')
    expect(await readRunLogTail(logPath)).toEqual([])
    // The other "no tail" case stays distinct: the file was never there.
    expect(await readRunLogTail(path.join(stateDir, 'missing.log'))).toBeNull()
  })

  // Issue #111 A4: the reader streams the log instead of materialising it. A
  // 19.5 MB log cost 41 ms and +23 MB RSS when read whole; this synthetic
  // ~5.8 MB log is the same shape. seq and the timestamp floor must not depend
  // on size: the window keeps its true line indices, and the floor from line 0
  // (far in the future) still clamps every window line.
  it('walks a multi-megabyte log with the same seq and floor semantics', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-large')
    const logPath = path.join(stateDir, 'run.log')
    const lineCount = 100_000
    const filler = 'x'.repeat(48)
    const head = '2099-01-01T00:00:00.000Z [pipeline] head floor'
    const body = Array.from({ length: lineCount - 1 }, (_, index) => `${filler} ${index}`)
    await writeFile(logPath, [head, ...body].join('\n') + '\n')
    const tail = await readRunLogTail(logPath)
    expect(tail).toHaveLength(RUN_TAIL_MAX_EVENTS)
    expect(tail![0]!.seq).toBe(lineCount - RUN_TAIL_MAX_EVENTS)
    expect(tail![tail!.length - 1]!.seq).toBe(lineCount - 1)
    expect(tail![tail!.length - 1]!.message).toBe(`${filler} ${lineCount - 2}`)
    // Every window line is prefixless and inherits the head's 2099 floor: only
    // a pass over the whole head can produce that stamp.
    expect(new Set(tail!.map((event) => event.ts))).toEqual(new Set(['2099-01-01T00:00:00.000Z']))
  })

  // Issue #111 A4: lines are split on bytes at chunk boundaries, so a
  // multibyte character can straddle one and a line must not be cut there.
  // The `é` starts at the last byte of the first 64 KiB chunk and ends in the
  // next, while the line itself is well under RUN_TAIL_MAX_LINE_BYTES — so this
  // exercises the assembly path, not the per-line cap.
  it('keeps lines whole across read-chunk boundaries', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-chunk')
    const logPath = path.join(stateDir, 'run.log')
    // First line ends so the second starts at byte 65001; 534 `b`s put the
    // first byte of `é` at 65535, i.e. the last byte of the first read chunk.
    const first = 'a'.repeat(RUN_TAIL_READ_CHUNK_BYTES - 536)
    const straddler = `${'b'.repeat(534)}é${'c'.repeat(400)}`
    await writeFile(logPath, `${[first, straddler, 'after the boundary'].join('\n')}\n`)
    const tail = await readRunLogTail(logPath, 3)
    expect(tail?.map((event) => event.seq)).toEqual([0, 1, 2])
    expect(tail![1]!.message).toBe(straddler)
    expect(tail![2]!.message).toBe('after the boundary')
  })

  // Issue #111 review A3: a line is retained only up to RUN_TAIL_MAX_LINE_BYTES.
  // A newline-free log is the pathological case the cap exists for — the old
  // reader held it whole (and the streaming reader would have held it whole
  // too). seq, ts and the 8000-char message must still be exact, and the
  // level token in the dropped remainder must still be seen.
  it('bounds a newline-free log to the line cap and still sees its level token', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-newline-free')
    const logPath = path.join(stateDir, 'run.log')
    const prefix = '2026-11-11T01:52:42.000Z [pipeline] '
    // ~20 MB without a newline, then one normal line: the cap must also reset
    // cleanly for the line after a truncated one.
    const huge = `${prefix}${'x'.repeat(20 * 1024 * 1024)}fail`
    await writeFile(logPath, `${huge}\nsecond line\n`)
    const tail = await readRunLogTail(logPath)
    expect(tail).toHaveLength(2)
    expect(tail!.map((event) => event.seq)).toEqual([0, 1])
    expect(tail![0]!.ts).toBe('2026-11-11T01:52:42.000Z')
    expect(tail![0]!.message).toBe(huge.slice(0, 8000))
    // `fail` sits ~20 MB past the retained prefix: only the dropped-byte scan
    // can produce the error level, and the retained prefix alone would be info.
    expect(tail![0]!.level).toBe('error')
    expect(tail![1]!.message).toBe('second line')
    expect(huge.length).toBeGreaterThan(RUN_TAIL_MAX_LINE_BYTES)
  })

  // The agent's `pumpLines` emits every newline-terminated line and the final
  // unterminated remainder, never an extra empty line for a trailing newline.
  // The seq numbering only matches if this split does too.
  it('matches the agent line split exactly', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-split')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(logPath, 'a\n\nb')
    const tail = await readRunLogTail(logPath)
    expect(tail?.map((event) => event.message)).toEqual(['a', '', 'b'])
    expect(tail?.map((event) => event.seq)).toEqual([0, 1, 2])
  })

  // Issue #111 review A1': the cap cut is NOT aligned to the 64 KiB read
  // chunk, so the <= 4 retained bytes a straddling token needs may sit in an
  // earlier piece — or the cap may be filled exactly at a chunk boundary,
  // where no partial piece is ever seen. The scan's lookback must roll across
  // pieces, or the level silently flips to info for those alignments.
  for (const room of [0, 1, 2, 3]) {
    it(`keeps a truncated line’s level when the cap cut leaves ${room} byte(s) in its piece`, async () => {
      const stateDir = await tempStateDir(`rumaq-run-tail-cap-${room}`)
      const logPath = path.join(stateDir, 'run.log')
      // The truncated line starts `room` bytes past the second read chunk's
      // start minus 32 KiB, so its 32 KiB cap cut lands `room` bytes INTO the
      // second chunk: room = 0 is the exact chunk boundary.
      const lineStart = RUN_TAIL_READ_CHUNK_BYTES / 2 + room
      const first = 'a'.repeat(lineStart - 1)
      // The token straddles the cut with room + 1 chars retained, so the old
      // <= 4-bytes-of-this-piece lookback is always one char short.
      const tokenStart = RUN_TAIL_MAX_LINE_BYTES - (room + 1)
      const huge = `${'x'.repeat(tokenStart)}error${'y'.repeat(1_000)}`
      await writeFile(logPath, `${first}\n${huge}\nafter\n`)
      const tail = await readRunLogTail(logPath, 2)
      expect(tail?.map((event) => event.seq)).toEqual([1, 2])
      expect(tail![0]!.message).toBe(huge.slice(0, 8000))
      expect(tail![0]!.level).toBe('error')
      expect(tail![1]!.message).toBe('after')
    })
  }

  it('is null when no log was tailed (a direct CLI run)', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-missing')
    expect(await readRunLogTail(path.join(stateDir, 'missing.log'))).toBeNull()
  })
})

// Issue #111 A3: the rescue tail is the one request that fires only when the
// network is degraded, so it must not be the weakest one in the handshake. It
// uses the agent's events-batch policy; only the signal path keeps one short
// attempt (a stopping run must not hold the box).
describe('the rescue tail POST policy (issue #111 A3)', () => {
  const ONE_LINE = ['2026-11-11T01:52:42.000Z [pipeline] published 16 prices']

  it('shares the agent’s events-batch policy (30 s × 3), not 10 s × 1', () => {
    // The single source is util/post.ts; the agent's postTimeoutMs and this
    // rescue both read it, so the two cannot drift.
    expect(POST_TIMEOUT_MS).toBe(30_000)
    expect(POST_ATTEMPTS).toBe(3)
    // The terminal report keeps its shorter timeout: the run is going away,
    // and the finish is idempotent.
    expect(FINISH_POST_TIMEOUT_MS).toBe(10_000)
  })

  it('retries a failed rescue batch instead of giving up after one attempt', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, ONE_LINE)
    let eventAttempts = 0
    const seen: string[] = []
    const fetch = async (url: string | URL | Request) => {
      const target = String(url)
      seen.push(target.split('/').pop()!)
      if (target.endsWith('/events')) {
        eventAttempts++
        // The degraded network that ended the drain: the first attempts fail.
        if (eventAttempts < POST_ATTEMPTS) throw new Error('fetch failed: ECONNRESET')
      }
      return new Response('{"ok":true}')
    }
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: fetch as typeof globalThis.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
      postSleep: async () => {},
    })!
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    expect(eventAttempts).toBe(POST_ATTEMPTS)
    // Every rescue attempt precedes the finish: the terminal state still goes
    // out exactly once, after the tail.
    expect(seen).toEqual([...Array.from({ length: POST_ATTEMPTS }, () => 'events'), 'finish'])
  })

  it('holds a rescue attempt to the agent’s 30 s and the finish to 10 s', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, ONE_LINE)
    const api = fakeApi()
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: api.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
    })!
    const timeouts = await capturePostTimeouts(() =>
      reporter.finish({ status: 'success', exitCode: 0, error: null })
    )
    expect(timeouts).toEqual([POST_TIMEOUT_MS, FINISH_POST_TIMEOUT_MS])
  })

  it('keeps the signal rescue to one short attempt (a stopping run must stop)', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, ONE_LINE)
    let eventAttempts = 0
    const fetch = async (url: string | URL | Request) => {
      if (String(url).endsWith('/events')) {
        eventAttempts++
        return new Response('nope', { status: 503 })
      }
      return new Response('{"ok":true}')
    }
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: fetch as typeof globalThis.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
      postSleep: async () => {},
    })!
    const timeouts = await capturePostTimeouts(async () => {
      expect(await reporter.finishForSignal('SIGTERM')).toBe(true)
    })
    // The supervisor is stopping us: a 30 s × 3 tail would be SIGKILLed by
    // systemd before it landed, taking the finish with it. Both posts keep the
    // finish's 10 s per-attempt timeout.
    expect(eventAttempts).toBe(1)
    expect(timeouts).toEqual([FINISH_POST_TIMEOUT_MS, FINISH_POST_TIMEOUT_MS])
  })

  // The crash handler calls `finish(outcome, 1)` because a dying run must not
  // hold the box. That urgency has to cover the rescue as well, or a crash
  // would spend the full 93 s chain before its one finish attempt.
  it('shortens the rescue when the caller says the run is already going down', async () => {
    const { stateDir } = await seededTailLog(COMMAND_ID, ONE_LINE)
    let eventAttempts = 0
    const fetch = async (url: string | URL | Request) => {
      if (String(url).endsWith('/events')) eventAttempts++
      return new Response('nope', { status: 503 })
    }
    const reporter = createCommandReporter({
      commandId: COMMAND_ID,
      stateDir,
      env: ENV,
      fetch: fetch as typeof globalThis.fetch,
      log: () => {},
      drainTimeoutMs: 20,
      pollMs: 5,
      postSleep: async () => {},
    })!
    const timeouts = await capturePostTimeouts(async () => {
      expect(await reporter.finish({ status: 'failed', exitCode: 1, error: 'kaboom' }, 1)).toBe(
        false
      )
    })
    // A dying run gets the short timeout on both posts, not just fewer
    // attempts: 1 × 30 s would still be longer than the base 1 × 10 s.
    expect(eventAttempts).toBe(1)
    expect(timeouts).toEqual([FINISH_POST_TIMEOUT_MS, FINISH_POST_TIMEOUT_MS])
  })
})

describe('event timestamp ordering (issue #106)', () => {
  // The fallback reads the log at FINISH time — later than every prefix it
  // contains. A floor seeded from this clock would pin the whole tail, so the
  // tests pass it deliberately (review A1).
  const finishClock = () => new Date('2026-11-11T03:00:00Z')

  it('clamps the tail ts monotonic with seq, carrying the floor from the log head', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-ts')
    const logPath = path.join(stateDir, 'run.log')
    // The QA #103 shape: a later line carries an EARLIER prefix. The head's
    // floor is .600Z (seq 0); seq 1's .596Z is clamped to it. The window then
    // starts at seq 2, whose .500Z is still clamped to .600Z — the floor is
    // derived from the whole log, not from the window, so the run's fallback
    // batch stamps a line exactly as the agent would have.
    await writeFile(
      logPath,
      [
        '2026-11-11T01:52:42.600Z [pipeline] head-one',
        '2026-11-11T01:52:42.596Z [pipeline] head-two (flushed late)',
        '2026-11-11T01:52:42.500Z [pipeline] tail-one',
        '2026-11-11T01:52:42.700Z [pipeline] tail-two',
      ].join('\n') + '\n'
    )
    const tail = await readRunLogTail(logPath, 2, finishClock)
    expect(tail?.map((line) => line.seq)).toEqual([2, 3])
    expect(tail?.map((line) => line.ts)).toEqual([
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:42.700Z',
    ])
  })

  // Review A1: a prefixless FIRST line used to become the floor via now() (the
  // finish clock), which then re-stamped every later line — including lines the
  // agent had already posted — to the finish instant.
  it('never seeds the fallback floor from the finish clock (prefixless first line)', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-prefixless-first')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(
      logPath,
      [
        'warn: runtime warning before the first log line',
        '2026-11-11T01:52:42.600Z [pipeline] three',
        '2026-11-11T01:52:42.596Z [pipeline] four (flushed late)',
        '2026-11-11T01:52:43.100Z [pipeline] five',
      ].join('\n') + '\n'
    )
    const tail = await readRunLogTail(logPath, 100, finishClock)
    // The leading line has no log stamp: it takes the reporter clock and does
    // NOT raise the floor.
    expect(tail?.[0]!.ts).toBe('2026-11-11T03:00:00.000Z')
    // Every prefixed line keeps its REAL stamp. Before the fix all four ts were
    // 03:00:00.000Z.
    expect(tail?.slice(1).map((line) => line.ts)).toEqual([
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:43.100Z',
    ])
  })

  it('keeps a per-line reporter clock for a fully prefixless log', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-prefixless-all')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(logPath, 'warn: one\nwarn: two\nwarn: three\n')
    // No line has a log stamp, so there is no floor to propagate: each line
    // takes the reporter clock as read, never one shared stamp.
    const times = ['2026-11-11T01:00:00Z', '2026-11-11T01:00:01Z', '2026-11-11T01:00:02Z']
    let index = 0
    const tail = await readRunLogTail(logPath, 100, () => new Date(times[index++] ?? times[2]!))
    expect(tail?.map((line) => line.ts)).toEqual([
      '2026-11-11T01:00:00.000Z',
      '2026-11-11T01:00:01.000Z',
      '2026-11-11T01:00:02.000Z',
    ])
  })

  it('keeps the real floor when the prefixless line sits only in the skipped head', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-prefixless-head')
    const logPath = path.join(stateDir, 'run.log')
    await writeFile(
      logPath,
      [
        'warn: runtime warning before the first log line',
        '2026-11-11T01:52:42.600Z [pipeline] head',
        '2026-11-11T01:52:42.500Z [pipeline] tail-one',
        '2026-11-11T01:52:43.100Z [pipeline] tail-two',
      ].join('\n') + '\n'
    )
    // The window is the last two lines; the old head walk consulted the finish
    // clock on the prefixless head line and pinned every window event.
    const tail = await readRunLogTail(logPath, 2, finishClock)
    expect(tail?.map((line) => line.seq)).toEqual([2, 3])
    expect(tail?.map((line) => line.ts)).toEqual([
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:43.100Z',
    ])
  })

  // The cross-reporter claim this PR makes — "a line both reporters carry gets
  // the same ts" — had no test, which is how A1 slipped through. The agent
  // recursion (one stamper from line 0 on its READ clock) and the run's finish
  // fallback (head floor + window on the FINISH clock) must agree on a shared
  // log, including through prefixless lines and a zone-offset prefix.
  it('stamps every line identically to the agent recursion on the same log', async () => {
    const stateDir = await tempStateDir('rumaq-run-tail-identity')
    const logPath = path.join(stateDir, 'run.log')
    const lines = [
      '2026-11-11T01:52:42.600Z [pipeline] three',
      'warn: prefixless line after a floor inherits it',
      '2026-11-11T01:52:42.596Z [pipeline] four (flushed late)',
      '2026-11-11T01:52:43.100Z [pipeline] five',
      '2026-11-11T08:52:44+07:00 [pipeline] six (offset = 01:52:44Z)',
      'warn: another prefixless line',
    ]
    await writeFile(logPath, lines.join('\n') + '\n')
    const agent = createEventStamper(() => new Date('2026-11-11T01:52:45Z'))
    const agentEvents = lines.map((line, index) => agent.stamp(index, line, 'stdout'))
    const tail = await readRunLogTail(logPath, lines.length, finishClock)
    expect(tail).toHaveLength(lines.length)
    for (const [index, event] of (tail ?? []).entries()) {
      expect(event.seq).toBe(index)
      expect(event.ts).toBe(agentEvents[index]!.ts)
      expect(event.message).toBe(agentEvents[index]!.message)
    }
    // The log-derived chain is monotonic with seq (the offset line included)
    // and the prefixless lines inherit the stamp of the line before them.
    expect(tail?.map((line) => line.ts)).toEqual([
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:43.100Z',
      '2026-11-11T08:52:44+07:00',
      '2026-11-11T08:52:44+07:00',
    ])
  })
})
