// Store proxy resolution & store configuration shape (extracted from config.ts
// so Tier-1 plain fetch and v2 discovery can resolve Tier-3 proxies without
// pulling config.ts's matcher imports into their module graph).

import { randomBytes } from 'node:crypto'

import { strictPositiveIntEnv } from '../deadlines.js'

export type FetchStrategy = 'plain' | 'browser'
export type StoreKind = 'brochure' | 'catalog' | 'hybrid'

export interface StoreConfig {
  slug: string
  name: string
  kind: StoreKind
  /** Which rung of the fetch ladder this store needs (§2). */
  strategy: FetchStrategy
  region: string
  website?: string
  family?: string
  maxPages: number
  /** Optional per-store proxy (Tier 3), read from this env var when set. */
  proxyEnv?: string
  /** Optional Apify Proxy key env var (issue #130). */
  apifyKeyEnv?: string
  /** Proxy ONLY the HTML tier when true (issue #179). */
  proxyHtmlOnly?: boolean
  /** Per-store header overrides merged over DEFAULT_HEADERS on the plain tier. */
  headerOverrides?: Record<string, string>
}

const APIFY_PROXY_HOST = 'proxy.apify.com'
const APIFY_PROXY_PORT = 8000

/**
 * The Apify Proxy connection string (issue #130):
 * `http://groups-<group>,session-<session>:<key>@proxy.apify.com:8000`.
 */
export function apifyProxyUrl(options: { key: string; group?: string; session?: string }): string {
  const params = [`groups-${options.group ?? 'RESIDENTIAL'}`]
  if (options.session) params.push(`session-${options.session}`)
  return (
    `http://${params.join(',')}:${encodeURIComponent(options.key)}` +
    `@${APIFY_PROXY_HOST}:${APIFY_PROXY_PORT}`
  )
}

const apifySessions = new Map<string, string>()

function apifySessionId(slug: string, kind: 'primary' | 'escalation' = 'primary'): string {
  const memoKey = kind === 'escalation' ? `${slug}:escalation` : slug
  const existing = apifySessions.get(memoKey)
  if (existing) return existing
  const id = `${memoKey.replace(/[^0-9a-zA-Z._~]/g, '_')}_${randomBytes(8).toString('hex')}`
  apifySessions.set(memoKey, id)
  return id
}

function resolveStoreProxy(
  store: StoreConfig,
  session: 'primary' | 'escalation' = 'primary'
): { url: string; envName: string } | undefined {
  if (store.apifyKeyEnv) {
    const key = process.env[store.apifyKeyEnv]?.trim()
    if (key) {
      return {
        url: apifyProxyUrl({ key, session: apifySessionId(store.slug, session) }),
        envName: store.apifyKeyEnv,
      }
    }
  }
  if (store.proxyEnv) {
    const legacy = process.env[store.proxyEnv]?.trim()
    if (legacy) return { url: legacy, envName: store.proxyEnv }
  }
  return undefined
}

/** The store's Tier-3 proxy URL (§2), or undefined when unset/blank. */
export function storeProxyUrl(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store)?.url
}

/** The env var NAME whose value is the store's effective Tier-3 proxy. */
export function storeProxyEnvName(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store)?.envName
}

/** The store's Tier-3 source composed for the browser tier's escalation session. */
export function storeEscalationProxyUrl(store: StoreConfig): string | undefined {
  return resolveStoreProxy(store, 'escalation')?.url
}

export const DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS = 90_000

/** The proxied navigation's goto budget. */
export function storeProxyGotoTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return strictPositiveIntEnv(
    'STORE_PROXY_GOTO_TIMEOUT_MS',
    DEFAULT_STORE_PROXY_GOTO_TIMEOUT_MS,
    env
  )
}

/** The Tier-3 proxy's effect for evidence lines, by env var NAME only (issue #133). */
export function proxyEvidenceLabel(store: StoreConfig): string {
  const name = storeProxyEnvName(store)
  if (name !== undefined) return `per-store (${name})`
  const candidates = [store.apifyKeyEnv, store.proxyEnv].filter(
    (envName): envName is string => envName !== undefined
  )
  return candidates.length > 0
    ? `none (${candidates.join(' or ')} unset)`
    : 'none (per-store proxy unset)'
}

/** Remove any trailing `[proxy=…]` fragment before appending the canonical label. */
export function stripTrailingProxyFragment(line: string): string {
  return line.replace(/ \[proxy=[^\]]*\]$/, '')
}
