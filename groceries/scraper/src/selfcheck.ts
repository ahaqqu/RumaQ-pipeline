// Post-deploy self-check: proves the shipped tree can actually run the
// nightly job — required env present, the OpenRouter credential AUTHENTICATED
// (issue #58), state dir writable, and the Tier-2 browser launches with the
// installed chromium revision. Runs on the VPS as the service user
// (rumaq-scraper-selfcheck.service) right after a deploy, so a broken deploy
// turns the deploy red instead of surfacing at 06:00 WIB.
//
// The key is never printed: results and log lines pass through
// `redactSecrets`, and the `/key` probe deliberately does not read or print
// the response body.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Effect } from 'effect'

import { playwrightLauncher } from './fetch/browser.js'
import type { FetchLike } from './fetch/strategy.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL } from './config.js'
import { resolveOpenRouterBaseUrl, resolveOpenRouterKey } from './util/openrouter.js'

export class SelfCheckFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SelfCheckFailure'
  }
}

/**
 * Which OpenRouter catalog listing a probe reads. They are NOT interchangeable:
 * the default `/models` listing is the CHAT catalog and hides embedding-only
 * models, while `output_modalities=embeddings` is the EMBEDDINGS catalog the
 * `POST /embeddings` rows live in.
 */
export type CatalogListing = 'chat' | 'embeddings'

export interface SelfCheckOptions {
  stateDir: string
  /** Publish mode demands the ingest credentials (the nightly job POSTs). */
  publish: boolean
  env?: NodeJS.ProcessEnv
  launcher?: ReturnType<typeof playwrightLauncher>
  /**
   * Injectable model-catalog probe (issue #347): returns the model ids one
   * OpenRouter catalog listing carries. The default fetches the public
   * listings (`chat` = `/models`, `embeddings` =
   * `/models?output_modalities=embeddings`). Tests never touch the network.
   */
  listModels?: (listing: CatalogListing) => Promise<string[]>
  /**
   * Injectable OpenRouter transport for the authenticated `/key` probe
   * (issue #58) and the default catalog listing. Tests inject a fake fetch;
   * production uses global fetch. The key is sent only in the request header
   * and never appears in a result or log line.
   */
  openRouterFetch?: FetchLike
  log?: (message: string) => void
}

interface CheckResult {
  name: string
  ok: boolean
  detail: string
}

/**
 * The browser check is the deploy's health check — vps-deploy starts
 * rumaq-scraper-selfcheck.service after every swap — so this hint is the
 * operator's only explanation on the rollback path. The deploy never installs a
 * Chromium revision: browsers/ is preserved state. A revision bump installs it
 * from the uploaded artifact as the deploy identity, heals the modes Chromium's
 * installer leaves at 0700 for the service user, and re-runs the deploy.
 */
const BROWSER_REVISION_RECOVERY =
  'the deploy (`sudo -n /usr/local/sbin/vps-deploy rumaq`) does not install Chromium; ' +
  'install the revision the uploaded playwright-core expects as rumaq-deploy ' +
  '(scripts/deploy/browser-revision.sh sets PLAYWRIGHT_BROWSERS_PATH=/srv/rumaq-scraper/browsers), ' +
  'heal the installer modes with `chmod 755 /srv/rumaq-scraper/browsers && chmod -R go+rX /srv/rumaq-scraper/browsers`, ' +
  'then redeploy. Host config and applier: ahaqqu/vps'

function checkEnv(options: SelfCheckOptions): CheckResult {
  const env = options.env ?? process.env
  const missing: string[] = []
  // One resolver with the run-start preflight: whitespace is unset, so the
  // deploy gate cannot pass a key the run would reject.
  if (!resolveOpenRouterKey(undefined, env)) missing.push('OPEN_ROUTER_KEY')
  if (options.publish) {
    if (!env.RUMAQ_INGEST_URL) missing.push('RUMAQ_INGEST_URL')
    if (!env.RUMAQ_INGEST_SECRET) missing.push('RUMAQ_INGEST_SECRET')
  }
  return {
    name: 'env',
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? options.publish
          ? 'OPEN_ROUTER_KEY + ingest credentials present'
          : 'OPEN_ROUTER_KEY present (dry-run: ingest credentials optional)'
        : `missing: ${missing.join(', ')} (from /etc/rumaq/scraper.env)`,
  }
}

async function checkStateDir(stateDir: string): Promise<CheckResult> {
  try {
    await mkdir(stateDir, { recursive: true })
    const probe = path.join(stateDir, '.selfcheck-probe')
    await writeFile(probe, 'ok', 'utf8')
    await rm(probe, { force: true })
    return { name: 'state-dir', ok: true, detail: `${stateDir} writable` }
  } catch (cause) {
    return { name: 'state-dir', ok: false, detail: `${stateDir} not writable: ${String(cause)}` }
  }
}

async function checkBrowser(options: SelfCheckOptions): Promise<CheckResult> {
  const name = 'browser'
  const detail =
    'chromium launched, tab opened and closed ' +
    `(PLAYWRIGHT_BROWSERS_PATH=${options.env?.PLAYWRIGHT_BROWSERS_PATH ?? process.env.PLAYWRIGHT_BROWSERS_PATH ?? 'unset'})`
  try {
    const launcher = options.launcher ?? playwrightLauncher()
    const session = await launcher.launch()
    try {
      const page = await session.newPage()
      await page.goto('about:blank', 5_000)
      await page.close()
    } finally {
      await session.close()
    }
    return { name, ok: true, detail }
  } catch (cause) {
    return {
      name,
      ok: false,
      detail: `${String(cause)} — ${BROWSER_REVISION_RECOVERY}`,
    }
  }
}

/**
 * The default model-catalog probe body: GETs one OpenRouter public listing
 * (`{data:[{id}]}`) — no generation call, so selfcheck stays cheap.
 *
 * The listing is selected by the caller and is never a union of both:
 *   - `chat` (default, `GET {base}/models`) — the chat-capable ids the vision
 *     stages run on;
 *   - `embeddings` (`GET {base}/models?output_modalities=embeddings`) — the
 *     ids that can answer `POST /embeddings`, where `EMBEDDING_MODEL` lands.
 * The default listing is filtered by `output_modalities` and therefore does
 * NOT carry embedding-only models: validating an embedding id against it is
 * the false negative that rolled the OpenRouter deploy back.
 *
 * Each listing is one unpaginated array today (the paged Google ListModels
 * endpoint this replaced paged at ~50 entries, which is how a single-page read
 * once hid a configured id behind a false "not visible"). Returns the raw
 * ids.
 */
export async function listOpenRouterModelIds(
  doFetch: FetchLike,
  baseUrl: string = resolveOpenRouterBaseUrl(),
  listing: CatalogListing = 'chat'
): Promise<string[]> {
  const endpoint = listing === 'embeddings' ? '/models?output_modalities=embeddings' : '/models'
  const response = await doFetch(`${baseUrl}${endpoint}`)
  if (!response.ok) {
    throw new Error(`OpenRouter models HTTP ${response.status} (GET ${endpoint})`)
  }
  const body = (await response.json()) as { data?: { id?: unknown }[] }
  const ids: string[] = []
  for (const model of body.data ?? []) {
    if (typeof model.id === 'string' && model.id.length > 0) ids.push(model.id)
  }
  return ids
}

/**
 * Redact anything that could echo the OpenRouter credential (issue #58).
 *
 * The exact key is removed when it is long enough to be a real secret — a
 * one-character test key would otherwise shred ordinary words — and any
 * key-shaped token (`sk-…`) is removed regardless, because a provider, proxy
 * or transport error can quote an Authorization header even when this module
 * never puts the key in a message. Self-check details and log lines pass
 * through here before they leave the process.
 */
export function redactSecrets(text: string, secret?: string): string {
  let redacted = text
  const trimmed = secret?.trim()
  if (trimmed && trimmed.length >= 8) redacted = redacted.split(trimmed).join('[redacted]')
  return redacted.replace(/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{7,}\b/g, '[redacted]')
}

export interface AuthProbeResult {
  ok: boolean
  detail: string
}

/** Bounded: a self-check must never hang a deploy on a stalled `/key` probe. */
const AUTH_PROBE_TIMEOUT_MS = 10_000

/**
 * The authenticated probe (issue #58): `GET {OPENROUTER_BASE_URL}/key` with
 * the bearer key. Model-id catalog membership proves only that an id exists —
 * it is a PUBLIC listing that needs no credential, which is exactly how the
 * 2026-11-09 deploy self-check went green on a keyless box while the nightly
 * died on `HTTP 401 Missing Authentication header`. This is the first check
 * that actually presents the credential.
 *
 * 401/403 is the missing/rejected-key class and gets the operator sentence;
 * every other non-ok response and a transport failure fail with the status
 * (or the redacted cause). The response body is deliberately not read or
 * printed: it is untrusted and can echo request headers.
 */
export async function probeOpenRouterAuth(
  doFetch: FetchLike,
  apiKey: string,
  // Required on purpose: a default here would re-read process.env and defeat
  // the injected-env guarantee the self-check tests rely on.
  baseUrl: string
): Promise<AuthProbeResult> {
  const endpoint = '/key'
  try {
    const response = await doFetch(`${baseUrl}${endpoint}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(AUTH_PROBE_TIMEOUT_MS),
    })
    if (response.ok) {
      return { ok: true, detail: `GET ${endpoint} accepted the bearer credential` }
    }
    if (response.status === 401 || response.status === 403) {
      // Name the credential: the box also carries GEMINI_API_KEY for the OCR
      // lab, so "the key" alone is ambiguous in the deploy journal.
      return { ok: false, detail: 'OPEN_ROUTER_KEY is missing or rejected' }
    }
    return { ok: false, detail: `GET ${endpoint} answered HTTP ${response.status}` }
  } catch (cause) {
    return {
      ok: false,
      detail: `GET ${endpoint} probe failed (network error): ${redactSecrets(String(cause), apiKey)}`,
    }
  }
}

/**
 * Run the authenticated probe from the injected env. A blank key is skipped:
 * the env check already reds the deploy, and there is no credential to prove.
 */
async function checkOpenRouterAuth(options: SelfCheckOptions): Promise<CheckResult | null> {
  const env = options.env ?? process.env
  const apiKey = resolveOpenRouterKey(undefined, env)
  if (!apiKey) return null
  const doFetch = options.openRouterFetch ?? (fetch as FetchLike)
  const result = await probeOpenRouterAuth(
    doFetch,
    apiKey,
    resolveOpenRouterBaseUrl(env.OPENROUTER_BASE_URL, env)
  )
  return { name: 'openrouter-auth', ok: result.ok, detail: result.detail }
}

/**
 * The model-visibility probe (re-based on OpenRouter; the fallback chain it
 * was written for is retired): the ONE configured vision id must be in the
 * CHAT catalog, and `EMBEDDING_MODEL` must be in the embeddings-filtered one.
 *
 * Both are HARD failures now. There is no failover behind either id — a
 * missing vision id makes every page fail closed at the first call, and the
 * embedding stage has never had a fallback — so a deploy that ships an id the
 * catalog does not carry cannot prove it runs (the browser-check precedent).
 *
 * The effective ids are parsed from the injected env (never loadConfig(),
 * which reads process.env directly and would break env injection), trimmed
 * exactly like loadConfig: blank means the shipped default.
 *
 * Two listings are read, and each id is checked against the one that can
 * actually serve it: the vision ids against the chat listing (`/models`), and
 * `EMBEDDING_MODEL` against the embeddings-filtered listing
 * (`/models?output_modalities=embeddings`). Checking both against the default
 * listing is the false negative that failed the OpenRouter deploy: it hides
 * every embedding-only model.
 */
async function checkModel(options: SelfCheckOptions): Promise<CheckResult | null> {
  const name = 'openrouter-model'
  const env = options.env ?? process.env
  // The env check already reports a missing key, and the public catalog needs
  // no key — but a keyless run still has nothing to prove about its models.
  if (!resolveOpenRouterKey(undefined, env)) return null
  // Mirrors loadConfig's read exactly (trimmed; blank/unset means the default).
  // Each id remembers which knob carries it, so a retired SHIPPED default (the
  // self-check's whole reason to exist) reads differently from a typo'd
  // override: "(the shipped default)" names no env var the operator must find.
  const visionSurfaces = [
    { surface: 'OCR_MODEL', value: env.OCR_MODEL },
    { surface: 'OCR_VERIFIER_MODEL', value: env.OCR_VERIFIER_MODEL },
  ].map(({ surface, value }) => ({
    surface,
    overridden: Boolean(value?.trim()),
    id: value?.trim() || DEFAULT_VISION_MODEL,
  }))
  const visionModels = [...new Set(visionSurfaces.map((entry) => entry.id))]
  const embeddingModel = env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL

  const probe =
    options.listModels ??
    ((listing: CatalogListing) =>
      listOpenRouterModelIds(
        options.openRouterFetch ?? (fetch as FetchLike),
        resolveOpenRouterBaseUrl(env.OPENROUTER_BASE_URL, env),
        listing
      ))

  let chatIds: string[]
  let embeddingIds: string[]
  try {
    // One read per listing, both required: a failure here is the deploy's
    // cannot-prove-it-runs path, exactly as before.
    ;[chatIds, embeddingIds] = await Promise.all([probe('chat'), probe('embeddings')])
  } catch (cause) {
    return { name, ok: false, detail: `OpenRouter models probe failed: ${String(cause)}` }
  }
  // The vision ids are a CHAT capability — only the chat listing counts.
  const missingVision = visionSurfaces.filter((entry) => !chatIds.includes(entry.id))
  if (missingVision.length > 0) {
    // Group by id: both surfaces can carry the same one, and dedupe must not
    // lose the second knob's name (nor repeat it when both are unset).
    const sources = new Map<string, string[]>()
    for (const entry of missingVision) {
      const label = entry.overridden ? entry.surface : 'the shipped default'
      sources.set(entry.id, [...new Set([...(sources.get(entry.id) ?? []), label])])
    }
    const named = [...sources].map(([id, labels]) => `${id} (${labels.join(' / ')})`)
    return {
      name,
      ok: false,
      detail:
        `${named.join(', ')} not in the OpenRouter chat catalog (GET /models) — ` +
        'the vision stage has no fallback, so every page would fail closed at its first ' +
        `call. Catalog sample: ${chatIds.slice(0, 8).join(', ') || 'none returned'} — ` +
        'set OCR_MODEL / OCR_VERIFIER_MODEL to an id the catalog carries, or update the ' +
        'shipped default when that model has been retired',
    }
  }
  // No failover behind the embedding id either: an unknown EMBEDDING_MODEL is
  // a dead nightly job (the stage fails closed before publish), not a
  // skippable id. Embedding ids live in a different listing than chat ids,
  // so this is the embeddings-filtered catalog — never the default one.
  if (!embeddingIds.includes(embeddingModel)) {
    return {
      name,
      ok: false,
      detail:
        `${embeddingModel} (EMBEDDING_MODEL) is not in the OpenRouter embeddings catalog ` +
        '(GET /models?output_modalities=embeddings) — ' +
        'the embedding stage has no failover, so the nightly would fail closed ' +
        `before publish. Catalog sample: ${embeddingIds.slice(0, 8).join(', ') || 'none returned'} — ` +
        'override with EMBEDDING_MODEL (an OpenRouter wire id, `<provider>/<model>`)',
    }
  }
  return {
    name,
    ok: true,
    detail:
      `vision ${visionModels.join(' / ')} in the chat catalog; ` +
      `embedding ${embeddingModel} in the embeddings catalog`,
  }
}

/**
 * Run all checks; resolves with the results. The caller (main.ts) turns any
 * failed check into exit code 1 — a deploy that cannot prove the tree runs
 * has not deployed.
 */
export function runSelfCheck(options: SelfCheckOptions): Effect.Effect<CheckResult[], never> {
  const log = options.log ?? (() => {})
  return Effect.promise(async () => {
    const results: CheckResult[] = []
    const secret = (options.env ?? process.env).OPEN_ROUTER_KEY
    // Issue #58: one gate for every result and log line — nothing that could
    // echo the key leaves this process, whichever check produced it.
    const push = (result: CheckResult): void => {
      const safe = { ...result, detail: redactSecrets(result.detail, secret) }
      results.push(safe)
      log(`selfcheck: ${safe.ok ? 'ok' : 'FAIL'} ${safe.name} — ${safe.detail}`)
    }
    push(checkEnv(options))
    // Issue #58: the authenticated probe reports right after env, so a deploy
    // whose key is rejected shows the credential verdict first in the journal.
    // The remaining checks still run — one deploy run lists every broken gate,
    // and the catalog check still catches retired/typo'd model ids.
    const auth = await checkOpenRouterAuth(options)
    if (auth) push(auth)
    push(await checkStateDir(options.stateDir))
    push(await checkBrowser(options))
    const model = await checkModel(options)
    if (model) push(model)
    return results
  })
}
