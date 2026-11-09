// The run's own finish report (issue #56): the half of the deploy-safety fix
// that lives in the run. The point of these tests is that the report is a
// plain, bounded POST whose failure is never fatal — the run is already over
// when it happens, and the agent's backstop covers a miss.

import { describe, expect, it } from 'vite-plus/test'

import {
  clampScrapeError,
  clampScrapeExitCode,
  commandFinishUrl,
  createCommandReporter,
  deriveScrapeBase,
  FINISH_ERROR_MAX,
} from '../src/command-report.js'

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
