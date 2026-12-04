// Scrape agent tests (docs/plan/scrape-now.md §2) — URL derivation, config
// resolution, event shaping, and the full command lifecycle (claim → spawn →
// stream → finish) with the spawn and fetch seams faked. Timers are kept
// long/never-firing; the line-count cadence and the final drain do the work.
//
// Issue #56 adds the deploy-safety tests at the bottom: the run log that
// replaces the child pipe, a run that outlives the agent that spawned it (a
// real agent process is SIGTERMed mid-run and the fake run still reports its
// finish), and the run.lock invariant that two runs still cannot overlap.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import {
  agentConfigFromEnv,
  defaultSpawn,
  deriveScrapeBase,
  followLogFile,
  lineToEvent,
  pollOnce,
  pruneRunLogs,
  runCommand,
  runLogPath,
  RUN_EXIT_GRACE_MS,
  RUN_KILL_WAIT_MS,
  type AgentChild,
  type AgentConfig,
  type AgentSpawn,
} from '../src/agent.js'
import {
  createCommandReporter,
  DEFAULT_DRAIN_TIMEOUT_MS,
  FINISH_POST_TIMEOUT_MS,
  runLogMarkerTempPath,
} from '../src/command-report.js'
import { createEventStamper } from '../src/run-tail.js'
import {
  clearRunLockMetadataSync,
  defaultLockProbe,
  processParentPid,
  readRunLockMetadata,
  writeRunLockMetadata,
} from '../src/run-lock.js'
import { POST_ATTEMPTS, POST_TIMEOUT_MS } from '../src/util/post.js'

import { deadPid } from './support/dead-pid.js'
import { tempStateDir } from './support/temp-dir.js'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const AGENT_ENTRY = path.resolve(SRC_DIR, '../src/agent.ts')
const REPORTER_MODULE = pathToFileURL(path.resolve(SRC_DIR, '../src/command-report.ts')).href
const FLOCK = '/usr/bin/flock'

/**
 * The bun binary, for the tests that run a real agent/run child. The suite is
 * executed by `vp test`, whose worker is plain node — process.execPath is NOT
 * bun, and the sources import `./x.js` (resolved to `./x.ts` only by bun).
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

// One state dir for the whole file: runCommand now creates <stateDir>/runs for
// the run log (#56), and a test must never point that at the real /srv.
const stateDir = await tempStateDir('rumaq-agent')

const baseConfig: AgentConfig = {
  scrapeBase: 'https://api.example.com/api/internal/scrape',
  secret: 's3cret',
  distDir: '/srv/dist',
  stateDir,
  bunPath: '/usr/bin/bun',
  flockPath: FLOCK,
  lockPath: path.join(stateDir, 'run.lock'),
  lockWaitSec: 1800,
  pollMs: 15_000,
  runDeadlineMs: 90 * 60 * 1000,
  childTimeoutMs: 120 * 60 * 1000,
  maxBufferBytes: 512 * 1024,
  maxBufferEvents: 5000,
  // Interval never fires inside a test — flushes are line-driven + final.
  flushIntervalMs: 60 * 60 * 1000,
  flushBatchLines: 25,
  postTimeoutMs: 5_000,
}

function textStream(lines: string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder()
  return (async function* () {
    for (const line of lines) yield encoder.encode(`${line}\n`)
  })()
}

type RecordedPost = { url: string; body: unknown; auth: string | undefined }

/** Fake fetch recording scrape events + finish posts; everything answers 200. */
function fakeApi() {
  const posts: RecordedPost[] = []
  const eventsBatches: Array<Array<{ seq: number; ts: string; message: string; level: string }>> =
    []
  const finishes: Array<Record<string, unknown>> = []
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const u = String(url)
    const body = init?.body ? JSON.parse(init.body as string) : null
    const auth = (init?.headers as Record<string, string>)?.Authorization
    if (u.endsWith('/events')) {
      posts.push({ url: u, body, auth })
      if (!Array.isArray(body?.events)) throw new Error('events POST without events array')
      eventsBatches.push(body.events)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (u.endsWith('/finish')) {
      posts.push({ url: u, body, auth })
      finishes.push(body)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  }
  return { fetch, posts, eventsBatches, finishes }
}

function fakeSpawn(
  stdout: string[],
  stderr: string[] = [],
  exitCode: number | null = 0
): { spawn: AgentSpawn; commands: string[][]; killed: () => boolean } {
  const commands: string[][] = []
  let wasKilled = false
  const spawn: AgentSpawn = (cmd) => {
    commands.push(cmd)
    const child: AgentChild = {
      stdout: textStream(stdout),
      stderr: textStream(stderr),
      exited: new Promise((resolve) => {
        queueMicrotask(() => resolve(exitCode))
      }),
      kill: () => {
        wasKilled = true
      },
    }
    return child
  }
  return { spawn, commands, killed: () => wasKilled }
}

describe('deriveScrapeBase', () => {
  it('swaps the ingest route for the scrape base', () => {
    expect(deriveScrapeBase('https://rumaq.ahaqqu.com/api/internal/ingest/prices')).toBe(
      'https://rumaq.ahaqqu.com/api/internal/scrape'
    )
  })

  it('falls back to the origin for an unexpected path', () => {
    expect(deriveScrapeBase('https://rumaq.ahaqqu.com/other')).toBe(
      'https://rumaq.ahaqqu.com/other/api/internal/scrape'
    )
  })
})

describe('agentConfigFromEnv', () => {
  it('is null when the ingest env is unconfigured (idle box, no crash)', () => {
    expect(agentConfigFromEnv({})).toBeNull()
    expect(
      agentConfigFromEnv({ RUMAQ_INGEST_URL: 'https://x/api/internal/ingest/prices' })
    ).toBeNull()
  })

  it('derives the scrape base and the lock path from the standard env', () => {
    const config = agentConfigFromEnv({
      RUMAQ_INGEST_URL: 'https://rumaq.ahaqqu.com/api/internal/ingest/prices',
      RUMAQ_INGEST_SECRET: 'k',
    })
    expect(config!.scrapeBase).toBe('https://rumaq.ahaqqu.com/api/internal/scrape')
    expect(config!.lockPath).toBe('state/run.lock')
    expect(config!.pollMs).toBe(15_000)
    // Issue #54: the agent's hard kill sits 30 min outside RUN_DEADLINE_MS so
    // the pipeline's own fetch deadline is the graceful stop, not a SIGKILL.
    expect(config!.runDeadlineMs).toBe(90 * 60 * 1000)
    expect(config!.childTimeoutMs).toBe(120 * 60 * 1000)
    expect(config!.maxBufferBytes).toBe(512 * 1024)
    expect(config!.maxBufferEvents).toBe(5000)
    // Issue #111 review B3: the POST timeout must come from the shared scrape
    // policy, not a literal that silently stops tracking it.
    expect(config!.postTimeoutMs).toBe(POST_TIMEOUT_MS)
  })

  // Issue #111 review B3: an equality assertion cannot tell the shared constant
  // from a re-typed literal while both are 30_000. The config therefore takes
  // the policy through its seam; a hardcoded 30_000 fails this test.
  it('takes the POST timeout from the policy it is given, not a literal', () => {
    const config = agentConfigFromEnv(
      { RUMAQ_INGEST_URL: 'https://x/api/internal/ingest/prices', RUMAQ_INGEST_SECRET: 'k' },
      12_345
    )
    expect(config!.postTimeoutMs).toBe(12_345)
  })

  // Issue #111 review A1: the grace after the drain must cover the run's OWN
  // fallback report, because on the withheld-ack path that report starts one
  // quiet window after the agent stops beating and runs the rescue tail plus
  // the finish. Killing at the old 30 s cut it short.
  it('sizes the post-drain grace above the run’s whole fallback report', () => {
    const backoffMs = (attempts: number): number =>
      Array.from({ length: Math.max(0, attempts - 1) }, (_, index) => 1_000 * (index + 1)).reduce(
        (total, wait) => total + wait,
        0
      )
    const fallbackReportMs =
      DEFAULT_DRAIN_TIMEOUT_MS +
      POST_ATTEMPTS * POST_TIMEOUT_MS +
      backoffMs(POST_ATTEMPTS) +
      POST_ATTEMPTS * FINISH_POST_TIMEOUT_MS +
      backoffMs(POST_ATTEMPTS)
    expect(RUN_EXIT_GRACE_MS).toBeGreaterThanOrEqual(fallbackReportMs)
    // The post-kill wait is a separate bound, not a second grace: if it ever
    // grew past the grace, a run that ignores SIGTERM would hold the agent's
    // poll loop longer after the kill than before it.
    expect(RUN_KILL_WAIT_MS).toBeLessThan(RUN_EXIT_GRACE_MS)
  })

  it('derives the stale-lock threshold and child kill from RUN_DEADLINE_MS', () => {
    const config = agentConfigFromEnv({
      RUMAQ_INGEST_URL: 'https://x/api/internal/ingest/prices',
      RUMAQ_INGEST_SECRET: 'k',
      RUN_DEADLINE_MS: '1800000',
    })
    expect(config!.runDeadlineMs).toBe(30 * 60 * 1000)
    expect(config!.childTimeoutMs).toBe(60 * 60 * 1000)
    // Same strict parse as the pipeline: a `30m` typo is 30 minutes, not 30 ms
    // (which would make the agent kill a healthy holder).
    const typo = agentConfigFromEnv({
      RUMAQ_INGEST_URL: 'https://x/api/internal/ingest/prices',
      RUMAQ_INGEST_SECRET: 'k',
      RUN_DEADLINE_MS: '30m',
    })
    expect(typo!.runDeadlineMs).toBe(90 * 60 * 1000)
    expect(typo!.childTimeoutMs).toBe(120 * 60 * 1000)
  })

  it('honors RUMAQ_SCRAPER_STATE_DIR and RUMAQ_SCRAPER_DIST_DIR', () => {
    const config = agentConfigFromEnv({
      RUMAQ_INGEST_URL: 'https://x/api/internal/ingest/prices',
      RUMAQ_INGEST_SECRET: 'k',
      RUMAQ_SCRAPER_STATE_DIR: '/var/lib/rumaq-scraper',
      RUMAQ_SCRAPER_DIST_DIR: '/srv/rumaq-scraper/dist',
    })
    expect(config!.stateDir).toBe('/var/lib/rumaq-scraper')
    expect(config!.distDir).toBe('/srv/rumaq-scraper/dist')
    expect(config!.lockPath).toBe('/var/lib/rumaq-scraper/run.lock')
  })
})

describe('lineToEvent', () => {
  it('uses the scraper log ISO prefix as the event timestamp', () => {
    const event = lineToEvent(3, '2026-10-28T01:02:03.123Z [pipeline] hello', 'stdout')
    expect(event).toEqual({
      seq: 3,
      ts: '2026-10-28T01:02:03.123Z',
      level: 'info',
      message: '2026-10-28T01:02:03.123Z [pipeline] hello',
    })
  })

  it('stamps stderr lines and /error|fail/i matches as errors', () => {
    expect(lineToEvent(0, 'boom', 'stderr').level).toBe('error')
    expect(lineToEvent(1, '2026-10-28T01:00:00Z [x] Error: nope', 'stdout').level).toBe('error')
    expect(lineToEvent(2, 'pipeline failed for superindo', 'stdout').level).toBe('error')
    expect(lineToEvent(3, 'all good', 'stdout').level).toBe('info')
  })

  it('falls back to now() for unprefixed lines and truncates to 8000 chars', () => {
    const event = lineToEvent(0, 'plain line', 'stdout', () => new Date('2026-10-28T09:09:09Z'))
    expect(event.ts).toBe('2026-10-28T09:09:09.000Z')
    expect(lineToEvent(0, 'x'.repeat(9000), 'stdout').message).toHaveLength(8000)
  })

  // Issue #106: the log's ISO prefixes are not monotonic — one file holds both
  // stdio streams, stderr is unbuffered while stdout is buffered, so a line
  // stamped 4 ms earlier can reach the file after one stamped later (QA #103:
  // seq 17 at .596Z after seq 14–16 at .600Z). seq is the file order and stays
  // authoritative; the emitted ts never moves backwards.
  it('clamps ts forward when the line prefix predates the previous event', () => {
    const event = lineToEvent(
      17,
      '2026-11-11T01:52:42.596Z [pipeline] buffered stdout flushed late',
      'stdout',
      () => new Date('2026-11-11T02:00:00Z'),
      '2026-11-11T01:52:42.600Z'
    )
    expect(event.ts).toBe('2026-11-11T01:52:42.600Z')
    expect(event.seq).toBe(17)
    expect(event.message).toContain('flushed late')
  })

  it('keeps a line ts at or after the floor — equal is not backwards', () => {
    const floor = '2026-11-11T01:52:42.600Z'
    expect(lineToEvent(1, `${floor} [x] a`, 'stdout', undefined, floor).ts).toBe(floor)
    expect(lineToEvent(2, '2026-11-11T01:52:42.601Z [x] b', 'stdout', undefined, floor).ts).toBe(
      '2026-11-11T01:52:42.601Z'
    )
  })

  it('stamps a prefixless line with the previous event ts, not the read clock', () => {
    // Raw stderr lines (a CLI guard, a signal report) carry no prefix; the run
    // and the agent must derive the same stamp for the same line, so the floor
    // wins over `now()`.
    const event = lineToEvent(
      4,
      '[scraper] raw stderr line',
      'stderr',
      () => new Date('2026-11-11T03:00:00Z'),
      '2026-11-11T01:52:42.600Z'
    )
    expect(event.ts).toBe('2026-11-11T01:52:42.600Z')
    expect(event.level).toBe('error')
  })

  // Issue #106 review A1: only a line's OWN ISO prefix may become the clamp
  // floor. A prefixless line takes the reporter clock and must never raise the
  // floor — the run's fallback reads the log at FINISH time, later than every
  // prefix, so seeding the floor from `now()` would pin the whole tail.
  it('never lets a prefixless line become the clamp floor', () => {
    const stamper = createEventStamper(() => new Date('2026-11-11T03:00:00Z'))
    const warning = stamper.stamp(0, 'warn: runtime warning before the first log line', 'stderr')
    // No prefix has been seen yet: the line takes the reporter clock...
    expect(warning.ts).toBe('2026-11-11T03:00:00.000Z')
    // ...and the next prefixed line keeps its own real stamp, not the finish
    // clock. This is the exact A1 reproduction.
    expect(stamper.stamp(1, '2026-11-11T01:52:42.600Z [pipeline] three', 'stdout').ts).toBe(
      '2026-11-11T01:52:42.600Z'
    )
    expect(stamper.stamp(2, '2026-11-11T01:52:42.596Z [pipeline] four', 'stdout').ts).toBe(
      '2026-11-11T01:52:42.600Z'
    )
    expect(stamper.stamp(3, '2026-11-11T01:52:43.100Z [pipeline] five', 'stdout').ts).toBe(
      '2026-11-11T01:52:43.100Z'
    )
  })

  it('orders a zone-offset prefix by its real instant, not its wall-clock digits', () => {
    // `2026-11-11T08:52:41+07:00` IS 01:52:41Z. A truncated prefix parsed as
    // UTC would look ~7 h later than the Z lines and pin them (review A1's
    // second trigger).
    const stamper = createEventStamper()
    expect(stamper.stamp(0, '2026-11-11T08:52:41+07:00 [x] a', 'stdout').ts).toBe(
      '2026-11-11T08:52:41+07:00'
    )
    expect(stamper.stamp(1, '2026-11-11T01:52:42.000Z [x] b', 'stdout').ts).toBe(
      '2026-11-11T01:52:42.000Z'
    )
    // 08:52:40+07:00 is 01:52:40Z — EARLIER than the floor, so it is clamped
    // forward instead of looking ~7 h later.
    expect(stamper.stamp(2, '2026-11-11T08:52:40+07:00 [x] c', 'stdout').ts).toBe(
      '2026-11-11T01:52:42.000Z'
    )
  })
})

describe('runCommand lifecycle', () => {
  const command = { id: 'cmd-1', stores: ['superindo', 'astro'], createdAt: '2026-10-28T01:00:00Z' }

  it('spawns flock-wrapped index.js with the scoped stores and finishes success', async () => {
    const api = fakeApi()
    const { spawn, commands } = fakeSpawn([
      '2026-10-28T01:00:01Z [pipeline] starting',
      '2026-10-28T01:00:05Z [pipeline] done',
    ])
    await runCommand(command, baseConfig, {
      fetch: api.fetch,
      spawn,
      now: () => new Date('2026-10-28T01:00:00Z'),
      log: () => {},
    })

    expect(commands).toHaveLength(1)
    expect(commands[0]).toEqual([
      FLOCK,
      '-w',
      '1800',
      path.join(stateDir, 'run.lock'),
      '/usr/bin/bun',
      '/srv/dist/index.js',
      '--publish',
      '--stores=superindo,astro',
      `--state-dir=${stateDir}`,
      // Issue #56: the run reports its own finish, so the agent is no longer
      // the only thing keeping the command row out of `running` forever.
      '--command-id=cmd-1',
    ])

    // Events streamed with monotonic seqs and the bearer secret.
    const allEvents = api.eventsBatches.flat()
    expect(allEvents.map((e) => e.seq)).toEqual([0, 1])
    expect(allEvents[1]!.message).toBe('2026-10-28T01:00:05Z [pipeline] done')
    expect(api.posts.every((p) => p.auth === 'Bearer s3cret')).toBe(true)
    expect(api.posts.every((p) => p.url.startsWith(baseConfig.scrapeBase))).toBe(true)

    // Exactly one finish: success, exit 0, nothing truncated.
    expect(api.finishes).toHaveLength(1)
    expect(api.finishes[0]).toEqual({
      status: 'success',
      exitCode: 0,
      error: null,
      logTruncated: false,
    })
  })

  // Issue #106: seq is the file order and the only ordering key. The log's own
  // ISO prefixes can go backwards (stderr is unbuffered, stdout is buffered, so
  // a line stamped .596Z can land after one stamped .600Z). The feed must not
  // inherit that: from the first log-derived stamp on, ts is non-decreasing
  // with seq, across batch boundaries too. The one documented exception is a
  // prefixless line BEFORE that first stamp: it takes the reporter clock (seq 0
  // here, 02:00:00Z, later than the log's 01:52:42Z) and does not seed the
  // floor, so it can sit outside the log clock — see docs/DEPLOY.md.
  it('posts event timestamps monotonic with seq from seq 1 — seq 0 is the leading-prefixless exception (issue #106)', async () => {
    const dir = await tempStateDir('rumaq-agent-ts-order')
    const api = fakeApi()
    const { spawn } = fakeSpawn([
      // Review A1: a prefixless line before the first ISO prefix takes the
      // reporter clock and must not become the floor (which would pin the rest
      // of the feed to it).
      'warn: runtime warning before the first log line',
      '2026-11-11T01:52:42.600Z [pipeline] three',
      '2026-11-11T01:52:42.596Z [pipeline] four (buffered stdout)',
      '2026-11-11T01:52:42.600Z [pipeline] five',
    ])
    // One line per batch, so the rule is proven ACROSS batches — the running
    // floor, not just per-batch sorting.
    await runCommand(
      { ...command, id: 'cmd-ts-order' },
      { ...baseConfig, stateDir: dir, flushBatchLines: 1 },
      {
        fetch: api.fetch,
        spawn,
        now: () => new Date('2026-11-11T02:00:00Z'),
        log: () => {},
      }
    )
    const events = api.eventsBatches.flat()
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3])
    expect(events.map((event) => event.ts)).toEqual([
      // Prefixless, no floor yet: the agent's own clock — and seq 1 keeps its
      // real prefix instead of inheriting this.
      '2026-11-11T02:00:00.000Z',
      '2026-11-11T01:52:42.600Z',
      // Its own prefix is .596Z; the floor from seq 1 (.600Z) wins.
      '2026-11-11T01:52:42.600Z',
      '2026-11-11T01:52:42.600Z',
    ])
    // The contract is "non-decreasing from the first log-derived stamp": every
    // line after the leading prefixless one climbs or holds.
    const logStamps = events.slice(1).map((event) => Date.parse(event.ts))
    for (let index = 1; index < logStamps.length; index++) {
      expect(logStamps[index]!).toBeGreaterThanOrEqual(logStamps[index - 1]!)
    }
    // And seq 0 is explicitly the documented exception: it is LATER than the
    // first log stamp and still did not seed the floor (a re-seeded floor would
    // have pinned seq 1–3 to 02:00:00Z, which the array above rejects).
    expect(Date.parse(events[0]!.ts)).toBeGreaterThan(logStamps[0]!)
    // The clamp never rewrites seq (the dedupe key) or the line itself.
    expect(events[2]!.seq).toBe(2)
  })

  // Issue #90: the run's wait is progress-based, so the agent must publish
  // progress while it drains — at once, before the first (possibly slow) POST.
  it('publishes the drain heartbeat the run renews its wait on (issue #90)', async () => {
    const dir = await tempStateDir('rumaq-agent-heartbeat')
    const api = fakeApi()
    const { spawn } = fakeSpawn(['2026-10-28T01:00:01Z [pipeline] starting'])
    await runCommand(
      { ...command, id: 'cmd-heartbeat' },
      { ...baseConfig, stateDir: dir },
      {
        fetch: api.fetch,
        spawn,
        log: () => {},
      }
    )
    const heartbeatPath = `${runLogPath(dir, 'cmd-heartbeat')}.draining`
    await waitFor(() => existsSync(heartbeatPath), 2_000, 'the drain heartbeat')
    // Content is a wall-clock stamp (a human `cat`s it); the run reads mtime.
    expect((await readFile(heartbeatPath, 'utf8')).trim()).toMatch(/^\d+$/)
  })

  it('renews the drain heartbeat while an events POST stalls, so the run keeps waiting (issue #90)', async () => {
    // The #81 failure mode: the events POST is still in flight when the run's
    // 15 s patience would expire (production `postTimeoutMs` is 30 s). The
    // heartbeat must keep ADVANCING for as long as the drain is alive — one
    // beat at drain start would not tell a slow POST from a dead agent.
    const dir = await tempStateDir('rumaq-agent-heartbeat-renew')
    const seenSeqs: number[][] = []
    const finishes: Array<Record<string, unknown>> = []
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/events')) {
        await new Promise((resolve) => setTimeout(resolve, 2_500))
        seenSeqs.push(
          (JSON.parse(init!.body as string) as { events: Array<{ seq: number }> }).events.map(
            (event) => event.seq
          )
        )
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.endsWith('/finish')) {
        finishes.push(JSON.parse(init!.body as string) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }
    const commandId = 'cmd-heartbeat-renew'
    const heartbeatPath = `${runLogPath(dir, commandId)}.draining`
    const beats: number[] = []
    const sampler = setInterval(() => {
      try {
        beats.push(statSync(heartbeatPath).mtimeMs)
      } catch {
        // the drain has not started yet
      }
    }, 100)
    try {
      const { spawn } = fakeSpawn([
        '2026-10-28T01:00:01Z [pipeline] one',
        '2026-10-28T01:00:02Z [pipeline] two',
      ])
      await runCommand(
        { ...command, id: commandId },
        { ...baseConfig, stateDir: dir },
        { fetch, spawn, log: () => {} }
      )
    } finally {
      clearInterval(sampler)
    }
    // 2.5 s of stalled POST against a 1 s beat cadence: more than one distinct
    // mtime can only come from renewals DURING the stall.
    expect(new Set(beats).size).toBeGreaterThanOrEqual(2)
    expect(seenSeqs.flat()).toEqual([0, 1])
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({ status: 'success' })
  }, 20_000)

  it('classifies exit codes: 2 stays quota, a signal kill becomes 1', async () => {
    for (const [exit, expected] of [
      [2, { status: 'failed', exitCode: 2 }],
      [null, { status: 'failed', exitCode: 1 }],
      [7, { status: 'failed', exitCode: 1 }],
    ] as const) {
      const api = fakeApi()
      const { spawn } = fakeSpawn([], [], exit)
      await runCommand(command, baseConfig, { fetch: api.fetch, spawn, log: () => {} })
      expect(api.finishes[0]).toMatchObject(expected)
    }
  })

  it('surfaces the last error line as the finish error', async () => {
    const api = fakeApi()
    const { spawn } = fakeSpawn(
      ['2026-10-28T01:00:01Z ok'],
      [
        '2026-10-28T01:00:02Z [pipeline] store superindo failed: dead',
        '2026-10-28T01:00:03Z [pipeline] PipelineFailure: giving up',
      ],
      1
    )
    await runCommand(command, baseConfig, { fetch: api.fetch, spawn, log: () => {} })
    expect(api.finishes[0]).toMatchObject({
      status: 'failed',
      exitCode: 1,
      error: '2026-10-28T01:00:03Z [pipeline] PipelineFailure: giving up',
    })
  })

  it('fails fast without spawning when no claimed slug is valid', async () => {
    const api = fakeApi()
    const { spawn, commands } = fakeSpawn([])
    await runCommand(
      { id: 'cmd-2', stores: ['tokopedia', '../../etc'], createdAt: '2026-10-28T01:00:00Z' },
      baseConfig,
      { fetch: api.fetch, spawn, log: () => {} }
    )
    expect(commands).toHaveLength(0)
    expect(api.finishes[0]).toMatchObject({ status: 'failed', exitCode: 1 })
    expect(String(api.finishes[0]!.error)).toContain('no valid store slugs')
  })

  it('keeps the tail when the ring buffer overflows and flags logTruncated', async () => {
    const api = fakeApi()
    const { spawn } = fakeSpawn(
      Array.from({ length: 30 }, (_, i) => `line ${i}`) // > maxBufferEvents below
    )
    await runCommand(
      command,
      { ...baseConfig, maxBufferEvents: 10 },
      {
        fetch: api.fetch,
        spawn,
        log: () => {},
      }
    )
    // Seqs stay monotonic and gap-free (dropped head events keep their seqs):
    // the admin sees a contiguous tail plus the truncation flag.
    const seqs = api.eventsBatches.flat().map((e) => e.seq)
    expect(seqs).toEqual(seqs.slice().sort((a, b) => a - b))
    expect(api.finishes[0]).toMatchObject({ status: 'success', logTruncated: true })
  })

  it('retries a failed events POST and still drains everything (idempotent receiver)', async () => {
    let eventPostCalls = 0
    const finishes: Array<Record<string, unknown>> = []
    const seenSeqs: number[][] = []
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/events')) {
        eventPostCalls++
        const body = JSON.parse(init!.body as string)
        if (eventPostCalls === 1) return new Response('nope', { status: 503 })
        seenSeqs.push(body.events.map((e: { seq: number }) => e.seq))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.endsWith('/finish')) {
        finishes.push(JSON.parse(init!.body as string))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }

    const { spawn } = fakeSpawn(['a', 'b', 'c'])
    await runCommand(command, baseConfig, { fetch, spawn, log: () => {} })
    // First POST attempt failed (503), the retry drained all three lines.
    expect(eventPostCalls).toBeGreaterThanOrEqual(2)
    expect(seenSeqs.flat()).toEqual([0, 1, 2])
    expect(finishes[0]).toMatchObject({ status: 'success' })
  })

  it('takes over a stale lock before spawning and proceeds (issue #54)', async () => {
    const dir = await tempStateDir('rumaq-agent-lock')
    const lockPath = path.join(dir, 'run.lock')
    try {
      const startedAtMs = Date.parse('2026-11-08T13:00:00Z')
      await writeFile(lockPath, '')
      await writeRunLockMetadata(lockPath, {
        pid: 4242,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        runDeadlineMs: 90 * 60 * 1000,
        leaseUntilMs: startedAtMs + 90 * 60 * 1000,
        mode: 'nightly',
        host: 'test-box',
      })
      const api = fakeApi()
      const { spawn, commands } = fakeSpawn([])
      const signals: NodeJS.Signals[] = []
      let alive = true
      await runCommand(
        command,
        { ...baseConfig, lockPath },
        {
          fetch: api.fetch,
          spawn,
          log: () => {},
          lock: {
            now: () => startedAtMs + 12 * 60 * 60 * 1000,
            probe: async () => !alive,
            isAlive: () => alive,
            // Identity check: /proc says this pid started when the sidecar says.
            processStart: async () => startedAtMs,
            kill: (_pid, signal) => {
              signals.push(signal)
              alive = false
            },
            sleep: async () => {},
            termGraceMs: 0,
            releaseWaitMs: 0,
            pollMs: 0,
          },
        }
      )
      // The stale holder was signalled, the lock was re-probed and the run
      // proceeded — never a silent skip.
      expect(signals).toEqual(['SIGTERM'])
      expect(commands).toHaveLength(1)
      expect(commands[0]!.slice(0, 3)).toEqual([FLOCK, '-w', '1800'])
      expect(await readRunLockMetadata(lockPath)).toBeNull()
      expect(api.finishes[0]).toMatchObject({ status: 'success' })
    } finally {
      clearRunLockMetadataSync(lockPath)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not kill a live, young holder — the flock -w wrapper still blocks (issue #54)', async () => {
    const dir = await tempStateDir('rumaq-agent-lock')
    const lockPath = path.join(dir, 'run.lock')
    try {
      const startedAtMs = Date.parse('2026-11-08T13:00:00Z')
      await writeFile(lockPath, '')
      await writeRunLockMetadata(lockPath, {
        pid: 4243,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        runDeadlineMs: 90 * 60 * 1000,
        leaseUntilMs: startedAtMs + 90 * 60 * 1000,
        mode: 'nightly',
        host: 'test-box',
      })
      const api = fakeApi()
      const { spawn, commands } = fakeSpawn([])
      const signals: NodeJS.Signals[] = []
      await runCommand(
        command,
        { ...baseConfig, lockPath },
        {
          fetch: api.fetch,
          spawn,
          log: () => {},
          lock: {
            now: () => startedAtMs + 5 * 60 * 1000,
            probe: async () => false,
            isAlive: () => true,
            kill: (_pid, signal) => signals.push(signal),
          },
        }
      )
      expect(signals).toEqual([])
      expect(commands[0]!.slice(0, 3)).toEqual([FLOCK, '-w', '1800'])
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
    } finally {
      clearRunLockMetadataSync(lockPath)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('kills a wedged child at the hard timeout and finishes failed', async () => {
    const api = fakeApi()
    const commands: string[][] = []
    let killed = false
    const spawn: AgentSpawn = (cmd) => {
      commands.push(cmd)
      return {
        stdout: textStream([]),
        stderr: textStream([]),
        // Never resolves until killed — a wedged scrape.
        exited: new Promise<number | null>((resolve) => {
          const check = setInterval(() => {
            if (killed) {
              clearInterval(check)
              resolve(null)
            }
          }, 1)
        }),
        kill: () => {
          killed = true
        },
      }
    }
    await runCommand(
      command,
      { ...baseConfig, childTimeoutMs: 20 },
      {
        fetch: api.fetch,
        spawn,
        log: () => {},
      }
    )
    expect(killed).toBe(true)
    expect(api.finishes[0]).toMatchObject({ status: 'failed', exitCode: 1 })
    expect(String(api.finishes[0]!.error)).toContain('timeout')
  })

  // Issue #136 (audit S2, machine M1): the hard stop anchors at the RUN's
  // start — the moment the run.lock sidecar names a holder that descends from
  // THIS spawn — not at the spawn. The `flock -w` queue wait is the lock's
  // budget, not the run's (agentConfigFromEnv's childTimeoutMs doc,
  // docs/DEPLOY.md). Scaled proof: the run queues for 80ms of a 120ms budget,
  // then runs 80ms more. On the spawn anchor the kill fires 120ms after the
  // spawn — mid-run, 40ms before the run's natural end; anchored at the
  // sidecar's startedAtMs it fires 40ms AFTER the run already finished, so
  // the run keeps its full budget and reports success.
  it('anchors the hard stop at the run start the sidecar names, not the spawn (issue #136)', async () => {
    const dir = await tempStateDir('rumaq-agent-run-start')
    const lockPath = path.join(dir, 'run.lock')
    try {
      const wrapperPid = 999_001
      const holderPid = 999_002
      const api = fakeApi()
      let killed = false
      let resolveExited: (code: number | null) => void = () => {}
      const spawn: AgentSpawn = () => ({
        stdout: textStream(['2026-10-28T01:00:01Z [pipeline] ran to completion']),
        stderr: textStream([]),
        // "Queued" (the flock wrapper waiting) until the sidecar appears at
        // +80ms, running until the natural end at +160ms. A kill ends it too
        // — with null, like a signal — and `killed` is the assertion.
        exited: new Promise<number | null>((resolve) => {
          resolveExited = resolve
        }),
        kill: () => {
          killed = true
          resolveExited(null)
        },
        pid: wrapperPid,
      })
      setTimeout(() => resolveExited(0), 160)
      // The run acquires the lock 80ms into the queue and the holder writes
      // the sidecar right after (main.ts holdRunLockMetadata): startedAtMs is
      // the RUN's start the hard stop must anchor at.
      setTimeout(() => {
        void writeRunLockMetadata(lockPath, {
          pid: holderPid,
          startedAt: new Date().toISOString(),
          startedAtMs: Date.now(),
          runDeadlineMs: baseConfig.runDeadlineMs,
          leaseUntilMs: Date.now() + baseConfig.runDeadlineMs,
          mode: 'scoped',
          host: 'test-box',
        })
      }, 80)
      await runCommand(
        command,
        {
          ...baseConfig,
          stateDir: dir,
          lockPath,
          childTimeoutMs: 120,
          sidecarPollMs: 5,
          postReportGraceMs: 50,
        },
        {
          fetch: api.fetch,
          spawn,
          // The sidecar's holder's parent is THIS spawn's flock wrapper.
          lockHolderParent: async (pid) => (pid === holderPid ? wrapperPid : null),
          log: () => {},
        }
      )
      // Full budget from run start: no kill, and the run's own outcome wins.
      expect(killed).toBe(false)
      expect(api.finishes[0]).toMatchObject({ status: 'success', exitCode: 0, error: null })
    } finally {
      clearRunLockMetadataSync(lockPath)
    }
  })

  // Issue #136 (audit M1, queued → failed): a child that exits at or past the
  // flock wait budget with no sidecar ever naming this spawn's holder is a run
  // that never acquired run.lock — flock gave up. The report must say so
  // typed, not leave the operator a bare "scrape exited with code 1" that
  // reads like the scrape itself failed.
  it('reports the lock give-up as a typed failure, not a bare exit 1 (issue #136)', async () => {
    const dir = await tempStateDir('rumaq-agent-lock-wait')
    const lockPath = path.join(dir, 'run.lock')
    try {
      const api = fakeApi()
      const spawn: AgentSpawn = () => ({
        stdout: textStream([]),
        stderr: textStream([]),
        // `flock -w` gives up: the wrapper exits 1 at (scaled) lockWaitSec,
        // with no holder sidecar ever written (nothing acquired the lock).
        exited: new Promise<number | null>((resolve) => {
          setTimeout(() => resolve(1), 80)
        }),
        kill: () => {},
        pid: 999_003,
      })
      await runCommand(
        command,
        {
          ...baseConfig,
          stateDir: dir,
          lockPath,
          lockWaitSec: 0.05,
          childTimeoutMs: 60_000,
        },
        { fetch: api.fetch, spawn, log: () => {} }
      )
      expect(api.finishes).toHaveLength(1)
      expect(api.finishes[0]).toMatchObject({ status: 'failed', exitCode: 1 })
      expect(String(api.finishes[0]!.error)).toContain('lock wait exceeded')
    } finally {
      clearRunLockMetadataSync(lockPath)
    }
  })

  // Issue #136: the named fallback. A state dir that cannot carry the sidecar
  // (read-only) never names a holder, so the agent cannot anchor at the run's
  // start — the SPAWN anchor stays armed (the old bound), so a wedged child
  // is still killed, never waited on for ever.
  it('keeps the spawn-anchored kill when the state dir cannot carry a sidecar (issue #136 fallback)', async () => {
    const dir = await tempStateDir('rumaq-agent-readonly-fallback')
    try {
      const api = fakeApi()
      let killed = false
      let resolveExited: (code: number | null) => void = () => {}
      const spawn: AgentSpawn = () => ({
        stdout: textStream([]),
        stderr: textStream([]),
        exited: new Promise<number | null>((resolve) => {
          resolveExited = resolve
        }),
        kill: () => {
          killed = true
          resolveExited(null)
        },
        pid: 999_004,
      })
      // No writable sidecar, no run log: nothing in this state dir can name a
      // holder for the anchor to read.
      await chmod(dir, 0o500)
      const started = Date.now()
      try {
        await runCommand(
          command,
          {
            ...baseConfig,
            stateDir: dir,
            lockPath: path.join(dir, 'run.lock'),
            childTimeoutMs: 20,
            postReportGraceMs: 50,
          },
          { fetch: api.fetch, spawn, log: () => {} }
        )
      } finally {
        await chmod(dir, 0o700).catch(() => undefined)
      }
      // The spawn anchor fired at childTimeoutMs, not none and not the
      // holder's clock.
      expect(killed).toBe(true)
      expect(Date.now() - started).toBeGreaterThanOrEqual(15)
      expect(api.finishes[0]).toMatchObject({ status: 'failed', exitCode: 1 })
      expect(String(api.finishes[0]!.error)).toContain('timeout')
    } finally {
      await chmod(dir, 0o700).catch(() => undefined)
    }
  })

  // Issue #136: the anchor must never be stolen by a sidecar that does not
  // belong to THIS spawn — e.g. the nightly the run is queued behind. Its
  // startedAtMs is in the past; anchoring on it would fire the kill at once,
  // murdering the queued run instead of letting it wait out the lock.
  it('does not anchor the hard stop on another holder’s sidecar (issue #136)', async () => {
    const dir = await tempStateDir('rumaq-agent-other-holder')
    const lockPath = path.join(dir, 'run.lock')
    try {
      const startedAtMs = Date.now() - 5 * 60_000
      await writeFile(lockPath, '')
      await writeRunLockMetadata(lockPath, {
        pid: 4243,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        runDeadlineMs: baseConfig.runDeadlineMs,
        leaseUntilMs: startedAtMs + baseConfig.runDeadlineMs,
        mode: 'nightly',
        host: 'test-box',
      })
      const api = fakeApi()
      let killed = false
      let resolveExited: (code: number | null) => void = () => {}
      const spawn: AgentSpawn = () => ({
        stdout: textStream([]),
        stderr: textStream([]),
        exited: new Promise<number | null>((resolve) => {
          resolveExited = resolve
        }),
        kill: () => {
          killed = true
          resolveExited(null)
        },
        pid: 999_005,
      })
      const started = Date.now()
      await runCommand(
        command,
        { ...baseConfig, stateDir: dir, lockPath, childTimeoutMs: 20, postReportGraceMs: 50 },
        {
          fetch: api.fetch,
          spawn,
          // The holder's real parent (777) is not THIS spawn's wrapper.
          lockHolderParent: async (pid) => (pid === 4243 ? 777 : null),
          lock: { probe: async () => false, isAlive: () => true },
          log: () => {},
        }
      )
      // The spawn anchor fired (20ms in), not the holder's startedAtMs —
      // anchoring on that would have killed the queued run immediately.
      expect(killed).toBe(true)
      expect(Date.now() - started).toBeGreaterThanOrEqual(15)
      expect(api.finishes[0]).toMatchObject({ status: 'failed', exitCode: 1 })
      expect(String(api.finishes[0]!.error)).toContain('timeout')
    } finally {
      clearRunLockMetadataSync(lockPath)
    }
  })
})

describe('pollOnce', () => {
  it('returns false when the queue is empty', async () => {
    const fetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ command: null }), { status: 200 })
    const worked = await pollOnce(baseConfig, {
      fetch,
      spawn: fakeSpawn([]).spawn,
    })
    expect(worked).toBe(false)
  })

  it('claims and drives a command to completion', async () => {
    const finishes: Array<Record<string, unknown>> = []
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/next')) {
        return new Response(
          JSON.stringify({
            command: { id: 'cmd-9', stores: ['astro'], createdAt: '2026-10-28T01:00:00Z' },
          }),
          { status: 200 }
        )
      }
      if (u.endsWith('/finish')) {
        finishes.push(JSON.parse(init!.body as string))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const { spawn, commands } = fakeSpawn(['done'])
    const worked = await pollOnce(baseConfig, {
      fetch,
      spawn,
      log: () => {},
    })
    expect(worked).toBe(true)
    expect(commands[0]).toContain('--stores=astro')
    expect(finishes[0]).toMatchObject({ status: 'success', exitCode: 0 })
  })

  it('propagates HTTP failures (the loop logs + continues)', async () => {
    const fetch: typeof globalThis.fetch = async () => new Response('down', { status: 503 })
    await expect(
      pollOnce(baseConfig, {
        fetch,
        spawn: fakeSpawn([]).spawn,
      })
    ).rejects.toThrow('HTTP 503')
  })
})

describe('defaultSpawn (real process group)', () => {
  // Regression for the hard-kill path: the spawned command is `flock … bun …`,
  // and flock fork+exec's the scraper — a plain proc.kill() would orphan the
  // grandchild, which keeps the lock fd open and wedges the agent past the
  // timeout. The kill must reach the whole process GROUP.
  it('kills grandchildren, so close fires promptly', async () => {
    const dir = await tempStateDir('rumaq-agent-spawn')
    const child = defaultSpawn(['/bin/sh', '-c', 'sleep 30 & wait'], {
      env: {},
      logPath: path.join(dir, 'run.log'),
    })
    const closed = child.exited.then(() => true)
    await new Promise((resolve) => setTimeout(resolve, 150)) // let sh fork the sleep
    child.kill()
    const closedSoon = await Promise.race([
      closed,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 3000)),
    ])
    expect(closedSoon).toBe(true)
  }, 10_000)
})

describe('processParentPid (issue #136: the /proc ancestry the run-start anchor trusts)', () => {
  // The anchor is only as good as this read: the sidecar names the run holder,
  // and the holder's ppid is the one fact that proves the holder descends from
  // THIS spawn (the agent's flock wrapper). The parse is live /proc — Linux
  // only, like the deploy-safety tests; a fake cannot pin what /proc actually
  // prints.
  const canProc = process.platform === 'linux'

  it.skipIf(!canProc)(
    'reads a real child’s spawner as its ppid, through a comm with spaces and parens',
    async () => {
      // comm (stat field 2) is the executable's basename truncated to 15
      // characters and can contain spaces AND parens, so the parser must start
      // after the LAST ')'. A copy of sleep with such a name makes that the
      // real input, not a synthetic string.
      const found = spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' })
      const sleepBin = found.stdout.trim()
      if (sleepBin === '') throw new Error('no sleep binary for the /proc ppid probe')
      const dir = await tempStateDir('rumaq-agent-ppid')
      const weird = path.join(dir, 'weird (proc) name')
      await copyFile(sleepBin, weird)
      const child = spawn(weird, ['30'], { stdio: 'ignore' })
      if (child.pid === undefined) throw new Error(`could not spawn ${weird}`)
      try {
        // /proc/<pid>/stat exists from the fork on; the retry covers a slow
        // box, never a waiting process.
        let parent: number | null = null
        for (let attempt = 0; attempt < 20 && parent === null; attempt++) {
          parent = await processParentPid(child.pid)
          if (parent === null) await new Promise((resolve) => setTimeout(resolve, 25))
        }
        expect(parent).toBe(process.pid)
      } finally {
        child.kill('SIGKILL')
      }
    }
  )

  it.skipIf(!canProc)(
    'returns null for a dead pid (a vanished holder is never anchored on)',
    async () => {
      expect(await processParentPid(deadPid())).toBeNull()
    }
  )
})

// --- issue #56: a deploy must not kill the run --------------------------------

/** Poll until `predicate` is true; the failure message says what we waited for. */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function isAlive(pid: number | undefined): boolean {
  // pid 0 must never reach process.kill: signal 0 targets the CALLER's whole
  // process group (that mistake SIGKILLs the test runner).
  if (pid === undefined || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('followLogFile (issue #56: the run log replaces the child pipe)', () => {
  it('streams what the run appends and ends when the run exits', async () => {
    const dir = await tempStateDir('rumaq-run-log')
    const logPath = path.join(dir, 'run.log')
    await writeFile(logPath, 'first\n')
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const chunks: string[] = []
    const consumed = (async () => {
      for await (const chunk of followLogFile(logPath, done, 5)) {
        chunks.push(new TextDecoder().decode(chunk))
      }
    })()
    // Appended AFTER the follower started, like a live run.
    await waitFor(() => chunks.join('').includes('first'), 2000, 'the first chunk')
    await appendFile(logPath, 'second\n')
    await waitFor(() => chunks.join('').includes('second'), 2000, 'the appended line')
    finish()
    await consumed
    expect(chunks.join('')).toBe('first\nsecond\n')
  })

  it('ends instead of throwing when the run has no log file', async () => {
    const chunks: string[] = []
    for await (const chunk of followLogFile('/nonexistent/rumaq-run.log', Promise.resolve(), 1)) {
      chunks.push(String(chunk))
    }
    expect(chunks).toEqual([])
  })
})

describe('run logs (issue #56)', () => {
  it('names the log after the command and keeps a non-id id path-safe', () => {
    expect(runLogPath('/var/lib/rumaq-scraper', 'abc-123')).toBe(
      '/var/lib/rumaq-scraper/runs/abc-123.log'
    )
    const escaped = runLogPath('/s', '../../etc/passwd')
    expect(escaped.startsWith('/s/runs/')).toBe(true)
    expect(escaped).not.toContain('..')
  })

  it('prunes old run logs, keeping the newest N', async () => {
    const dir = await tempStateDir('rumaq-run-logs')
    const base = Date.parse('2026-11-09T00:00:00Z')
    for (let index = 0; index < 5; index++) {
      const file = path.join(dir, `run-${index}.log`)
      await writeFile(file, 'x')
      await utimes(file, new Date(base + index * 1000), new Date(base + index * 1000))
    }
    await pruneRunLogs(dir, 2)
    expect((await readdir(dir)).sort()).toEqual(['run-3.log', 'run-4.log'])
  })

  it('is a no-op when the run-log directory does not exist yet', async () => {
    await expect(pruneRunLogs('/nonexistent/rumaq-runs', 2)).resolves.toBeUndefined()
  })

  // The handshake markers (issue #56 A1, #90) are not logs: they belong to a
  // log and must go with it, or the run directory grows four files per run.
  it('prunes the handshake markers with their log, and orphans without one', async () => {
    const dir = await tempStateDir('rumaq-run-markers')
    const base = Date.parse('2026-11-09T00:00:00Z')
    for (let index = 0; index < 3; index++) {
      const file = path.join(dir, `run-${index}.log`)
      await writeFile(file, 'x')
      await utimes(file, new Date(base + index * 1000), new Date(base + index * 1000))
      await writeFile(`${file}.end`, '{}')
      await writeFile(`${file}.draining`, '0')
      await writeFile(`${file}.drained`, '')
    }
    // A marker left behind by a log that is already gone.
    await writeFile(path.join(dir, 'gone.log.end'), '{}')
    await writeFile(path.join(dir, 'gone.log.draining'), '0')
    await pruneRunLogs(dir, 1)
    expect((await readdir(dir)).sort()).toEqual([
      'run-2.log',
      'run-2.log.drained',
      'run-2.log.draining',
      'run-2.log.end',
    ])
  })

  // The marker write is atomic (`writeRunEnd`: write `<marker>.<pid>.tmp`,
  // then rename), so a crash between the two leaves the temp behind: one
  // wasted inode per crash, unbounded until the prune sweeps it (issue #81
  // D6). Only `.end` is written that way today — `.drained` is a plain write
  // — and the prune covers both temps with the same rule, so it never has to
  // know which marker is atomic.
  it('sweeps the atomic marker temps with their log, and orphans without one', async () => {
    const dir = await tempStateDir('rumaq-run-marker-temps')
    const base = Date.parse('2026-11-09T00:00:00Z')
    // Digit-heavy ids on purpose: the strip takes the trailing pid+tmp, and
    // must never mistake the log's own digits for it.
    for (let index = 0; index < 3; index++) {
      const file = path.join(dir, `run-${4100 + index}.log`)
      await writeFile(file, 'x')
      await utimes(file, new Date(base + index * 1000), new Date(base + index * 1000))
      await writeFile(runLogMarkerTempPath(`${file}.end`, 4100 + index), '{}')
      await writeFile(runLogMarkerTempPath(`${file}.draining`, 4100 + index), '0')
      await writeFile(runLogMarkerTempPath(`${file}.drained`, 4100 + index), '')
    }
    // Temps left behind by a log that is already gone.
    await writeFile(runLogMarkerTempPath(path.join(dir, 'gone.log.end'), 4242), '{}')
    await writeFile(runLogMarkerTempPath(path.join(dir, 'gone.log.draining'), 4242), '0')
    await writeFile(runLogMarkerTempPath(path.join(dir, 'gone.log.drained'), 4242), '')
    // Not a marker temp: the temp tail alone must never be enough to delete a
    // file — the one class of bug this rule can introduce.
    await writeFile(path.join(dir, 'notes.4242.tmp'), 'keep me')
    await pruneRunLogs(dir, 1)
    expect((await readdir(dir)).sort()).toEqual([
      'notes.4242.tmp',
      'run-4102.log',
      'run-4102.log.drained.4102.tmp',
      'run-4102.log.draining.4102.tmp',
      'run-4102.log.end.4102.tmp',
    ])
  })
})

type RecordedFinish = {
  commandId: string
  body: Record<string, unknown>
  auth: string | undefined
  /** Arrival number, shared with `accepted`/`refused` (the A1 ordering proof). */
  order: number
}
type RecordedEvent = { seq: number; message: string; order: number }

/**
 * A Worker stand-in for one claimed command, mirroring the two rules the real
 * routes enforce: `appendScrapeEvents` refuses events for a terminal command
 * (409 — the agent then gives up, it is not retryable) and
 * `finishScrapeCommand` accepts a terminal state.
 *
 * `accepted`/`refused` exist for issue #56 review A1: the run's own finish
 * must never overtake the agent's last event post, because the refusal is
 * silent and the line is gone from the admin's log.
 */
async function startFakeWorker(
  commandId: string,
  options: { eventsDelayMs?: number } = {}
): Promise<{
  url: string
  finishes: RecordedFinish[]
  accepted: RecordedEvent[]
  refused: RecordedEvent[]
  close: () => Promise<void>
}> {
  const finishes: RecordedFinish[] = []
  const accepted: RecordedEvent[] = []
  const refused: RecordedEvent[] = []
  // The Worker's event key is (command_id, seq) with ON CONFLICT DO NOTHING:
  // a run self-post that overlaps the agent's batch adds no second row (#105).
  const acceptedSeqs = new Set<number>()
  let terminal = false
  let order = 0
  const server: Server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += String(chunk)
    })
    request.on('end', () => {
      const url = request.url ?? ''
      response.setHeader('content-type', 'application/json')
      if (url === '/api/internal/scrape/next') {
        response.end(
          JSON.stringify({
            command: { id: commandId, stores: ['superindo'], createdAt: '2026-11-09T01:00:00Z' },
          })
        )
        return
      }
      const finish = /\/commands\/([^/]+)\/finish$/.exec(url)
      if (finish) {
        finishes.push({
          commandId: finish[1]!,
          body: JSON.parse(raw || '{}') as Record<string, unknown>,
          auth: request.headers.authorization,
          order: order++,
        })
        terminal = true
        response.end('{"ok":true}')
        return
      }
      if (url.endsWith('/events')) {
        const events = ((JSON.parse(raw || '{}') as { events?: Array<Record<string, unknown>> })
          .events ?? []) as Array<{ seq: number; message: string }>
        // The terminal guard is applied when the request is ANSWERED, and
        // `eventsDelayMs` stalls that answer (issue #81's reproduction: a
        // Worker that only notices a finish posted while a batch is in flight
        // once the batch has been outstanding past the run's ack window).
        const answer = () => {
          if (terminal) {
            refused.push(...events.map((event) => ({ ...event, order: order++ })))
            response.statusCode = 409
            response.end('{"error":"command already terminal"}')
            return
          }
          for (const event of events) {
            if (acceptedSeqs.has(event.seq)) continue
            acceptedSeqs.add(event.seq)
            accepted.push({ ...event, order: order++ })
          }
          response.end('{"ok":true}')
        }
        if (options.eventsDelayMs === undefined) answer()
        else setTimeout(answer, options.eventsDelayMs)
        return
      }
      response.statusCode = 404
      response.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    finishes,
    accepted,
    refused,
    // Drop keep-alive sockets too: a lingering one would keep `close()` (and
    // the test worker) waiting after the agent is killed.
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

describe('deploy safety (issue #56)', () => {
  const canRun = process.platform === 'linux' && BUN !== null

  // The incident, as a test: a run is in flight, the agent is stopped (a CI
  // deploy / config apply), and the run must survive, finish and report its
  // own terminal state. The run is a real detached child writing its log file
  // and posting its finish through the real reporter module; the agent is a
  // real agent process that is really SIGTERMed mid-run.
  it.skipIf(!canRun)(
    'a run outlives the agent that spawned it and reports its own finish',
    async () => {
      const dir = await tempStateDir('rumaq-agent-deploy')
      const runStateDir = path.join(dir, 'state')
      const distDir = path.join(dir, 'dist')
      await mkdir(distDir, { recursive: true })
      const commandId = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'
      // The fake run: a line, a pause long enough to be killed in, a second
      // line, then the real self-report. No scraping, no model calls.
      await writeFile(
        path.join(distDir, 'index.js'),
        [
          `import { writeFileSync } from 'node:fs'`,
          `const { createCommandReporter } = await import('${REPORTER_MODULE}')`,
          `const args = process.argv.slice(2)`,
          `const arg = (prefix) => {`,
          `  const found = args.find((value) => value.startsWith(prefix))`,
          `  return found === undefined ? undefined : found.slice(prefix.length)`,
          `}`,
          `const commandId = arg('--command-id=')`,
          `writeFileSync(arg('--state-dir=') + '/fixture.pid', String(process.pid))`,
          `const giveUp = setTimeout(() => process.exit(1), 15000)`,
          `giveUp.unref()`,
          `process.stdout.write(new Date().toISOString() + ' [pipeline] started\\n')`,
          `await new Promise((resolve) => setTimeout(resolve, 800))`,
          `process.stdout.write(new Date().toISOString() + ' [pipeline] scrape finished after the agent died\\n')`,
          `// The agent is dead in this test: the handshake's wait is capped short`,
          `// so the run reports itself after 500 ms instead of the 15 s default.`,
          `await createCommandReporter({ commandId, stateDir: arg('--state-dir='), drainTimeoutMs: 500 })`,
          `  .finish({ status: 'success', exitCode: 0, error: null })`,
          `clearTimeout(giveUp)`,
          `process.exit(0)`,
        ].join('\n')
      )

      const bun = BUN!
      const worker = await startFakeWorker(commandId)
      let agentOutput = ''
      const agent = spawn(bun, [AGENT_ENTRY], {
        env: {
          ...process.env,
          RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
          RUMAQ_INGEST_SECRET: 'deploy-secret',
          RUMAQ_SCRAPER_STATE_DIR: runStateDir,
          RUMAQ_SCRAPER_DIST_DIR: distDir,
          RUMAQ_SCRAPER_BUN_PATH: bun,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      agent.stdout?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      agent.stderr?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      const logPath = path.join(runStateDir, 'runs', `${commandId}.log`)
      let fixturePid = 0
      try {
        try {
          await waitFor(
            async () =>
              (await readFile(logPath, 'utf8').catch(() => '')).includes('[pipeline] started'),
            10_000,
            'the run to start'
          )
        } catch (cause) {
          throw new Error(`${String(cause)}\n--- agent output ---\n${agentOutput}`)
        }
        // The deploy: the agent is stopped. With the unit follow-up
        // (KillMode=process) systemd SIGTERMs only the main process, which is
        // exactly what this kill models.
        agent.kill('SIGTERM')
        await waitFor(() => !isAlive(agent.pid), 5000, 'the agent to die')
        try {
          await waitFor(
            () => worker.finishes.length > 0,
            10_000,
            'the run to report its own finish'
          )
        } catch (cause) {
          throw new Error(`${String(cause)}\n--- agent output ---\n${agentOutput}`)
        }

        // The row is terminal, with the run's own real exit status.
        expect(worker.finishes).toHaveLength(1)
        expect(worker.finishes[0]).toMatchObject({ commandId, auth: 'Bearer deploy-secret' })
        expect(worker.finishes[0]!.body).toMatchObject({
          status: 'success',
          exitCode: 0,
          error: null,
        })
        // The second line was written AFTER the agent died: the work kept
        // going instead of being killed with its supervisor.
        const log = await readFile(logPath, 'utf8')
        expect(log).toContain('[pipeline] started')
        expect(log).toContain('scrape finished after the agent died')
        // Issue #105: the run posted its own final tail, so the line written
        // after the agent died is in the feed exactly once and before the
        // finish — the deploy no longer loses the operator's summary.
        const messages = worker.accepted.map((event) => event.message)
        expect(messages).toHaveLength(2)
        expect(messages[0]).toContain('[pipeline] started')
        expect(
          messages.filter((message) => message.includes('scrape finished after the agent died'))
        ).toHaveLength(1)
        expect(worker.accepted.map((event) => event.seq).sort((a, b) => a - b)).toEqual([0, 1])
        expect(worker.accepted.every((event) => event.order < worker.finishes[0]!.order)).toBe(true)
        fixturePid = Number((await readFile(path.join(runStateDir, 'fixture.pid'), 'utf8')).trim())
        await waitFor(() => !isAlive(fixturePid), 5000, 'the run to exit')
      } finally {
        if (isAlive(agent.pid)) agent.kill('SIGKILL')
        if (isAlive(fixturePid)) {
          try {
            process.kill(fixturePid, 'SIGKILL')
          } catch {
            // Already gone.
          }
        }
        await worker.close()
      }
    },
    30_000
  )

  // Issue #56 review A1: with the agent alive, the run's own finish used to
  // overtake the agent's last event post. The Worker refuses events for a
  // terminal command (409, non-retryable), so the run's summary lines — the
  // per-store line, the match line, "published N prices" — were dropped on
  // EVERY normal run, silently, with `logTruncated` false. This test is the
  // ordering invariant: every line of the run log lands before the finish.
  it.skipIf(!canRun)(
    'posts the whole run log before the finish, so no event is refused',
    async () => {
      const dir = await tempStateDir('rumaq-agent-order')
      const runStateDir = path.join(dir, 'state')
      const distDir = path.join(dir, 'dist')
      await mkdir(distDir, { recursive: true })
      const commandId = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'
      const summary = [
        'superindo: 4 pages, 2 new, 18 items, 0 rejected',
        'match: 12 exact, 3 embedding, 1 ai, 0 review',
        'published 16 prices (FINAL SUMMARY)',
      ]
      // The fake run: a burst of lines (the store/match summaries) and then
      // its own finish, with no pause in between — the exact shape that lost
      // the tail: the finish is posted while the agent has not polled yet.
      await writeFile(
        path.join(distDir, 'index.js'),
        [
          `const { createCommandReporter } = await import('${REPORTER_MODULE}')`,
          `const args = process.argv.slice(2)`,
          `const arg = (prefix) => {`,
          `  const found = args.find((value) => value.startsWith(prefix))`,
          `  return found === undefined ? undefined : found.slice(prefix.length)`,
          `}`,
          `const commandId = arg('--command-id=')`,
          `for (let index = 0; index < 4; index++) {`,
          `  process.stdout.write(new Date().toISOString() + ' [pipeline] fetched page ' + index + '\\n')`,
          `}`,
          `for (const line of ${JSON.stringify(summary)}) {`,
          `  process.stdout.write(new Date().toISOString() + ' [pipeline] ' + line + '\\n')`,
          `}`,
          `const reporter = createCommandReporter({ commandId, stateDir: arg('--state-dir=') })`,
          `await reporter.finish({ status: 'success', exitCode: 0, error: null })`,
          `process.exit(0)`,
        ].join('\n')
      )

      const bun = BUN!
      const worker = await startFakeWorker(commandId)
      let agentOutput = ''
      const agent = spawn(bun, [AGENT_ENTRY], {
        env: {
          ...process.env,
          RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
          RUMAQ_INGEST_SECRET: 'order-secret',
          RUMAQ_SCRAPER_STATE_DIR: runStateDir,
          RUMAQ_SCRAPER_DIST_DIR: distDir,
          RUMAQ_SCRAPER_BUN_PATH: bun,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      agent.stdout?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      agent.stderr?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      try {
        try {
          await waitFor(
            () => agentOutput.includes(': finished success'),
            15_000,
            'the agent to drive the run to a terminal state'
          )
        } catch (cause) {
          throw new Error(
            `${String(cause)}\n--- agent output ---\n${agentOutput}\n` +
              `--- refused events ---\n${JSON.stringify(worker.refused, null, 2)}`
          )
        }
        // The A1 assertion: nothing was refused for a terminal command.
        expect(worker.refused).toEqual([])
        expect(worker.finishes).toHaveLength(1)
        expect(worker.finishes[0]!.body).toMatchObject({
          status: 'success',
          exitCode: 0,
          error: null,
        })
        // Every line landed, in order, and the finish is the LAST thing the
        // Worker saw (A1's ordering guarantee).
        const messages = worker.accepted.map((event) => event.message)
        expect(messages).toHaveLength(4 + summary.length)
        for (const [index, line] of summary.entries()) {
          expect(messages[4 + index]).toContain(line)
        }
        const finishOrder = worker.finishes[0]!.order
        expect(worker.accepted.every((event) => event.order < finishOrder)).toBe(true)
      } finally {
        if (isAlive(agent.pid)) agent.kill('SIGKILL')
        await worker.close()
      }
    },
    30_000
  )

  // Issue #90 (the gap #81 found): the Worker applies its terminal guard only
  // once the events POST has been outstanding past the run's ack window. With
  // a wall-clock ack the run gave up mid-POST, posted its own finish, and the
  // late events were refused — the tail was lost by a slow but ALIVE agent.
  // The agent renews a drain heartbeat while it works, so the run keeps
  // waiting and nothing is refused.
  it.skipIf(!canRun)(
    'keeps the tail when the agent is slow but alive (issue #90)',
    async () => {
      const dir = await tempStateDir('rumaq-agent-slow-drain')
      const runStateDir = path.join(dir, 'state')
      const distDir = path.join(dir, 'dist')
      await mkdir(distDir, { recursive: true })
      const commandId = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'
      const summary = [
        'superindo: 4 pages, 2 new, 18 items, 0 rejected',
        'match: 12 exact, 3 embedding, 1 ai, 0 review',
        'published 16 prices (FINAL SUMMARY)',
      ]
      // The drain window (3 s) is shorter than the stalled POST below (4 s) and
      // longer than the heartbeat cadence (1 s): only progress can bridge it.
      await writeFile(
        path.join(distDir, 'index.js'),
        [
          `const { createCommandReporter } = await import('${REPORTER_MODULE}')`,
          `const args = process.argv.slice(2)`,
          `const arg = (prefix) => {`,
          `  const found = args.find((value) => value.startsWith(prefix))`,
          `  return found === undefined ? undefined : found.slice(prefix.length)`,
          `}`,
          `const commandId = arg('--command-id=')`,
          `for (const line of ${JSON.stringify(summary)}) {`,
          `  process.stdout.write(new Date().toISOString() + ' [pipeline] ' + line + '\\n')`,
          `}`,
          `const reporter = createCommandReporter({`,
          `  commandId,`,
          `  stateDir: arg('--state-dir='),`,
          `  drainTimeoutMs: 3000,`,
          `})`,
          `await reporter.finish({ status: 'success', exitCode: 0, error: null })`,
          `process.exit(0)`,
        ].join('\n')
      )

      const bun = BUN!
      const worker = await startFakeWorker(commandId, { eventsDelayMs: 4000 })
      let agentOutput = ''
      const agent = spawn(bun, [AGENT_ENTRY], {
        env: {
          ...process.env,
          RUMAQ_INGEST_URL: `${worker.url}/api/internal/ingest/prices`,
          RUMAQ_INGEST_SECRET: 'slow-secret',
          RUMAQ_SCRAPER_STATE_DIR: runStateDir,
          RUMAQ_SCRAPER_DIST_DIR: distDir,
          RUMAQ_SCRAPER_BUN_PATH: bun,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      agent.stdout?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      agent.stderr?.on('data', (chunk) => {
        agentOutput += String(chunk)
      })
      try {
        try {
          await waitFor(
            () => agentOutput.includes(': finished success'),
            20_000,
            'the agent to drive the stalled run to a terminal state'
          )
        } catch (cause) {
          throw new Error(
            `${String(cause)}\n--- agent output ---\n${agentOutput}\n` +
              `--- refused events ---\n${JSON.stringify(worker.refused, null, 2)}`
          )
        }
        // The acceptance of #90: the run did not beat the agent to the finish,
        // so the whole tail landed — the old wall clock expired at 3 s, the
        // Worker's guard then refused this 4 s POST.
        expect(worker.refused).toEqual([])
        expect(worker.finishes).toHaveLength(1)
        expect(worker.finishes[0]!.body).toMatchObject({ status: 'success', exitCode: 0 })
        const messages = worker.accepted.map((event) => event.message)
        expect(messages).toHaveLength(summary.length)
        for (const [index, line] of summary.entries()) {
          expect(messages[index]).toContain(line)
        }
        // Every event precedes the single finish, still in order.
        expect(worker.accepted.every((event) => event.order < worker.finishes[0]!.order)).toBe(true)
      } finally {
        if (isAlive(agent.pid)) agent.kill('SIGKILL')
        await worker.close()
      }
    },
    30_000
  )

  // Invariant (c) of #56: the run, not the agent, holds run.lock — so the
  // nightly's `flock -n` and the next on-demand run still cannot overlap it,
  // and the exclusion survives the agent's death because the kernel holds it.
  it('cannot start a second run while the detached one is alive', async () => {
    const dir = await tempStateDir('rumaq-agent-lock-hold')
    const lockPath = path.join(dir, 'run.lock')
    await writeFile(lockPath, '')
    const holder = defaultSpawn([FLOCK, '-n', lockPath, '/bin/sh', '-c', 'sleep 30'], {
      env: {},
      logPath: path.join(dir, 'holder.log'),
    })
    try {
      await waitFor(
        async () => !(await defaultLockProbe(FLOCK)(lockPath)),
        5000,
        'the run to take run.lock'
      )
      const secondRun = await new Promise<number | null>((resolve) => {
        const child = spawn(FLOCK, ['-n', lockPath, 'true'], { stdio: 'ignore' })
        child.on('close', (code) => resolve(code))
      })
      expect(secondRun).not.toBe(0)
    } finally {
      holder.kill()
      await Promise.race([holder.exited, new Promise((resolve) => setTimeout(resolve, 3000))])
    }
    await waitFor(
      async () => await defaultLockProbe(FLOCK)(lockPath),
      5000,
      'the run to release run.lock'
    )
  }, 15_000)
})

describe('the handshake guards around a run (issue #56 review)', () => {
  /** A private state dir with this command's log, and optionally a stale pair. */
  async function seededRunLog(
    commandId: string,
    options: { staleMarkers?: boolean } = {}
  ): Promise<{ logPath: string; config: AgentConfig }> {
    const dir = await tempStateDir('rumaq-agent-handshake')
    const logPath = runLogPath(dir, commandId)
    await mkdir(path.dirname(logPath), { recursive: true })
    await writeFile(logPath, 'old run\n')
    if (options.staleMarkers) {
      await writeFile(`${logPath}.end`, '{"status":"failed","exitCode":1,"error":"stale"}')
      await writeFile(`${logPath}.drained`, '')
    }
    return {
      logPath,
      config: { ...baseConfig, stateDir: dir, lockPath: path.join(dir, 'run.lock') },
    }
  }

  /** A child that streams nothing and has already exited (or is killed on cue). */
  function silentChild(
    exitCode: number | null | 'never' = 0,
    onKill?: () => void
  ): { child: AgentChild; release: (code: number | null) => void } {
    let release: (code: number | null) => void = () => {}
    const exited =
      exitCode === 'never'
        ? new Promise<number | null>((resolve) => (release = resolve))
        : Promise.resolve(exitCode)
    return {
      release,
      child: {
        stdout: textStream([]),
        stderr: textStream([]),
        exited,
        kill: () => onKill?.(),
      },
    }
  }

  // A1's handshake is only sound if a marker can only ever mean THIS run: the
  // tailer stops at the first `.end` it sees (a stale one eats the new log),
  // and `handOff` trusts any `.drained` (a stale one lets the run skip its
  // own report and strand the row when no agent is left).
  it('clears both markers before spawning, so a stale pair cannot spoof the run', async () => {
    const { logPath, config } = await seededRunLog('stale-cmd', { staleMarkers: true })
    const api = fakeApi()
    let seen: boolean[] = []
    await runCommand(
      { id: 'stale-cmd', stores: ['superindo'], createdAt: '2026-11-09T01:00:00Z' },
      config,
      {
        fetch: api.fetch,
        spawn: () => {
          seen = [existsSync(`${logPath}.end`), existsSync(`${logPath}.drained`)]
          return silentChild(0).child
        },
        log: () => {},
      }
    )
    expect(seen).toEqual([false, false])
  })

  // The other half of the contract: the ack is what tells the run NOT to post,
  // so it may only be written after the agent's own finish landed. Without the
  // guard a refused finish leaves the row `running` for the Worker's 2 h sweep
  // — the exact stuck command #56 removes.
  it('does not ack when its own finish post was refused (the run must retry)', async () => {
    const { logPath, config } = await seededRunLog('noack-cmd')
    const api = fakeApi()
    const fetch = ((url: string, init?: RequestInit) =>
      String(url).endsWith('/finish')
        ? Promise.resolve(new Response('{"error":"refused"}', { status: 400 }))
        : api.fetch(url, init)) as typeof globalThis.fetch
    await runCommand(
      { id: 'noack-cmd', stores: ['superindo'], createdAt: '2026-11-09T02:00:00Z' },
      { ...config, postReportGraceMs: 40 },
      {
        fetch,
        spawn: () => {
          // The run's own reporter announces the outcome inside the run.
          writeFileSync(`${logPath}.end`, '{"status":"success","exitCode":0,"error":null}')
          return silentChild(0).child
        },
        log: () => {},
      }
    )
    expect(api.finishes).toHaveLength(0)
    expect(existsSync(`${logPath}.drained`)).toBe(false)
  })

  // Issue #105 review (A2): the ack tells the run it may stay silent, so it
  // must not be written on finish-success alone. If the final events flush
  // failed permanently, the finish must not be posted either: the Worker
  // refuses events for a terminal command, so the row would close before the
  // run could deliver the tail — the exact #105 loss through another door.
  // The run owns both when its events flush is not clean.
  it('leaves the tail and finish to the run when the events flush failed', async () => {
    const commandId = 'tail-owner-cmd'
    const { logPath, config } = await seededRunLog(commandId)
    const lines = [
      '2026-11-11T01:52:42.000Z [pipeline] superindo: 4 pages, 2 new',
      '2026-11-11T01:52:42.500Z [pipeline] published 16 prices (FINAL SUMMARY)',
    ]
    await writeFile(logPath, `${lines.join('\n')}\n`)
    let eventCalls = 0
    const finishes: Array<Record<string, unknown>> = []
    const agentFetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/events')) {
        eventCalls += 1
        // Permanent: a 4xx is not retried, so the batch stays pending.
        return new Response('{"error":"rejected"}', { status: 400 })
      }
      if (String(url).endsWith('/finish')) {
        // If this were posted, the Worker would make the command terminal and
        // the run's fallback events POST would be refused with 409.
        finishes.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response('{"ok":true}')
      }
      return new Response('{}', { status: 404 })
    }) as typeof globalThis.fetch
    const command = { id: commandId, stores: ['superindo'], createdAt: '2026-11-11T01:00:00Z' }
    const agentLog: string[] = []

    const running = runCommand(
      command,
      { ...config, postReportGraceMs: 100 },
      {
        fetch: agentFetch,
        spawn: () => {
          // The run announced `.end` and is waiting for the drain ack; its
          // stdout (the same lines) is what the agent tries to flush.
          writeFileSync(`${logPath}.end`, '{"status":"success","exitCode":0,"error":null}')
          return {
            stdout: textStream(lines),
            stderr: textStream([]),
            exited: Promise.resolve(0),
            kill: () => {},
          }
        },
        log: (message) => agentLog.push(message),
      }
    )
    // Start the real run-side reporter once the agent's drain is beating: it
    // is now waiting on exactly the ack the agent must withhold.
    await waitFor(() => existsSync(`${logPath}.draining`), 5_000, 'the agent drain heartbeat')
    const runApi = fakeApi()
    const reporter = createCommandReporter({
      commandId,
      stateDir: config.stateDir,
      env: {
        RUMAQ_INGEST_URL: 'https://api.example.com/api/internal/ingest/prices',
        RUMAQ_INGEST_SECRET: 'secret',
      },
      fetch: runApi.fetch,
      log: () => {},
      drainTimeoutMs: 100,
      pollMs: 5,
    })!
    expect(await reporter.finish({ status: 'success', exitCode: 0, error: null })).toBe(true)
    await running

    // The agent tried the events route and then left BOTH the finish and the
    // ack to the run: no `.drained`, and no terminal post that would 409 the
    // run's tail.
    expect(eventCalls).toBeGreaterThan(0)
    expect(finishes).toEqual([])
    expect(agentLog.join('\n')).toContain('leaving the finish and the drain ack to the run')
    // L2: the withheld path must not journal "finished success" — this agent
    // posted no terminal state, the run will.
    expect(agentLog.join('\n')).not.toContain('finished success')
    expect(existsSync(`${logPath}.drained`)).toBe(false)
    // The run took the fallback: its own tail events, then its finish.
    expect(runApi.posts.map((post) => post.url.split('/').pop())).toEqual(['events', 'finish'])
    const posted = (runApi.posts[0]!.body as { events: Array<{ message: string }> }).events
    expect(posted.map((event) => event.message)).toEqual(lines)
  })

  // "A run that hangs after its report is killed" (docs/DEPLOY.md) had no
  // test: deleting the kill left the whole suite green, and a wedged run
  // would then hold the agent's poll loop for as long as it liked.
  it('kills a run that hangs after its report, at the grace bound', async () => {
    const { logPath, config } = await seededRunLog('hang-cmd')
    const api = fakeApi()
    let killed = 0
    const started = Date.now()
    const { child, release } = silentChild('never', () => {
      killed += 1
      release(null)
    })
    await runCommand(
      { id: 'hang-cmd', stores: ['superindo'], createdAt: '2026-11-09T03:00:00Z' },
      { ...config, postReportGraceMs: 40 },
      {
        fetch: api.fetch,
        spawn: () => {
          writeFileSync(`${logPath}.end`, '{"status":"success","exitCode":0,"error":null}')
          return child
        },
        log: () => {},
      }
    )
    expect(killed).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(35)
    expect(api.finishes).toHaveLength(1)
    expect(existsSync(`${logPath}.drained`)).toBe(true)
  })
})

// Issue #219 (fill-phase toolkit): the re-ingest flags ride the claim into the
// spawned command line, and the PAUSED gate short-circuits the poll.
describe('re-ingest flags and the pause gate (issue #219)', () => {
  const command = { id: 'cmd-219', stores: ['astro'], createdAt: '2026-11-25T01:00:00Z' }

  it('appends --reset-novelty/--wipe-ingest to the spawned command only when the claim carries them', async () => {
    const api = fakeApi()
    const { spawn, commands } = fakeSpawn(['2026-11-25T01:00:01Z [pipeline] starting'])
    await runCommand({ ...command, resetNovelty: true, wipeIngest: true }, baseConfig, {
      fetch: api.fetch,
      spawn,
      now: () => new Date('2026-11-25T01:00:00Z'),
      log: () => {},
    })
    // The flags are APPENDED: everything before them is today's exact shape.
    expect(commands[0]).toEqual([
      FLOCK,
      '-w',
      '1800',
      path.join(stateDir, 'run.lock'),
      '/usr/bin/bun',
      '/srv/dist/index.js',
      '--publish',
      '--stores=astro',
      `--state-dir=${stateDir}`,
      '--command-id=cmd-219',
      '--reset-novelty',
      '--wipe-ingest',
    ])

    // An unflagged claim spawns the byte-identical pre-#219 command line: the
    // runner must not learn new habits from flags that are not there.
    const plainApi = fakeApi()
    const plain = fakeSpawn(['line'])
    await runCommand(command, baseConfig, {
      fetch: plainApi.fetch,
      spawn: plain.spawn,
      now: () => new Date('2026-11-25T01:00:00Z'),
      log: () => {},
    })
    expect(plain.commands[0]!.some((arg) => arg.startsWith('--reset-novelty'))).toBe(false)
    expect(plain.commands[0]!.some((arg) => arg.startsWith('--wipe-ingest'))).toBe(false)
  })

  it('pollOnce short-circuits while PAUSED exists — no claim, exit-0 shape, one log line', async () => {
    const dir = await tempStateDir('rumaq-agent-paused')
    await writeFile(path.join(dir, 'PAUSED'), '')
    // Any fetch call is a failure — a paused poll must not touch the Worker.
    const fetch: typeof globalThis.fetch = async () => {
      throw new Error('scrape/next polled while paused')
    }
    const logs: string[] = []
    const worked = await pollOnce(
      { ...baseConfig, stateDir: dir },
      {
        fetch,
        spawn: fakeSpawn([]).spawn,
        log: (message) => logs.push(message),
      }
    )
    expect(worked).toBe(false)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('paused; delete the file to resume')
    expect(logs[0]).toContain(path.join(dir, 'PAUSED'))
  })

  it('pollOnce polls normally once the pause file is gone', async () => {
    const dir = await tempStateDir('rumaq-agent-unpaused')
    const fetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ command: null }), { status: 200 })
    const worked = await pollOnce(
      { ...baseConfig, stateDir: dir },
      {
        fetch,
        spawn: fakeSpawn([]).spawn,
        log: () => {},
      }
    )
    expect(worked).toBe(false)
  })
})
