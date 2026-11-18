// Issue #58: the run-start credential preflight. The 2026-11-09 02:14Z first
// production run spent a full fetch and two OCR calls before OpenRouter
// answered `HTTP 401 Missing Authentication header`; these tests pin the
// fail-closed replacement: no key → typed failure in the first second, zero
// fetch attempts, zero browser launches, no per-store state.

import { readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  MISSING_OPENROUTER_KEY_CODE,
  MISSING_OPENROUTER_KEY_MESSAGE,
  preflightOpenRouter,
} from '../src/preflight.js'
import { tempStateDir } from './support/temp-dir.js'
import { isMissingCredential, PipelineFailure, runPipeline } from '../src/pipeline.js'
import { exitError, fakeBrowserLauncher } from './helpers.js'
import {
  stubDecisionClient,
  stubResearchClient,
  stubEmbedClient,
  stubVerifyClient,
  TEST_OPENROUTER_KEY,
} from './pipeline/stubs.js'

// Issue #25: these scenarios run the pre-#25 mart flows (the scope names
// lotte-mart), which live under LOTTE_SOURCE=site now — the revert lever,
// the mart entry verbatim. Per-worker env: vitest isolates per file.
process.env.LOTTE_SOURCE = 'site'
describe('preflightOpenRouter (issue #58)', () => {
  it('fails closed on unset, empty and whitespace-only credentials', () => {
    for (const env of [
      {},
      { OPEN_ROUTER_KEY: '' },
      { OPEN_ROUTER_KEY: '   ' },
      { OPEN_ROUTER_KEY: '\t\n ' },
    ]) {
      expect(preflightOpenRouter({ env })).toEqual({
        ok: false,
        code: MISSING_OPENROUTER_KEY_CODE,
        message: MISSING_OPENROUTER_KEY_MESSAGE,
      })
    }
  })

  it('an explicit blank override beats a working environment', () => {
    // A test (or an embedded caller) can prove the gate without mutating
    // process.env: an explicit blank override is authoritative.
    expect(
      preflightOpenRouter({ apiKey: '  ', env: { OPEN_ROUTER_KEY: TEST_OPENROUTER_KEY } })
    ).toEqual({
      ok: false,
      code: MISSING_OPENROUTER_KEY_CODE,
      message: MISSING_OPENROUTER_KEY_MESSAGE,
    })
  })

  it('passes a present key and reports the transport base URL', () => {
    expect(preflightOpenRouter({ env: { OPEN_ROUTER_KEY: `  ${TEST_OPENROUTER_KEY}  ` } })).toEqual(
      {
        ok: true,
        transport: { baseUrl: 'https://openrouter.ai/api/v1' },
      }
    )
    expect(
      preflightOpenRouter({
        env: {
          OPEN_ROUTER_KEY: TEST_OPENROUTER_KEY,
          OPENROUTER_BASE_URL: ' https://openrouter.test/api/v1/ ',
        },
      })
    ).toEqual({ ok: true, transport: { baseUrl: 'https://openrouter.test/api/v1' } })
  })
})

describe('runPipeline credential preflight (issue #58)', () => {
  it('blocks before any fetch, browser launch or store-state write', async () => {
    const stateDir = await tempStateDir('rumaq-preflight')
    try {
      const fetchCalls: string[] = []
      const browser = fakeBrowserLauncher('<html><body></body></html>')
      const logs: string[] = []

      const exit = await Effect.runPromiseExit(
        runPipeline({
          stateDir,
          dryRun: true,
          stores: ['superindo', 'lotte-mart'],
          // Explicit blank override: independent of the ambient shell.
          openRouterApiKey: ' \t ',
          fetch: async (url: string) => {
            fetchCalls.push(url)
            return new Response('<html><body></body></html>', { status: 200 })
          },
          launcher: browser.launcher,
          embedClient: stubEmbedClient,
          verifyClient: stubVerifyClient,
          decisionClient: stubDecisionClient,
          researchClient: stubResearchClient,
          now: () => new Date('2026-11-09T02:14:07Z'),
          sleep: async () => {},
          log: (message) => logs.push(message),
        })
      )

      const error = exitError(exit) as PipelineFailure
      expect(error).toBeInstanceOf(PipelineFailure)
      expect(isMissingCredential(error)).toBe(true)
      expect(error.code).toBe(MISSING_OPENROUTER_KEY_CODE)
      expect(error.exitCode).toBe(1)
      expect(error.message).toBe(MISSING_OPENROUTER_KEY_MESSAGE)
      expect(error.message).toBe('missing credential: OPEN_ROUTER_KEY')

      // The acceptance property: not one fetch, not one browser page. The
      // 02:14Z run's cost (36 pages + 2 OCR calls) can never be paid again.
      expect(fetchCalls).toEqual([])
      expect(browser.state.pages).toBe(0)
      expect(browser.state.navigations).toEqual([])
      // The only file a blocked run leaves behind is the run-level status —
      // no per-store directory/state/outbox, no novelty or embedding state.
      expect(await readdir(stateDir)).toEqual(['status.json'])

      const status = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8')) as {
        stage: string
        failure: { code: string; message: string }
        ai: { credentials: { ok: boolean; checkedAt: string } }
        stores: Record<string, { pagesFound: number; newImages: number }>
      }
      expect(status.stage).toBe('scrape')
      expect(status.failure).toEqual({
        code: MISSING_OPENROUTER_KEY_CODE,
        message: MISSING_OPENROUTER_KEY_MESSAGE,
      })
      // Issue #58: the failure path records the preflight verdict too. The
      // field is pipeline-private (no gate/monitor reads it yet); the report
      // carries the reason as its error text.
      expect(status.ai.credentials).toEqual({ ok: false, checkedAt: '2026-11-09T02:14:07.000Z' })
      expect(status.stores['superindo']!.pagesFound).toBe(0)
      expect(status.stores['lotte-mart']!.newImages).toBe(0)
      expect(logs.some((line) => line.includes(MISSING_OPENROUTER_KEY_MESSAGE))).toBe(true)
      // The preflight never logs key material (it only has the env var name).
      expect(logs.join('\n')).not.toContain('sk-or-')
      expect(logs.join('\n')).not.toContain(TEST_OPENROUTER_KEY)
      // The CLI's soft-nightly exception is keyed on the same predicate.
      expect(
        isMissingCredential(
          new PipelineFailure({ message: 'quota', exitCode: 2, code: 'embedding_quota' })
        )
      ).toBe(false)
      expect(isMissingCredential(new Error('generic'))).toBe(false)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('posts the typed failure with no key material when the run is live', async () => {
    // Probe 2: the run report is the one place the failure leaves the box. It
    // must carry the stable reason and never the credential.
    const stateDir = await tempStateDir('rumaq-preflight-report')
    try {
      const reports: { exitCode: number; status: string; stage: string; error: string }[] = []
      const exit = await Effect.runPromiseExit(
        runPipeline({
          stateDir,
          dryRun: false,
          stores: ['superindo'],
          openRouterApiKey: '  ',
          ingestUrl: 'https://rumaq.test/api/internal/ingest/prices',
          ingestSecret: 'test-secret',
          publishFetch: async (url: string, init?: RequestInit) => {
            if (url.endsWith('/api/internal/ingest/runs')) {
              reports.push(JSON.parse(String(init?.body)) as (typeof reports)[number])
              return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            return new Response('unexpected', { status: 500 })
          },
          launcher: fakeBrowserLauncher('<html><body></body></html>').launcher,
          embedClient: stubEmbedClient,
          verifyClient: stubVerifyClient,
          decisionClient: stubDecisionClient,
          researchClient: stubResearchClient,
          now: () => new Date('2026-11-09T02:14:07Z'),
          sleep: async () => {},
        })
      )
      expect(exitError(exit)).toBeInstanceOf(PipelineFailure)
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({
        exitCode: 1,
        status: 'failed',
        stage: 'scrape',
        error: MISSING_OPENROUTER_KEY_MESSAGE,
      })
      expect(JSON.stringify(reports)).not.toContain('sk-or-')
      expect(JSON.stringify(reports)).not.toContain(TEST_OPENROUTER_KEY)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})
