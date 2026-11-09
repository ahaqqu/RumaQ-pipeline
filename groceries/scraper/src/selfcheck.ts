// Post-deploy self-check: proves the shipped tree can actually run the
// nightly job — required env present, state dir writable, and the Tier-2
// browser launches with the installed chromium revision. Runs on the VPS as
// the service user (rumaq-scraper-selfcheck.service) right after a deploy,
// so a broken deploy turns the deploy red instead of surfacing at 06:00 WIB.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Effect } from 'effect'

import { playwrightLauncher } from './fetch/browser.js'
import type { FetchLike } from './fetch/strategy.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL_CHAIN } from './config.js'
import { parseModelChain } from './util/model-chain.js'
import { resolveOpenRouterBaseUrl } from './util/openrouter.js'

export class SelfCheckFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SelfCheckFailure'
  }
}

export interface SelfCheckOptions {
  stateDir: string
  /** Publish mode demands the ingest credentials (the nightly job POSTs). */
  publish: boolean
  env?: NodeJS.ProcessEnv
  launcher?: ReturnType<typeof playwrightLauncher>
  /**
   * Injectable model-catalog probe (issue #347): returns the model ids the
   * OpenRouter catalog carries; the default fetches the public `/models`
   * list. Tests never touch the network.
   */
  listModels?: () => Promise<string[]>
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
  if (!env.OPEN_ROUTER_KEY) missing.push('OPEN_ROUTER_KEY')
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
        : `missing: ${missing.join(', ')} (from /etc/rumaq-scraper/env)`,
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
 * The default model-catalog probe body: GETs OpenRouter's public `/models`
 * list (`{data:[{id}]}`) — no generation call, so selfcheck stays cheap. The
 * catalog is one unpaginated array today (the paged Google ListModels endpoint this
 * replaced paged at ~50 entries, which is how a single-page read once hid
 * later chain rungs behind a false "not visible"). Returns the raw ids.
 */
export async function listOpenRouterModelIds(
  doFetch: FetchLike,
  baseUrl: string = resolveOpenRouterBaseUrl()
): Promise<string[]> {
  const response = await doFetch(`${baseUrl}/models`)
  if (!response.ok) throw new Error(`OpenRouter models HTTP ${response.status}`)
  const body = (await response.json()) as { data?: { id?: unknown }[] }
  const ids: string[] = []
  for (const model of body.data ?? []) {
    if (typeof model.id === 'string' && model.id.length > 0) ids.push(model.id)
  }
  return ids
}

/**
 * The model-chain visibility probe (issue #347, re-based on OpenRouter): a
 * configured rung that the catalog does not carry is a typo or a retired id.
 * A missing rung is the DESIGNED case (it skips on 404), so only zero known
 * rungs or a probe transport failure fail the deploy
 * (cannot-prove-it-runs, browser-check precedent). The effective chain is
 * parsed from the injected env (never loadConfig(), which reads process.env
 * directly and would break env injection).
 *
 * The embedding id is probed in the SAME catalog read and is held to a
 * stricter rule: the embedding stage has no failover (`embedNames` fails
 * closed on a 404 so the run never matches on a wrong model), so an unknown
 * `EMBEDDING_MODEL` is a dead nightly job, not a skippable rung.
 */
async function checkModelChain(options: SelfCheckOptions): Promise<CheckResult | null> {
  const name = 'openrouter-chain'
  const env = options.env ?? process.env
  // The env check already reports a missing key, and the public catalog needs
  // no key — but a keyless run still has nothing to prove about its models.
  if (!env.OPEN_ROUTER_KEY) return null
  const chainEnv = env.OCR_MODEL_CHAIN
  const scalar = env.OCR_MODEL?.trim() ?? ''
  const chain = parseModelChain(chainEnv, scalar || undefined, DEFAULT_VISION_MODEL_CHAIN)
  // The pin collapsed the chain to one rung (scalar set, CHAIN unset/empty).
  const pinned = scalar.length > 0 && parseModelChain(chainEnv, undefined, []).length === 0
  // Mirrors loadConfig's read exactly: a blank/unset value means the default.
  const embeddingModel = env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL

  let knownIds: string[]
  try {
    knownIds = await (options.listModels?.() ?? listOpenRouterModelIds(fetch))
  } catch (cause) {
    return { name, ok: false, detail: `OpenRouter models probe failed: ${String(cause)}` }
  }
  const missing = chain.filter((id) => !knownIds.includes(id))

  if (missing.length === chain.length) {
    return {
      name,
      ok: false,
      detail:
        `none of the ${chain.length} chain ids exist in the OpenRouter catalog — ` +
        `the nightly OCR would be dead. Catalog sample: ` +
        `${knownIds.slice(0, 8).join(', ') || 'none returned'} — ` +
        'override with OCR_MODEL_CHAIN',
    }
  }
  // No failover behind it: an id the catalog does not carry fails the whole
  // night closed at the first uncached name, so it fails the deploy here.
  if (!knownIds.includes(embeddingModel)) {
    return {
      name,
      ok: false,
      detail:
        `${embeddingModel} (EMBEDDING_MODEL) is not in the OpenRouter catalog — ` +
        'the embedding stage has no failover, so the nightly would fail closed ' +
        `before publish. Catalog sample: ${knownIds.slice(0, 8).join(', ') || 'none returned'} — ` +
        'override with EMBEDDING_MODEL (an OpenRouter wire id, `<provider>/<model>`)',
    }
  }
  if (pinned) {
    return {
      name,
      ok: true,
      detail:
        `OCR_MODEL pin: chain collapsed to 1 rung — failover disabled; ` +
        `embedding ${embeddingModel} in the catalog`,
    }
  }
  if (missing.length > 0) {
    return {
      name,
      ok: true,
      detail:
        `not in the OpenRouter catalog: ${missing.join(', ')} — these rungs will skip on 404; ` +
        `embedding ${embeddingModel} in the catalog`,
    }
  }
  return {
    name,
    ok: true,
    detail:
      `all ${chain.length} chain ids in the OpenRouter catalog; ` +
      `embedding ${embeddingModel} in the catalog`,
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
    const env = checkEnv(options)
    results.push(env)
    log(`selfcheck: ${env.ok ? 'ok' : 'FAIL'} env — ${env.detail}`)
    const state = await checkStateDir(options.stateDir)
    results.push(state)
    log(`selfcheck: ${state.ok ? 'ok' : 'FAIL'} state-dir — ${state.detail}`)
    const browser = await checkBrowser(options)
    results.push(browser)
    log(`selfcheck: ${browser.ok ? 'ok' : 'FAIL'} browser — ${browser.detail}`)
    const chain = await checkModelChain(options)
    if (chain) {
      results.push(chain)
      log(`selfcheck: ${chain.ok ? 'ok' : 'FAIL'} openrouter-chain — ${chain.detail}`)
    }
    return results
  })
}
