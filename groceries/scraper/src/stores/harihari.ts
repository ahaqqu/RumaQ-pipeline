// Hari-Hari (issue #375 wave-2) — the first hybrid store. No live first-party
// website: harihari.co.id has served a WordPress under-construction page
// site-wide since 2020 (Wayback: zero promo content ever archived; wildcard
// DNS — no separate shop/API host). The owner approved the store's official
// X account, @hariharips ("Official Twitter Hari Hari Pasar Swalayan", June
// 2012, ~47K posts), as the automatable source (2026-11-01) at one profile
// fetch/day — the content is the store's own public posts at negligible
// volume; the platform-rule caveat (robots.txt disallow-all, X ToS) is
// owner-accepted and documented in the config entry.
//
// Guest access shape (probed live 2026-11-03, unauthenticated):
//   - the logged-out profile page (x.com/hariharips) server-renders the
//     latest ~5 tweets' DOM (href="/hariharips/status/<id>") — a server-side
//     payload cap, exactly the issue's research; scrolling does not extend it
//   - per-tweet embed JSON needs no auth:
//     cdn.syndication.twimg.com/tweet-result?id=<id>&token=<t> where
//     token = ((id/1e15)*Math.PI).toString(36) with '0' and '.' stripped —
//     the full caption, created_at and mediaDetails come back
//   - photos serve at ?format=jpg&name=large (~1.3 MB JPEG, 1137x1600) —
//     OCR-viable through the unchanged classify → OCR → publish flow
//
// Two publishable shapes ride their existing pipelines (the issue's parse
// plan):
//   - per-product price tweets: "Promo Kentang Granola Rp. 1.999/100g,
//     Periode 31 Oktober – 06 November 2026, Yuk Belanja." — parsed straight
//     into a CatalogItem (plain-text price path; the tweet's own product
//     photo is deliberately NOT queued for OCR — the text is the
//     higher-fidelity source and the photo would be redundant vision spend)
//   - catalog page scans: "Promo PAS 21 Halaman 1 – 3 Periode 01 – 15
//     November 2026" with 3 photos each — every photo becomes a BrochurePage
//     (media → OCR path); the caption's own period text is on the scanned
//     page itself, so the OCR flow reads it like any brochure
// "Halaman <n>" in the caption marks a catalog tweet decisively — a catalog
// caption mentioning a price must never parse as a price tweet.
//
// Failure posture (the issue's transport rules): the profile fetch rides the
// browser tier (strategy: 'browser', HARIHARI_PROXY_URL expected on the VPS);
// a blocked day is a skipped day — the pipeline's processHybridStore spends
// the day up front and maps non-interstitial failures to a green skip, and
// this plugin adds per-tweet tolerance: one deleted/unreachable tweet is a
// warning, never a store failure.

import { Effect } from 'effect'

import { parseIdrValue } from '../ocr/parse.js'
import { proxyEvidenceLabel, stripTrailingProxyFragment, type StoreConfig } from '../config.js'
import { boundedWarningLine } from '../publish/payload.js'
import {
  incapsulaChallengeKind,
  type NavigationResponse,
  type RenderedCards,
} from '../fetch/browser.js'
import type { CardCapture } from '../fetch/card-capture.js'
import { sentinelChallengeKind } from '../fetch/challenge.js'
import type { FetchError } from '../fetch/errors.js'
import { indexCaptures, itemCardCapture, settlePageEvidence, warnCaptureGap } from './evidence.js'
import type {
  BrochurePage,
  CatalogItem,
  FetchContext,
  HybridFetch,
  HybridStorePlugin,
} from './types.js'

export const PROFILE_URL = 'https://x.com/hariharips'
export const PROFILE_HANDLE = 'hariharips'

/**
 * The guest profile's per-tweet card (issue #29): X renders each tweet as an
 * <article> carrying its own /status/ link. The card is the screenshot
 * subject; the status link inside it is the key that maps the crop back to the
 * price tweet it belongs to.
 */
export const TWEET_CARD_SELECTOR = 'article'
export const TWEET_CARD_KEY_SELECTOR = 'a[href*="/status/"]'

/** The status id inside a card href or a tweet URL, or null when absent. */
export function statusIdFromHref(href: string): string | null {
  return /\/status\/(\d{10,20})(?:[/?#"'&]|$)/.exec(href)?.[1] ?? null
}

/** The syndication CDN's per-tweet JSON endpoint (no auth; token formula below). */
export const TWEET_RESULT_URL = 'https://cdn.syndication.twimg.com/tweet-result'

// Scraped media URLs are external input: only X's own photo CDN is ever
// downloaded (the OCR bytes path, not arbitrary hosts).
const MEDIA_HOST = 'pbs.twimg.com'

export function isAllowedMediaUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === MEDIA_HOST
  } catch {
    return false
  }
}

/**
 * The syndication token (issue #375's formula, verified live 2026-11-03):
 * ((id / 1e15) * Math.PI).toString(36) with '0' and '.' characters stripped.
 * Float math on the 19-digit id is intended — the endpoint accepts it.
 */
export function tweetResultToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/[0.]/g, '')
}

export function tweetResultUrl(id: string): string {
  return `${TWEET_RESULT_URL}?id=${id}&token=${tweetResultToken(id)}`
}

/**
 * Snowflake ordering without BigInt: ids are decimal strings of up to 19
 * digits; longer is newer, equal length compares lexicographically.
 */
export function compareStatusIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Status ids from the rendered profile DOM: /hariharips/status/<id> anchors
 * (the guest page ships each tweet ~3x across its DOM copies — deduped
 * here). The /photo/N and /video/1 deep links share the parent id and fold
 * in naturally. Newest first (snowflake = time-ordered).
 */
export function parseStatusIds(html: string): string[] {
  const ids = new Set<string>()
  const pattern = new RegExp(`/${PROFILE_HANDLE}/status/(\\d{10,20})(?=[/?#"'])`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html))) {
    ids.add(match[1]!)
  }
  return [...ids].sort((a, b) => compareStatusIds(b, a))
}

/** The syndication embed's fields this plugin consumes (runtime-checked). */
export interface TweetResult {
  id_str?: string
  created_at?: string
  text?: string
  mediaDetails?: { type?: string; media_url_https?: string }[]
}

/**
 * The browser tier renders a JSON endpoint's body inside its viewer markup
 * (<pre>{json}</pre>); the plain tier returns it raw. Either way the JSON
 * object is the slice between the first '{' and the last '}'.
 */
export function extractTweetJson(content: string): TweetResult | null {
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(content.slice(start, end + 1)) as TweetResult
  } catch {
    return null
  }
}

/** One parsed price tweet — the plain-text price path's input. */
export interface PriceTweet {
  name: string
  price: number
  unit: string | null
  period: string | null
}

/**
 * "Promo Kentang Granola Rp. 1.999/100g, Periode 31 Oktober – 06 November
 * 2026, Yuk Belanja." → the item fields. Name and price are required; unit
 * ("/100g") and the Periode clause are taken when present. URLs and tracker
 * noise ("Yuk Belanja.", t.co links) never reach the parsed fields.
 */
export function parsePriceTweet(text: string): PriceTweet | null {
  const cleaned = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const head =
    /^Promo\s+(?<name>.+?)\s+Rp\.?\s*(?<price>[\d.,]+)(?:\/(?<unit>[^\s,.]+))?(?:[,.]|$)/i.exec(
      cleaned
    )
  if (!head || !head.groups) return null
  const price = parseIdrValue(head.groups.price!)
  if (price === null) return null
  const periodMatch = /Periode\s+([^,.]+)/i.exec(cleaned)
  return {
    name: head.groups.name.trim(),
    price,
    unit: head.groups.unit ? head.groups.unit.trim() : null,
    period: periodMatch ? periodMatch[1]!.trim() : null,
  }
}

export function priceTweetToCatalogItem(tweet: PriceTweet, statusId: string): CatalogItem {
  return {
    name: tweet.name,
    brand: null,
    unit: tweet.unit,
    price: tweet.price,
    pageUrl: `https://x.com/${PROFILE_HANDLE}/status/${statusId}`,
    // parsePeriod downstream turns "31 Oktober – 06 November 2026" into the
    // ISO pair it can (until-date; cross-month ranges are the shared
    // parser's documented limit — same as the OCR path's periods).
    period: tweet.period,
  }
}

/** Catalog captions ("Promo PAS 21 Halaman 1 – 3 …") — decisive by design. */
export function isCatalogCaption(text: string): boolean {
  return /halaman\s*\d/i.test(text)
}

/**
 * The page count a catalog caption declares ("Halaman 1 – 3" → 3), or null
 * when the caption carries no parseable range. The comparison against the
 * photos that actually arrived makes a dropped upload observable (review
 * A5) — a warn, not a failure: OCR of what did arrive is still worth
 * publishing, and the manual fallback covers the gap.
 */
export function declaredPageCount(text: string): number | null {
  const range = /halaman\s*(\d+)\s*[\u2013\u2014-]\s*(\d+)/i.exec(text)
  if (!range) return null
  const first = Number.parseInt(range[1]!, 10)
  const last = Number.parseInt(range[2]!, 10)
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return null
  return last - first + 1
}

/**
 * The OCR-viable variant URL (probed 2026-11-03: 200, image/jpeg,
 * 1137x1600), built through URL so a media URL that ever arrives with an
 * existing query string is overridden correctly instead of doubled ('?…?…'
 * would fold the intended params into a value and silently serve the
 * original size).
 */
export function largeMediaUrl(mediaUrl: string): string | null {
  try {
    const url = new URL(mediaUrl)
    url.searchParams.set('format', 'jpg')
    url.searchParams.set('name', 'large')
    return url.toString()
  } catch {
    return null
  }
}

export function mediaPagesFromTweet(tweet: TweetResult, statusId: string): BrochurePage[] {
  const photos = (tweet.mediaDetails ?? []).filter(
    (media): media is { type: 'photo'; media_url_https: string } =>
      media.type === 'photo' &&
      typeof media.media_url_https === 'string' &&
      isAllowedMediaUrl(media.media_url_https)
  )
  const tweetUrl = `https://x.com/${PROFILE_HANDLE}/status/${statusId}`
  const pages: BrochurePage[] = []
  photos.forEach((photo, index) => {
    const imageUrl = largeMediaUrl(photo.media_url_https)
    if (imageUrl === null) return
    pages.push({
      imageUrl,
      brochureUrl: tweetUrl,
      filename: `tweet-${statusId}-p${index + 1}.jpg`,
    })
  })
  return pages
}

// ---------------------------------------------------------------------------
// Blocked-day evidence (issue #133): the zero-ids branch used to say "login
// wall or interstitial" with NO evidence of which wall. The evidence block
// rides the SAME warning line, naming what the transport saw (status,
// content-type, bounded redirect tail), what the body carries (title,
// login-copy count, article count, challenge markers, bounded tag-stripped
// excerpt), which detection branch fired, and whether the store's Tier-3
// proxy was in effect. Everything is bounded; the proxy is named by ENV VAR
// ONLY — its URL (and any credentials in it) must never reach the log.
// ---------------------------------------------------------------------------

/** The `<title>` text's bound in the evidence block. */
const TITLE_MAX_CHARS = 120

/** The content-type field's bound (charset noise never eats the line). */
const CONTENT_TYPE_MAX_CHARS = 60

/** The tag-stripped body excerpt's bound (issue #133: ~400 chars). */
export const BLOCKED_DAY_EXCERPT_CHARS = 400

/** The X wall's login copy: "Sign in to X to see…", the header "Log in". */
const LOGIN_COPY = /\b(?:sign|log)\s*in\b/gi

/** An `<article>` open tag — the zero-ids branch's "did the DOM render cards" marker. */
const ARTICLE_TAG = /<article[\s>]/gi

/** Script/style elements WITH their content — a challenge page is mostly script. */
const SCRIPT_OR_STYLE = /<(script|style)\b[\s\S]*?<\/\1>/gi

/** Every case-insensitive match of `pattern` in `text` (no empty matches — both anchors exclude one). */
function countMatches(text: string, pattern: RegExp): number {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  )
  let count = 0
  while (global.exec(text) !== null) count += 1
  return count
}

/** `value` trimmed to `max` chars — a bound, not an ellipsis-marked excerpt. */
function boundText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max)
}

/**
 * The page's `<title>` text, entity-decoded (decodeLogText — numeric
 * entities dropped exactly like the body, so a bidi-override payload in a
 * crafted title cannot spoof the line), whitespace-collapsed and bounded;
 * null when there is none — the absence itself is evidence (the TSP
 * interstitial's no-title shape is the fetch tiers' own gate).
 */
export function profileTitleText(html: string): string | null {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (title === null) return null
  const text = decodeLogText(title[1]!).replace(/\s+/g, ' ').trim()
  return text.length === 0 ? null : boundText(text, TITLE_MAX_CHARS)
}

/**
 * Log-safe text decode: the five safe named entities decode, with `&amp;`
 * LAST so a double-escaped `&amp;lt;` reads back as the literal text it
 * names instead of re-arming a tag inside the log line; numeric entities
 * drop to spaces rather than be trusted in — they can encode control or
 * bidi-override characters that would spoof a grepped line.
 */
function decodeLogText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:\d+|[xX][0-9a-fA-F]+);/g, ' ')
    .replace(/&amp;/g, '&')
}

/**
 * The page's human-readable body text (issue #133): script/style CONTENT is
 * dropped (a challenge page is mostly script — the fingerprint is reported
 * in the markers, not flooded into the line), tags become spaces (markup
 * noise like an `/i/flow/login` href or a comment never inflates the
 * login-copy count), entities decode log-safely (decodeLogText), and the
 * result is whitespace-collapsed.
 */
function bodyText(html: string): string {
  return decodeLogText(html.replace(SCRIPT_OR_STYLE, ' ').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * A bounded body excerpt (issue #133): bodyText (stripped BEFORE the cut —
 * no partial-tag garbage), sliced at BLOCKED_DAY_EXCERPT_CHARS with a
 * trailing ellipsis when truncated.
 */
export function blockedDayExcerpt(html: string): string {
  return excerptOf(bodyText(html))
}

/** The text-side cut behind `blockedDayExcerpt`, shared with the evidence assembly. */
function excerptOf(text: string): string {
  return text.length <= BLOCKED_DAY_EXCERPT_CHARS
    ? text
    : `${text.slice(0, BLOCKED_DAY_EXCERPT_CHARS)}…`
}

// The proxy evidence label (`proxy=per-store (HARIHARI_APIFY_KEY)` …) moved to
// config.ts with issue #130's follow-up: the blocked-day evidence block AND
// the transport-failure warnings compose the SAME env-name-only label from
// the SAME resolution — one definition cannot drift between the two surfaces.

/** One blocked-day evidence block: the transport's view plus the body's markers. */
export interface BlockedDayEvidence {
  /** Effective HTTP status of the last response; null when unobserved. */
  status: number | null
  /** The last response's content-type, bounded; null when absent/unobserved. */
  contentType: string | null
  /** The redirect chain's bounded tail, final URL last; null when none seen. */
  redirects: string | null
  /** The proxy label (env-var name only, never the URL). */
  proxy: string
  /**
   * Which detection branch fired: `challenge: <kind>` when an anti-bot
   * fingerprint the code already sniffs for is present; `articles-no-status-ids`
   * when the DOM rendered article cards none of which carried a parseable
   * status link (structure-drift suspicion, not a wall — X's chrome carries
   * login copy on every guest page, so login copy alone must not name a
   * wall); `login-wall` when login copy sits on an article-free page;
   * `zero-article` otherwise.
   */
  branch: string
  /** The page's `<title>` text; null = no title (the interstitial shape). */
  title: string | null
  /** The discriminating markers: challenge kind, login-copy count, article count. */
  markers: string[]
  /** The bounded tag-stripped body excerpt. */
  excerpt: string
}

/**
 * Assemble the evidence from the zero-id profile read (issue #133). The nav
 * metadata is optional: a path that could not observe a response (a test
 * context without capture support) degrades to body-only markers and an
 * unknown status, never a fabricated one.
 */
export function blockedDayEvidence(
  store: StoreConfig,
  html: string,
  nav?: NavigationResponse
): BlockedDayEvidence {
  const kind = incapsulaChallengeKind(html) ?? sentinelChallengeKind(html)
  // The stripped text is computed ONCE: the login copy counts on it (the
  // wall's readable copy is the evidence, not how many hrefs or comments say
  // "login" — issue #133) and the excerpt cuts it (review: one bodyText per
  // evidence assembly, never two that could drift).
  const text = bodyText(html)
  const logins = countMatches(text, LOGIN_COPY)
  // The article tags count OUTSIDE script/style content — the same
  // no-script-noise rule as the login count: X embeds DOM copies of its
  // payloads in script JSON, which is markup, not rendered articles.
  const articles = countMatches(html.replace(SCRIPT_OR_STYLE, ' '), ARTICLE_TAG)
  const markers: string[] = []
  if (kind !== null) markers.push(`challenge: ${kind}`)
  if (logins > 0) markers.push(`login: ${logins}`)
  markers.push(`articles: ${articles}`)
  return {
    status: nav?.status ?? null,
    contentType:
      nav?.contentType === undefined || nav.contentType === null
        ? null
        : boundText(nav.contentType, CONTENT_TYPE_MAX_CHARS),
    redirects: nav?.redirects ?? null,
    proxy: proxyEvidenceLabel(store),
    // The declared contract (interface above): login-wall needs an
    // article-free page — login copy is X chrome on EVERY guest page, so a
    // page that rendered articles but zero parseable status links is
    // structure drift, and labelling it a wall would send the operator
    // chasing the proxy (review A1).
    branch:
      kind !== null
        ? `challenge: ${kind}`
        : articles > 0
          ? 'articles-no-status-ids'
          : logins > 0
            ? 'login-wall'
            : 'zero-article',
    title: profileTitleText(html),
    markers,
    excerpt: excerptOf(text),
  }
}

/**
 * The evidence block as the warning line's parenthesized suffix (issue
 * #133): one bounded, greppable line — `status=200, ct=text/html, proxy=…,
 * branch=…, title=…, markers=[…], body="…"`. Title and body ride
 * JSON.stringify so an embedded quote cannot break the single-line shape.
 */
export function formatBlockedDayEvidence(evidence: BlockedDayEvidence): string {
  const fields = [
    `status=${evidence.status ?? '?'}`,
    `ct=${evidence.contentType ?? '?'}`,
    ...(evidence.redirects ? [`redirect=${evidence.redirects}`] : []),
    `proxy=${evidence.proxy}`,
    `branch=${evidence.branch}`,
    `title=${JSON.stringify(evidence.title)}`,
    `markers=[${evidence.markers.join(', ')}]`,
    `body=${JSON.stringify(evidence.excerpt)}`,
  ]
  return `(${fields.join(', ')})`
}

export function createHariHariPlugin(config: StoreConfig): HybridStorePlugin {
  return {
    config,
    listHybrid(ctx: FetchContext): Effect.Effect<HybridFetch, FetchError> {
      return Effect.gen(function* () {
        // ONE profile fetch per run (the pipeline's x-state gate guarantees
        // at most one per day). Zero parsed ids = the login wall, an
        // interstitial, or a redesign — a blocked day either way: the
        // pipeline consumes the day's spend and the window stays null, so
        // the next successful fetch's gap check catches whatever was missed.
        // When the tier can screenshot, the SAME live page crops each tweet
        // card (issue #29) — the price tweets' visual evidence. A capture
        // failure is a warning, never a blocked day.
        const profile: RenderedCards = ctx.captureCards
          ? yield* ctx.captureCards(PROFILE_URL, {
              capture: itemCardCapture(TWEET_CARD_SELECTOR, TWEET_CARD_KEY_SELECTOR),
            })
          : { html: yield* ctx.fetchRendered(PROFILE_URL), cards: [] as CardCapture[] }
        // One index for the profile page (thermos B1, PR #30): a price tweet's
        // crop is a status-id lookup, not a scan of every card per tweet.
        const evidenceByStatus = indexCaptures(profile.cards, statusIdFromHref)
        const ids = parseStatusIds(profile.html)
        if (ids.length === 0) {
          // Issue #133: the blocked-day verdict now carries its evidence —
          // which wall (status/content-type/redirect, title, markers,
          // bounded excerpt), which branch fired, proxy in effect or not.
          // Blocked-day semantics are unchanged: window stays null, the
          // watermark is kept, the day is spent.
          //
          // Thermos A1 on #199: the block's own per-field bounds (excerpt
          // 400, title 120, redirect tail 240) sum past the contract's
          // per-warning cap on realistic pages (measured 590-868 units), and
          // ONE over-cap warning 400s the WHOLE run report at ingest — that
          // night's monitor row lost for every store. The line rides the
          // same clamp as every other producer warning; the evidence fields
          // compose in order status → ct → redirect → proxy → branch →
          // title → markers → body, so the end-cut always sacrifices
          // title/markers/body detail while status= and the proxy=
          // attribution ALWAYS survive. Sub-cap lines are byte-identical to
          // the unclamped composition (the #133 shapes).
          ctx.warn(
            boundedWarningLine(
              `X profile rendered 0 status ids — treated as a blocked day (login wall or ` +
                `interstitial): ${PROFILE_URL} `,
              formatBlockedDayEvidence(blockedDayEvidence(config, profile.html, profile.nav)),
              ''
            )
          )
          return { items: [], pages: [], window: null, failedEmbedIds: [] }
        }

        // maxPages is the per-run navigation budget (alfamart precedent:
        // 1 profile + maxPages embeds) AND the OCR-page budget (review A4:
        // the queued media pages are clamped below). The guest window is
        // server-capped at ~5 today, so the budget is headroom, not the
        // operative limit.
        const items: CatalogItem[] = []
        // The profile page's price items BEFORE they settle (issue #31): the
        // shortfall warning and the page's crop upload both measure THIS
        // array, then only its settled (URL-carrying) copy joins `items`.
        const priceItems: CatalogItem[] = []
        const pages: BrochurePage[] = []
        const failedEmbedIds: string[] = []
        for (const id of ids.slice(0, Math.max(1, config.maxPages))) {
          // Per-tweet tolerance: one deleted tweet (404 — permanent, no
          // retry) or a malformed embed is a warning, never a store failure.
          const embed = yield* ctx.fetchHtml(tweetResultUrl(id)).pipe(
            Effect.catchIf(
              () => true,
              (error: FetchError) => {
                // The embeds ride the SAME egress as the profile fetch (the
                // browser tier, storeProxyUrl — issue #130), so this X-fetch
                // failure names it too: the SAME env-name-only label the
                // blocked-day evidence block carries (proxyEvidenceLabel),
                // clamped #192-style (boundedWarningLine) so a pathological
                // error can neither break the 500-char contract cap nor cut
                // the attribution off. Thermos C1 on #202: a transport-timeout
                // escalation failure already carries its own ` [proxy=…]`
                // fragment — strip it and append the canonical label once, so
                // the escalated night carries exactly one attribution, and
                // the tail-carrying clamp still guarantees it survives.
                const errorLine = stripTrailingProxyFragment(String(error))
                ctx.warn(
                  boundedWarningLine(
                    `Hari-Hari embed fetch failed for status ${id} — skipped: `,
                    errorLine,
                    ` [proxy=${proxyEvidenceLabel(config)}]`
                  )
                )
                return Effect.succeed<string | null>(null)
              }
            )
          )
          if (embed === null) {
            failedEmbedIds.push(id)
            continue
          }
          const tweet = extractTweetJson(embed)
          if (!tweet || typeof tweet.text !== 'string') {
            ctx.warn(`Hari-Hari embed for status ${id} was unreadable — skipped`)
            failedEmbedIds.push(id)
            continue
          }

          // Catalog captions are decisive: their page scans ride the OCR
          // path even if a caption ever mentions a price.
          if (isCatalogCaption(tweet.text)) {
            const captionPages = mediaPagesFromTweet(tweet, id)
            if (captionPages.length === 0) {
              // A "Halaman" caption with zero eligible photos — the period's
              // pages are lost (review A5: never a silent leaf).
              ctx.warn(
                `Hari-Hari catalog caption carried no eligible photos — period pages lost: ` +
                  `${id} (manual fallback covers the period)`
              )
            } else {
              const declared = declaredPageCount(tweet.text)
              if (declared !== null && captionPages.length < declared) {
                ctx.warn(
                  `Hari-Hari caption declares ${declared} pages but ${captionPages.length} ` +
                    `photos arrived — partial catalog period (manual fallback covers the ` +
                    `gap): ${id}`
                )
              }
              pages.push(...captionPages)
            }
            continue
          }
          const priceTweet = parsePriceTweet(tweet.text)
          if (priceTweet) {
            // The plain-text price path; the product photo is redundant
            // vision spend and is deliberately not queued.
            const item = priceTweetToCatalogItem(priceTweet, id)
            // The tweet's own card crop (issue #29), keyed by the status id
            // the card's link carries. The guest page ships each tweet a few
            // times in its DOM copies — evidenceForCapture takes the first,
            // so the duplicates are harmless.
            const evidence = evidenceByStatus.get(id) ?? null
            priceItems.push(evidence ? { ...item, evidence } : item)
            continue
          }
          // Unparseable caption WITH photos → OCR recovery (the photo may be
          // a catalog page whose caption phrasing drifted). Neither → warn.
          const recoveryPages = mediaPagesFromTweet(tweet, id)
          if (recoveryPages.length > 0) {
            pages.push(...recoveryPages)
          } else {
            ctx.warn(
              `Hari-Hari status ${id} carried no price pattern and no photo — skipped ` +
                `(text: ${tweet.text.slice(0, 80)})`
            )
          }
        }
        // Issue #29: one line naming the tweets whose card crop is missing —
        // the shared shortfall definition (thermos A2/B2, PR #30), so both
        // catalogue plugins mean the same thing by "captured". A warning only
        // when the capture actually RAN (a page without capture support has no
        // screenshots to lose), never a store failure. Measured BEFORE the
        // settle below, which releases the bytes the measure counts.
        warnCaptureGap(ctx.warn, {
          storeName: 'Hari-Hari',
          pageUrl: PROFILE_URL,
          items: priceItems,
          captures: profile.cards,
          captureAttempted: profile.captureAttempted,
          captureNote: profile.captureNote,
        })
        // Issue #31: settle the profile page's crops NOW — it is the only
        // page this flow captures, but the same discipline as Alfamart keeps
        // the run's retained crop memory at one page and gives the text-tweet
        // items their object URLs before they leave the fetch leg.
        items.push(...(yield* settlePageEvidence(ctx.uploadEvidence, PROFILE_URL, priceItems)))
        // Review A4: the OCR-page budget is an enforced invariant, like
        // every other store's cap — the newest tweets queue first (window
        // order), the overflow rides a later run's novelty pass.
        const cappedPages = pages.length > config.maxPages ? pages.slice(0, config.maxPages) : pages
        if (cappedPages.length < pages.length) {
          ctx.warn(
            `Hari-Hari queued ${pages.length} media pages, clamped at maxPages ` +
              `(${config.maxPages}) — ${pages.length - cappedPages.length} page(s) ride a ` +
              'later run (novelty keeps the dropped images from re-OCR)'
          )
        }
        return { items, pages: cappedPages, window: ids, failedEmbedIds }
      })
    },
  }
}
