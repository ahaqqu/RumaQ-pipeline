// Self-check tests — the post-deploy gate must fail by name, not vibes.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import { listOpenRouterModelIds, runSelfCheck } from '../src/selfcheck.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL_CHAIN } from '../src/config.js'
import type { BrowserLauncher } from '../src/fetch/browser.js'
import type { FetchLike } from '../src/fetch/strategy.js'

const okLauncher: BrowserLauncher = {
  launch: async () => ({
    newPage: async () => ({
      goto: async () => {},
      waitFor: async () => {},
      content: async () => '',
      close: async () => {},
    }),
    close: async () => {},
  }),
}

const failingLauncher: BrowserLauncher = {
  launch: async () => {
    throw new Error("Executable doesn't exist at /srv/rumaq-scraper/browsers/chromium-1234/...")
  },
}

function env(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OPEN_ROUTER_KEY: 'k', RUMAQ_INGEST_URL: 'u', RUMAQ_INGEST_SECRET: 's', ...over }
}

// Injectable catalog probes (issue #347) — tests never touch the network.
const CHAIN_IDS = [...DEFAULT_VISION_MODEL_CHAIN]
// The embedding id rides the same catalog probe and is held to a harder rule
// (no failover behind it), so every "healthy catalog" fixture carries it.
const listAll = vi.fn(async () => [...CHAIN_IDS, DEFAULT_EMBEDDING_MODEL])
const listPartial = vi.fn(async () => [...CHAIN_IDS.slice(0, 2), DEFAULT_EMBEDDING_MODEL])
const listNone = vi.fn(async () => ['google/gemini-2.0-flash', 'google/gemini-2.5-flash'])
const listBoom = vi.fn(async () => {
  throw new Error('OpenRouter models HTTP 400')
})

function chainResult(results: { name: string; ok: boolean; detail: string }[]) {
  return results.find((result) => result.name === 'openrouter-chain')!
}

describe('runSelfCheck', () => {
  it('passes with env, writable state dir, a launching browser, and a visible chain', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: true,
          env: env(),
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      expect(results.every((result) => result.ok)).toBe(true)
      expect(results.map((result) => result.name)).toEqual([
        'env',
        'state-dir',
        'browser',
        'openrouter-chain',
      ])
      expect(chainResult(results)!.detail).toContain('all 5 chain ids in the OpenRouter catalog')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('fails by name when the OpenRouter key is missing', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OPEN_ROUTER_KEY: '' }),
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      const envCheck = results.find((result) => result.name === 'env')!
      expect(envCheck.ok).toBe(false)
      expect(envCheck.detail).toContain('OPEN_ROUTER_KEY')
      // Without a key there is nothing to probe — the chain check is skipped
      // entirely (the env check already carries the failure).
      expect(results.map((result) => result.name)).toEqual(['env', 'state-dir', 'browser'])
      expect(listAll).not.toHaveBeenCalled()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('dry-run tolerates missing ingest credentials; publish mode does not', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const noIngest = env({ RUMAQ_INGEST_SECRET: '', RUMAQ_INGEST_URL: '' })
      const dry = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: noIngest,
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      expect(dry.find((result) => result.name === 'env')!.ok).toBe(true)

      const live = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: true,
          env: noIngest,
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      const envCheck = live.find((result) => result.name === 'env')!
      expect(envCheck.ok).toBe(false)
      expect(envCheck.detail).toContain('RUMAQ_INGEST_SECRET')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a missing chromium revision fails the browser check with the current recovery hint', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: failingLauncher,
          listModels: listAll,
        })
      )
      const browser = results.find((result) => result.name === 'browser')!
      expect(browser.ok).toBe(false)
      expect(browser.detail).toContain('vps-deploy rumaq')
      expect(browser.detail).toContain('browser-revision.sh')
      expect(browser.detail).toContain('PLAYWRIGHT_BROWSERS_PATH=/srv/rumaq-scraper/browsers')
      expect(browser.detail).toContain('chmod -R go+rX')
      expect(browser.detail).not.toContain('apply.sh')
      expect(browser.detail).not.toContain('deploy installs')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

// The OpenRouter catalog probe (issue #347): a rung the catalog does not
// carry is a typo or a retired id, but a missing rung is still the DESIGNED
// case (it skips on 404), so only zero known rungs or a probe transport
// failure fail the deploy.

describe('runSelfCheck — openrouter-chain probe', () => {
  it('partial visibility stays ok and names the missing rungs', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          listModels: listPartial,
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(true)
      expect(chain.detail).toContain(
        `not in the OpenRouter catalog: ${DEFAULT_VISION_MODEL_CHAIN.slice(2).join(', ')}`
      )
      expect(chain.detail).toContain('skip on 404')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('an EMBEDDING_MODEL the catalog does not carry fails the deploy — no failover behind it', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          // The chain is fully known; only the embedding id is missing.
          listModels: vi.fn(async () => [...CHAIN_IDS]),
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(false)
      expect(chain.detail).toContain(DEFAULT_EMBEDDING_MODEL)
      expect(chain.detail).toContain('EMBEDDING_MODEL')
      expect(chain.detail).toContain('fail closed')
      expect(results.some((result) => !result.ok)).toBe(true)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('probes the EMBEDDING_MODEL override, not the shipped default', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ EMBEDDING_MODEL: '  openai/text-embedding-3-large  ' }),
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(false)
      expect(chain.detail).toContain('openai/text-embedding-3-large')
      expect(chain.detail).not.toContain('  openai') // trimmed like loadConfig
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('zero known rungs fails the deploy and lists the catalog sample', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          listModels: listNone,
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(false)
      expect(chain.detail).toContain('none of the 5 chain ids exist in the OpenRouter catalog')
      expect(chain.detail).toContain('google/gemini-2.0-flash')
      expect(chain.detail).toContain('OCR_MODEL_CHAIN')
      expect(results.some((result) => !result.ok)).toBe(true)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a probe transport failure fails the deploy with the raw error', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          listModels: listBoom,
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(false)
      expect(chain.detail).toContain('OpenRouter models HTTP 400')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a scalar pin collapses the chain and reports failover as disabled', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL: 'google/gemini-3.8-flash' }),
          launcher: okLauncher,
          listModels: listAll,
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(true)
      expect(chain.detail).toContain('failover disabled')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('parses the effective chain from the injected env, not process.env', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL_CHAIN: 'google/gemini-x, google/gemini-y' }),
          launcher: okLauncher,
          listModels: vi.fn(async () => ['google/gemini-x', DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const chain = chainResult(results)!
      expect(chain.ok).toBe(true)
      expect(chain.detail).toBe(
        'not in the OpenRouter catalog: google/gemini-y — these rungs will skip on 404; ' +
          `embedding ${DEFAULT_EMBEDDING_MODEL} in the catalog`
      )
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

// The default catalog probe: OpenRouter serves one unpaginated `{data:[{id}]}`
// array (the Gemini ListModels endpoint this replaced paged at ~50 entries,
// which is how a single-page read once hid later chain rungs — thermos A1,
// issue #347). The helper takes the fetch impl, so these stay offline.
describe('listOpenRouterModelIds', () => {
  it('collects every id from the data array, dropping malformed entries', async () => {
    const urls: string[] = []
    const doFetch: FetchLike = async (url: string) => {
      urls.push(url)
      return new Response(
        JSON.stringify({
          data: [
            { id: 'google/gemini-a' },
            { id: 'google/gemini-b' },
            { id: '' },
            { name: 'no-id-here' },
          ],
        }),
        { status: 200 }
      )
    }
    const ids = await listOpenRouterModelIds(doFetch, 'https://openrouter.test/api/v1')
    expect(ids).toEqual(['google/gemini-a', 'google/gemini-b'])
    expect(urls).toEqual(['https://openrouter.test/api/v1/models'])
  })

  it('a non-ok response throws the raw catalog status (the transport-FAIL path)', async () => {
    const doFetch: FetchLike = async () => new Response('{}', { status: 403 })
    await expect(listOpenRouterModelIds(doFetch, 'https://openrouter.test/api/v1')).rejects.toThrow(
      'OpenRouter models HTTP 403'
    )
  })
})
