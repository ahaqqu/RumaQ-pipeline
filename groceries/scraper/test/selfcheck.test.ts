// Self-check tests — the post-deploy gate must fail by name, not vibes.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  listOpenRouterModelIds,
  redactSecrets,
  runSelfCheck,
  type CatalogListing,
} from '../src/selfcheck.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL } from '../src/config.js'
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

// Issue #58: the authenticated probe is faked in every self-check call, so the
// suite never touches the network. `authOk` is the accepted-key answer; the
// tests below override it per case. The real default is global fetch.
const authOk: FetchLike = async () =>
  new Response(JSON.stringify({ data: { label: 'test-key', limit: null } }), { status: 200 })

// Injectable catalog probes — tests never touch the network.
const VISION_IDS = [DEFAULT_VISION_MODEL]
// The two listings are DISJOINT where it matters: the live default chat
// listing does not carry `google/gemini-embedding-001` (it is embedding-only),
// and the embeddings listing carries nothing the vision stage runs on. A
// single "does this id exist anywhere" fixture is what let the false negative
// ship, so every fixture below models both listings explicitly.
function catalog(chat: string[], embeddings: string[]) {
  return vi.fn(async (listing: CatalogListing) =>
    listing === 'embeddings' ? [...embeddings] : [...chat]
  )
}

const listChatOnly = catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL])
const listNone = catalog(['google/gemini-2.0-flash', 'google/gemini-2.5-flash'], [])
const listBoom = vi.fn(async () => {
  throw new Error('OpenRouter models HTTP 400')
})

function modelResult(results: { name: string; ok: boolean; detail: string }[]) {
  return results.find((result) => result.name === 'openrouter-model')!
}

describe('runSelfCheck', () => {
  it('passes with env, writable state dir, a launching browser, and a visible model', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: true,
          env: env(),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: listChatOnly,
        })
      )
      expect(results.every((result) => result.ok)).toBe(true)
      expect(results.map((result) => result.name)).toEqual([
        'env',
        'openrouter-auth',
        'state-dir',
        'browser',
        'openrouter-model',
      ])
      expect(modelResult(results)!.detail).toBe(
        `vision ${DEFAULT_VISION_MODEL} in the chat catalog; ` +
          `embedding ${DEFAULT_EMBEDDING_MODEL} in the embeddings catalog`
      )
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
          openRouterFetch: authOk,
          listModels: listChatOnly,
        })
      )
      const envCheck = results.find((result) => result.name === 'env')!
      expect(envCheck.ok).toBe(false)
      expect(envCheck.detail).toContain('OPEN_ROUTER_KEY')
      // Without a key there is nothing to probe — the model check is skipped
      // entirely (the env check already carries the failure).
      expect(results.map((result) => result.name)).toEqual(['env', 'state-dir', 'browser'])
      expect(listChatOnly).not.toHaveBeenCalled()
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
          openRouterFetch: authOk,
          listModels: listChatOnly,
        })
      )
      expect(dry.find((result) => result.name === 'env')!.ok).toBe(true)

      const live = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: true,
          env: noIngest,
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: listChatOnly,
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
          openRouterFetch: authOk,
          listModels: listChatOnly,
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

// Issue #58: the deploy self-check must AUTHENTICATE the OpenRouter credential,
// not just read the public model catalog. `GET {base}/key` with the bearer key
// is the probe; 401/403 is the missing/rejected class, everything else fails
// with its status, and the key never reaches a result or log line.
async function runAuthProbe(
  openRouterFetch: FetchLike,
  over: Record<string, string> = {}
): Promise<{
  results: { name: string; ok: boolean; detail: string }[]
  logs: string[]
}> {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
  const logs: string[] = []
  try {
    const results = await Effect.runPromise(
      runSelfCheck({
        stateDir,
        publish: false,
        env: env(over),
        launcher: okLauncher,
        listModels: listChatOnly,
        openRouterFetch,
        log: (message) => logs.push(message),
      })
    )
    return { results, logs }
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
}

function authResult(results: { name: string; ok: boolean; detail: string }[]) {
  return results.find((result) => result.name === 'openrouter-auth')!
}

describe('runSelfCheck — openrouter-auth probe (issue #58)', () => {
  it('presents the bearer key to GET {OPENROUTER_BASE_URL}/key and passes on 200', async () => {
    const calls: {
      url: string
      method: string | undefined
      authorization: string | null
      bounded: boolean
    }[] = []
    const fetchOk: FetchLike = async (url, init) => {
      calls.push({
        url,
        method: init?.method,
        authorization: new Headers(init?.headers).get('Authorization'),
        bounded: init?.signal !== undefined && init.signal !== null,
      })
      return new Response(JSON.stringify({ data: { label: 'test-key' } }), { status: 200 })
    }
    const { results } = await runAuthProbe(fetchOk, {
      OPEN_ROUTER_KEY: 'sk-or-v1-test',
      OPENROUTER_BASE_URL: 'https://openrouter.test/api/v1/',
    })
    const auth = authResult(results)!
    expect(auth.ok).toBe(true)
    expect(auth.detail).toBe('GET /key accepted the bearer credential')
    expect(calls).toEqual([
      {
        url: 'https://openrouter.test/api/v1/key',
        method: 'GET',
        authorization: 'Bearer sk-or-v1-test',
        bounded: true,
      },
    ])
  })

  it('fails 401 and 403 with the operator sentence the deploy prints', async () => {
    for (const status of [401, 403]) {
      const fetchRejected: FetchLike = async () =>
        new Response(JSON.stringify({ error: { message: 'No auth credentials found' } }), {
          status,
        })
      const { results, logs } = await runAuthProbe(fetchRejected)
      const auth = authResult(results)!
      expect(auth.ok).toBe(false)
      expect(auth.detail).toBe('OPEN_ROUTER_KEY is missing or rejected')
      expect(logs).toContain(
        'selfcheck: FAIL openrouter-auth — OPEN_ROUTER_KEY is missing or rejected'
      )
      // The catalog checks still run: auth proves the credential, not the ids.
      expect(results.map((result) => result.name)).toContain('openrouter-model')
    }
  })

  it('fails a 5xx with the status, keeping the catalog path intact', async () => {
    const fetchUnavailable: FetchLike = async () => new Response('upstream down', { status: 503 })
    const { results, logs } = await runAuthProbe(fetchUnavailable)
    const auth = authResult(results)!
    expect(auth.ok).toBe(false)
    expect(auth.detail).toBe('GET /key answered HTTP 503')
    expect(logs).toContain('selfcheck: FAIL openrouter-auth — GET /key answered HTTP 503')
    expect(results.some((result) => !result.ok)).toBe(true)
  })

  it('fails a transport error and redacts the key from the detail and the log', async () => {
    const key = 'sk-or-v1-network-secret'
    const fetchBoom: FetchLike = async () => {
      throw new Error(`connect ECONNREFUSED while sending Authorization: Bearer ${key}`)
    }
    const { results, logs } = await runAuthProbe(fetchBoom, { OPEN_ROUTER_KEY: key })
    const auth = authResult(results)!
    expect(auth.ok).toBe(false)
    expect(auth.detail).toContain('GET /key probe failed (network error)')
    expect(auth.detail).toContain('[redacted]')
    expect(auth.detail).not.toContain(key)
    expect(JSON.stringify(results)).not.toContain(key)
    expect(logs.join('\n')).not.toContain(key)
    expect(logs.join('\n')).toContain('[redacted]')
  })

  it('redacts a key-shaped catalog failure from the result and the log', async () => {
    // Review B3: `push` is the single redaction gate for every check's detail.
    // The transport test above only exercises the probe's own redaction, so
    // deleting push()'s redactSecrets survived the suite before this case.
    const key = 'sk-or-v1-catalog-secret'
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    const logs: string[] = []
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OPEN_ROUTER_KEY: key }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: async () => {
            throw new Error(`catalog refused Authorization: Bearer ${key}`)
          },
          log: (message) => logs.push(message),
        })
      )
      const model = results.find((result) => result.name === 'openrouter-model')!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('OpenRouter models probe failed')
      expect(model.detail).toContain('[redacted]')
      expect(model.detail).not.toContain(key)
      expect(JSON.stringify(results)).not.toContain(key)
      expect(logs.join('\n')).not.toContain(key)
      expect(logs.join('\n')).toContain('[redacted]')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a blank/whitespace key fails env and never calls the probe', async () => {
    const fetchSpy = vi.fn(authOk)
    const { results } = await runAuthProbe(fetchSpy, { OPEN_ROUTER_KEY: '   ' })
    const envCheck = results.find((result) => result.name === 'env')!
    expect(envCheck.ok).toBe(false)
    expect(envCheck.detail).toContain('OPEN_ROUTER_KEY')
    expect(results.some((result) => result.name === 'openrouter-auth')).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('redacts a key-shaped string even without the exact secret', () => {
    expect(redactSecrets('upstream echoed sk-or-v1-abc123456789', undefined)).toBe(
      'upstream echoed [redacted]'
    )
    expect(redactSecrets('token sk-or-v1-abc123456789 leaked', 'sk-or-v1-abc123456789')).toBe(
      'token [redacted] leaked'
    )
    // A short test key is left alone: replacing every 'k' would shred words.
    expect(redactSecrets('ok key check', 'k')).toBe('ok key check')
  })
})

// The OpenRouter catalog probe (issue #347 chain retired): the ONE configured
// vision id must be in the CHAT catalog, and `EMBEDDING_MODEL` must be in the
// embeddings-filtered one. There is no failover behind either id now, so a
// missing id is a HARD failure, not a "skippable rung" — the deploy cannot
// prove it runs. The embedding id is checked against the OTHER listing (the
// embeddings filter): the default listing hides embedding-only models, and
// that false negative rolled the OpenRouter deploy back.

describe('runSelfCheck — openrouter-model probe', () => {
  it('passes when the embedding id is only in the embeddings-filtered listing', async () => {
    // The regression: `google/gemini-embedding-001` answers `POST /embeddings`
    // and the live `/models?output_modalities=embeddings` listing carries it,
    // but the default chat listing does not. Validating it against the chat
    // listing is what failed every deploy.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(true)
      expect(model.detail).toBe(
        `vision ${DEFAULT_VISION_MODEL} in the chat catalog; ` +
          `embedding ${DEFAULT_EMBEDDING_MODEL} in the embeddings catalog`
      )
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('the configured vision id absent from the chat catalog fails the deploy — hard, no fallback', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL: 'google/gemini-9.9-flash' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('google/gemini-9.9-flash')
      // The detail names the knob that actually carries the missing id — the
      // verifier here is unset, so blaming it would send the operator hunting
      // a var that is not in play.
      expect(model.detail).toContain('(OCR_MODEL)')
      expect(model.detail).not.toContain('(OCR_MODEL / OCR_VERIFIER_MODEL)')
      expect(model.detail).toContain('OpenRouter chat catalog')
      expect(model.detail).toContain('no fallback')
      expect(model.detail).toContain('fail closed')
      // The catalog sample names what the listing does carry.
      expect(model.detail).toContain(`Catalog sample: ${DEFAULT_VISION_MODEL}`)
      expect(results.some((result) => !result.ok)).toBe(true)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a verifier-only override absent from the chat catalog fails — both ids are checked', async () => {
    // OCR_MODEL is healthy and the shipped default is present; only the
    // verifier id is wrong. A gate that checked one id would pass this.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL: DEFAULT_VISION_MODEL, OCR_VERIFIER_MODEL: 'google/verify-9.9' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('google/verify-9.9 (OCR_VERIFIER_MODEL)')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a blank override means the shipped default — the same rule as loadConfig', async () => {
    // A systemd `EnvironmentFile` line `OCR_MODEL=` is "not configured", never
    // an empty id: the gate must validate the default the run will actually
    // send, or a deploy goes red for an env the pipeline treats as unset.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL: '   ', OCR_VERIFIER_MODEL: '' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(true)
      expect(model.detail).toContain(`vision ${DEFAULT_VISION_MODEL} in the chat catalog`)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('the shipped vision default absent from the chat catalog fails too', async () => {
    // No override in play: the default id itself must be visible. There is no
    // second rung to fall back to, so this is a dead nightly, not a warning.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: listNone,
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain(DEFAULT_VISION_MODEL)
      // The shipped default, not an override: the retirement diagnosis must
      // not point at a knob the operator never set.
      expect(model.detail).toContain('(the shipped default)')
      expect(model.detail).toContain('google/gemini-2.0-flash')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('checks the OCR_MODEL override, not the shipped default', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({
            OCR_MODEL: '  google/gemini-x  ',
            OCR_VERIFIER_MODEL: 'google/gemini-x',
          }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(['google/gemini-x'], [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(true)
      // Trimmed like loadConfig — the detail names the id actually sent.
      expect(model.detail).toContain('vision google/gemini-x in the chat catalog')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('ignores the retired OCR_MODEL_CHAIN — the chain env cannot satisfy the check', async () => {
    // A stale chain value in the box env is not read by loadConfig and not
    // read here: the default id is what is validated, so a chain pointing at
    // ids the catalog carries cannot mask a missing default.
    const probe = catalog(['google/gemini-x'], [DEFAULT_EMBEDDING_MODEL])
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ OCR_MODEL_CHAIN: 'google/gemini-x, google/gemini-y' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: probe,
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain(DEFAULT_VISION_MODEL)
      expect(model.detail).not.toContain('google/gemini-y')
      // One read per listing, so each id is checked against the one it needs.
      expect(probe.mock.calls.map(([listing]) => listing).sort()).toEqual(['chat', 'embeddings'])
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('an EMBEDDING_MODEL absent from both listings fails with the actionable message', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ EMBEDDING_MODEL: 'openai/text-embedding-3-large' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, ['cohere/embed-5-fast']),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('openai/text-embedding-3-large')
      expect(model.detail).toContain('(EMBEDDING_MODEL)')
      expect(model.detail).toContain('OpenRouter embeddings catalog')
      expect(model.detail).toContain('output_modalities=embeddings')
      expect(model.detail).toContain('fail closed')
      expect(model.detail).toContain('override with EMBEDDING_MODEL')
      expect(results.some((result) => !result.ok)).toBe(true)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('the shipped embedding default absent from the filtered listing also fails', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          openRouterFetch: authOk,
          // A healthy vision id, an embeddings listing that does not carry the
          // shipped default: the deploy must still fail (no silent skip).
          listModels: catalog(VISION_IDS, ['cohere/embed-5-fast']),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain(DEFAULT_EMBEDDING_MODEL)
      expect(model.detail).toContain('EMBEDDING_MODEL')
      expect(model.detail).toContain('fail closed')
      expect(model.detail).toContain('cohere/embed-5-fast')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a chat id used as EMBEDDING_MODEL still fails — the filtered listing is authoritative', async () => {
    // Not a union: an id that only the CHAT listing carries cannot answer
    // `POST /embeddings`, so accepting it would weaken the check.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env({ EMBEDDING_MODEL: 'google/gemini-3.8-flash' }),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: catalog(VISION_IDS, [DEFAULT_EMBEDDING_MODEL]),
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('google/gemini-3.8-flash')
      expect(model.detail).toContain('OpenRouter embeddings catalog')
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
          openRouterFetch: authOk,
          listModels: listChatOnly,
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('openai/text-embedding-3-large')
      expect(model.detail).not.toContain('  openai') // trimmed like loadConfig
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
          openRouterFetch: authOk,
          listModels: listBoom,
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('OpenRouter models probe failed')
      expect(model.detail).toContain('OpenRouter models HTTP 400')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('a catalog HTTP error on the embeddings listing keeps the existing failure path', async () => {
    // The chat listing answers; the filtered read is the one that 500s. The
    // deploy still fails on the same `openrouter-model` result, naming the
    // request that failed.
    const probe = vi.fn(async (listing: CatalogListing) => {
      if (listing === 'embeddings') {
        throw new Error('OpenRouter models HTTP 500 (GET /models?output_modalities=embeddings)')
      }
      return [...VISION_IDS]
    })
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-selfcheck-'))
    try {
      const results = await Effect.runPromise(
        runSelfCheck({
          stateDir,
          publish: false,
          env: env(),
          launcher: okLauncher,
          openRouterFetch: authOk,
          listModels: probe,
        })
      )
      const model = modelResult(results)!
      expect(model.ok).toBe(false)
      expect(model.detail).toContain('OpenRouter models probe failed')
      expect(model.detail).toContain('HTTP 500')
      expect(model.detail).toContain('output_modalities=embeddings')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

// The default catalog probe: each listing is one unpaginated `{data:[{id}]}`
// array (the Gemini ListModels endpoint this replaced paged at ~50 entries,
// which is how a single-page read once hid a configured id — thermos A1,
// issue #347). The two listings differ by the `output_modalities` filter: the
// default is the chat catalog and omits embedding-only models. The helper
// takes the fetch impl, so these stay offline.
describe('listOpenRouterModelIds', () => {
  it('collects every id from the default chat listing, dropping malformed entries', async () => {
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

  it('requests the embeddings-filtered listing when asked for it', async () => {
    const urls: string[] = []
    const doFetch: FetchLike = async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify({ data: [{ id: 'google/gemini-embedding-001' }] }), {
        status: 200,
      })
    }
    const ids = await listOpenRouterModelIds(
      doFetch,
      'https://openrouter.test/api/v1',
      'embeddings'
    )
    expect(ids).toEqual(['google/gemini-embedding-001'])
    expect(urls).toEqual(['https://openrouter.test/api/v1/models?output_modalities=embeddings'])
  })

  it('a non-ok response throws the raw catalog status and the request (transport-FAIL path)', async () => {
    const doFetch: FetchLike = async () => new Response('{}', { status: 403 })
    await expect(listOpenRouterModelIds(doFetch, 'https://openrouter.test/api/v1')).rejects.toThrow(
      'OpenRouter models HTTP 403 (GET /models)'
    )
    await expect(
      listOpenRouterModelIds(doFetch, 'https://openrouter.test/api/v1', 'embeddings')
    ).rejects.toThrow('OpenRouter models HTTP 403 (GET /models?output_modalities=embeddings)')
  })
})
