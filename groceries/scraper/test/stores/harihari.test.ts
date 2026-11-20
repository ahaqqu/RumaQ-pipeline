// Hari-Hari hybrid plugin tests (issue #375) — status-id extraction from the
// guest profile DOM, the syndication token formula, price-tweet parsing, and
// the media→OCR / text→catalog split. Fixtures mirror the live probes of
// 2026-11-03 (profile.html is the real 148 KB guest page trimmed to the DOM
// the parser reads; the tweet-*.json files mirror the embed endpoint's
// probed shape).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  blockedDayEvidence,
  blockedDayExcerpt,
  compareStatusIds,
  createHariHariPlugin,
  declaredPageCount,
  extractTweetJson,
  formatBlockedDayEvidence,
  isAllowedMediaUrl,
  isCatalogCaption,
  largeMediaUrl,
  mediaPagesFromTweet,
  parsePriceTweet,
  parseStatusIds,
  PROFILE_URL,
  profileTitleText,
  priceTweetToCatalogItem,
  tweetResultToken,
  tweetResultUrl,
  type TweetResult,
} from '../../src/stores/harihari.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import type { CardCapture } from '../../src/fetch/card-capture.js'
import type { NavigationResponse } from '../../src/fetch/browser.js'
import { FetchHttpStatus, FetchTransport, type FetchError } from '../../src/fetch/errors.js'
import type { FetchContext } from '../../src/stores/types.js'
import { challengeHtml, f5BlockHtml, fullFetchContext } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/harihari', name), 'utf8')
}

function loadTweet(id: string): string {
  return loadFixture(`tweet-${id}.json`)
}

describe('compareStatusIds', () => {
  it('orders snowflakes without BigInt: length first, then lexicographic', () => {
    // 19-digit vs 18-digit: the 19-digit snowflake is newer.
    expect(compareStatusIds('2116689427107811554', '116689427107811554')).toBeGreaterThan(0)
    // Same length: decimal lexicographic order is numeric order.
    expect(compareStatusIds('2116689427107811554', '2116689427107811553')).toBeGreaterThan(0)
    expect(compareStatusIds('2116689427107811554', '2116689427107811554')).toBe(0)
  })
})

describe('tweetResultToken', () => {
  it('reproduces the verified token for a live id', () => {
    // Probed 2026-11-03: this id+token pair returned HTTP 200 with the full
    // embed JSON from cdn.syndication.twimg.com.
    expect(tweetResultToken('2116689427107811554')).toBe('54prxmwz6gf')
  })

  it('strips 0 and . characters from the base36 form', () => {
    const raw = ((Number('2116689427107811554') / 1e15) * Math.PI).toString(36)
    expect(raw).toMatch(/[0.]/)
    expect(tweetResultToken('2116689427107811554')).not.toMatch(/[0.]/)
  })

  it('builds the embed URL', () => {
    expect(tweetResultUrl('2116689427107811554')).toBe(
      'https://cdn.syndication.twimg.com/tweet-result?id=2116689427107811554&token=54prxmwz6gf'
    )
  })
})

describe('parseStatusIds', () => {
  it('dedupes the guest page DOM copies and folds in photo deep links, newest first', () => {
    const ids = parseStatusIds(loadFixture('profile.html'))
    expect(ids).toHaveLength(5)
    expect(ids[0]).toBe('2116689427107811554')
    expect(ids[ids.length - 1]).toBe('2116385503817920753')
    expect(ids).toEqual([...ids].sort((a, b) => compareStatusIds(b, a)))
  })

  it('finds no ids on the login wall', () => {
    expect(parseStatusIds(loadFixture('login-wall.html'))).toEqual([])
  })
})

describe('isCatalogCaption', () => {
  it('detects the page-range marker decisively, case-insensitively', () => {
    expect(isCatalogCaption('Promo PAS 21 Halaman 1 – 3 Periode 01 – 15 November 2026')).toBe(true)
    expect(isCatalogCaption('Produk Fresh halaman 2 berlaku 01 – 07 November 2026')).toBe(true)
    expect(isCatalogCaption('Promo Kentang Granola Rp. 1.999/100g, Periode 31 Oktober')).toBe(false)
  })
})

describe('parsePriceTweet', () => {
  it('parses the observed per-product tweet shape', () => {
    const tweet = parsePriceTweet(
      'Promo Kentang Granola Rp. 1.999/100g, Periode 31 Oktober – 06 November 2026, Yuk Belanja. https://t.co/N59NpDYjhe'
    )
    expect(tweet).toEqual({
      name: 'Kentang Granola',
      price: 1999,
      unit: '100g',
      period: '31 Oktober – 06 November 2026',
    })
  })

  it('parses a tweet without a unit or period clause', () => {
    expect(parsePriceTweet('Promo Kopi Sachet Rp. 12.500')).toEqual({
      name: 'Kopi Sachet',
      price: 12500,
      unit: null,
      period: null,
    })
  })

  it('returns null for catalog captions and non-price chatter', () => {
    expect(parsePriceTweet('Promo PAS 21 Halaman 1 – 3 Periode 01 – 15 November 2026')).toBeNull()
    expect(parsePriceTweet('Yuk Belanja di HARI HARI Pasar Swalayan!')).toBeNull()
    expect(parsePriceTweet('Promo Tidak Ada Harga di sini')).toBeNull()
  })
})

describe('declaredPageCount', () => {
  it('parses the caption page range', () => {
    expect(declaredPageCount('Promo PAS 21 Halaman 1 – 3 Periode 01 – 15 November 2026')).toBe(3)
    expect(declaredPageCount('Promo PAS 21 Halaman 4 – 6 Periode')).toBe(3)
    expect(declaredPageCount('halaman 2 berlaku')).toBeNull()
    expect(declaredPageCount('Promo Kentang Granola Rp. 1.999/100g')).toBeNull()
  })
})

describe('largeMediaUrl', () => {
  it('appends the OCR-viable variant through URL (query-safe)', () => {
    expect(largeMediaUrl('https://pbs.twimg.com/media/HV7viRqbkAAQlxe.jpg')).toBe(
      'https://pbs.twimg.com/media/HV7viRqbkAAQlxe.jpg?format=jpg&name=large'
    )
    // A pre-parameterized URL is overridden, never doubled (review A6).
    expect(largeMediaUrl('https://pbs.twimg.com/media/x.jpg?format=jpg&name=900x900')).toBe(
      'https://pbs.twimg.com/media/x.jpg?format=jpg&name=large'
    )
    expect(largeMediaUrl('not a url')).toBeNull()
  })
})

describe('extractTweetJson', () => {
  it('parses the raw syndication body', () => {
    const tweet = extractTweetJson(loadTweet('2116385503817920753'))
    expect(tweet!.id_str).toBe('2116385503817920753')
  })

  it('parses the browser-tier pre-wrapped body', () => {
    const wrapped = `<html><head></head><body><pre style="word-wrap: break-word">${loadTweet('2116385503817920753')}</pre></body></html>`
    expect(extractTweetJson(wrapped)!.id_str).toBe('2116385503817920753')
  })

  it('returns null for garbage and empty content', () => {
    expect(extractTweetJson('')).toBeNull()
    expect(extractTweetJson('<html><body>challenge page</body></html>')).toBeNull()
    expect(extractTweetJson('{broken json')).toBeNull()
  })
})

describe('mediaPagesFromTweet', () => {
  const tweet = JSON.parse(loadTweet('2116689427107811554')) as TweetResult

  it('maps every photo to an OCR-viable page with the tweet as deep link', () => {
    const pages = mediaPagesFromTweet(tweet, '2116689427107811554')
    expect(pages).toHaveLength(3)
    expect(pages[0]).toEqual({
      imageUrl: 'https://pbs.twimg.com/media/HV7viRqbkAAQlxe.jpg?format=jpg&name=large',
      brochureUrl: 'https://x.com/hariharips/status/2116689427107811554',
      filename: 'tweet-2116689427107811554-p1.jpg',
    })
  })

  it('drops off-host media instead of downloading it', () => {
    const hostile: TweetResult = {
      id_str: '1',
      text: 'x',
      mediaDetails: [
        { type: 'photo', media_url_https: 'https://evil.example/media/HACK.jpg' },
        { type: 'video', media_url_https: 'https://pbs.twimg.com/media/VIDEO.mp4' },
        { type: 'photo', media_url_https: 'not a url' },
      ],
    }
    expect(mediaPagesFromTweet(hostile, '1')).toEqual([])
  })
})

describe('isAllowedMediaUrl', () => {
  it('allows the X photo CDN only', () => {
    expect(isAllowedMediaUrl('https://pbs.twimg.com/media/HV7viRqbkAAQlxe.jpg')).toBe(true)
    expect(isAllowedMediaUrl('https://pbs.twimg.com.evil.com/media/x.jpg')).toBe(false)
    expect(isAllowedMediaUrl('https://x.com/media/x.jpg')).toBe(false)
    expect(isAllowedMediaUrl('not a url')).toBe(false)
  })
})

describe('priceTweetToCatalogItem', () => {
  it('maps the price tweet onto the catalog item with the tweet deep link', () => {
    const tweet = parsePriceTweet(
      'Promo Ayam Broiler Utuh Rp. 4.090/100g, Periode 31 Oktober – 04 November 2026, Yuk Belanja.'
    )!
    expect(priceTweetToCatalogItem(tweet, '2116385592271597569')).toEqual({
      name: 'Ayam Broiler Utuh',
      brand: null,
      unit: '100g',
      price: 4090,
      pageUrl: 'https://x.com/hariharips/status/2116385592271597569',
      period: '31 Oktober – 04 November 2026',
    })
  })
})

describe('hari-hari plugin', () => {
  function contextWith(overrides: {
    fetchRendered?: (url: string) => string
    fetchHtml?: (url: string) => string
    captureCards?: (url: string) => CardCapture[]
    uploadEvidence?: FetchContext['uploadEvidence']
  }) {
    return fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      ...(overrides.uploadEvidence ? { uploadEvidence: overrides.uploadEvidence } : {}),
      ...(overrides.captureCards
        ? {
            captureCards: (url: string) =>
              Effect.succeed({
                html: loadFixture('profile.html'),
                cards: overrides.captureCards!(url),
                captureAttempted: true,
              }),
          }
        : {}),
      fetchRendered: (url) =>
        overrides.fetchRendered
          ? Effect.sync(() => overrides.fetchRendered!(url))
          : Effect.sync(() => {
              expect(url).toBe(PROFILE_URL)
              return loadFixture('profile.html')
            }),
      fetchHtml: (url) =>
        overrides.fetchHtml
          ? Effect.sync(() => overrides.fetchHtml!(url))
          : Effect.sync(() => {
              const id = /id=(\d+)/.exec(url)![1]!
              return loadTweet(id)
            }),
    })
  }

  it('splits the window into price items and OCR pages in one profile fetch', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const fetched: string[] = []
    const context = contextWith({
      fetchHtml: (url) => {
        fetched.push(url)
        const id = /id=(\d+)/.exec(url)![1]!
        return loadTweet(id)
      },
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    // One profile fetch + one embed per window tweet.
    expect(fetched).toHaveLength(5)
    expect(result.window).toHaveLength(5)
    // 3 price tweets ride the plain-text price path.
    // Newest tweet first — the window is snowflake-desc.
    expect(result.items.map((item) => item.name)).toEqual([
      'Ayam Broiler Utuh',
      'Tomat Bandung',
      'Kentang Granola',
    ])
    expect(result.items[0]).toMatchObject({ price: 4090, unit: '100g' })
    // 2 catalog tweets ride the OCR path with 3 photos each.
    expect(result.pages).toHaveLength(6)
    // Newest catalog tweet (PAS 1-3) queues its photos first.
    expect(result.pages[0]!.filename).toBe('tweet-2116689427107811554-p1.jpg')
  })

  it('does not double the proxy fragment when the embed failure already carries one (thermos C1 on #202)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      // The profile fetch SUCCEEDS (the window has ids), so the embed loop
      // runs; every embed fetch fails with the ESCALATION'S failure shape —
      // a typed transport error whose message already ends with the
      // ` [proxy=…]` fragment the escalation composes (thermos B1 shape).
      fetchRendered: () => Effect.sync(() => loadFixture('profile.html')),
      fetchHtml: (url) =>
        Effect.fail(
          new FetchTransport({
            url,
            cause: 'cause',
            message:
              'Navigation failed for x — the Tier-3 escalation navigation also failed ' +
              '[proxy=per-store (HARIHARI_APIFY_KEY)]',
          })
        ),
    })
    await Effect.runPromise(plugin.listHybrid(context))
    const embedWarnings = context.warnings.filter((warning) =>
      warning.includes('embed fetch failed')
    )
    expect(embedWarnings.length).toBeGreaterThan(0)
    for (const warning of embedWarnings) {
      // One fragment, not two: the failure's own fragment is stripped and the
      // canonical label appended exactly once — the escalated night carries
      // one attribution, and the tail-carrying clamp keeps it last.
      expect((warning.match(/\[proxy=/g) ?? []).length).toBe(1)
    }
  })

  it('treats a zero-id profile as a blocked day (window null, nothing fetched further)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    let embedFetches = 0
    const context = contextWith({
      fetchRendered: () => loadFixture('login-wall.html'),
      fetchHtml: () => {
        embedFetches++
        return '{}'
      },
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    expect(result).toEqual({ items: [], pages: [], window: null, failedEmbedIds: [] })
    expect(embedFetches).toBe(0)
    expect(context.warnings[0]).toContain('blocked day')
  })

  it('clamps queued media pages at maxPages with a warning (review A4)', async () => {
    const config = { ...storeBySlug(loadConfig(), 'hari-hari')!, maxPages: 3 }
    const plugin = createHariHariPlugin(config)
    const context = contextWith({})
    const result = await Effect.runPromise(plugin.listHybrid(context))
    // The two catalog tweets queue 6 pages; the cap keeps the newest 3.
    expect(result.pages).toHaveLength(3)
    expect(result.pages[0]!.filename).toBe('tweet-2116689427107811554-p1.jpg')
    expect(context.warnings.some((warning) => warning.includes('clamped at maxPages'))).toBe(true)
  })

  it('warns when a catalog caption carries no eligible photos (review A5)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const context = contextWith({
      fetchHtml: (url) => {
        const id = /id=(\d+)/.exec(url)![1]!
        if (id === '2116689427107811554') {
          // The "Halaman 1 – 3" tweet arrives with its photos stripped.
          return JSON.stringify({
            id_str: id,
            text: 'Promo PAS 21 Halaman 1 – 3 Periode 01 – 15 November 2026',
            mediaDetails: [],
          })
        }
        return loadTweet(id)
      },
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    expect(result.pages.some((page) => page.brochureUrl.endsWith('2116689427107811554'))).toBe(
      false
    )
    expect(context.warnings.some((warning) => warning.includes('no eligible photos'))).toBe(true)
  })

  it('warns when fewer photos arrive than the caption declares (review A5)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const context = contextWith({
      fetchHtml: (url) => {
        const id = /id=(\d+)/.exec(url)![1]!
        if (id === '2116689427107811554') {
          // "Halaman 1 – 3" declares 3 pages; one photo was dropped.
          return JSON.stringify({
            id_str: id,
            text: 'Promo PAS 21 Halaman 1 – 3 Periode 01 – 15 November 2026',
            mediaDetails: [
              { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/HV7viRqbkAAQlxe.jpg' },
            ],
          })
        }
        return loadTweet(id)
      },
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    expect(
      result.pages.filter((page) => page.brochureUrl.endsWith('2116689427107811554'))
    ).toHaveLength(1)
    expect(context.warnings.some((warning) => warning.includes('declares 3 pages but 1'))).toBe(
      true
    )
  })

  it('skips one failed embed with a warning, never failing the store', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const context = contextWith({
      fetchHtml: (url) => {
        const id = /id=(\d+)/.exec(url)![1]!
        if (id === '2116385554065702969') throw new Error('404 deleted tweet')
        return loadTweet(id)
      },
    })
    // fetchHtml failures must surface as typed errors — the context helper's
    // throw would defect, so serve a failing Effect instead.
    const effect = plugin.listHybrid({
      ...context,
      fetchHtml: (url) => {
        const id = /id=(\d+)/.exec(url)![1]!
        if (id === '2116385554065702969')
          return Effect.fail({ _tag: 'FetchHttpStatus', status: 404 } as never)
        return Effect.succeed(loadTweet(id))
      },
    })
    const result = await Effect.runPromise(effect)
    expect(result.window).toHaveLength(5)
    // The deleted tweet's price item is gone; the other two publish.
    expect(result.items).toHaveLength(2)
    expect(context.warnings[0]).toContain('2116385554065702969')
  })

  it('attaches each price tweet its own card crop, keyed by the status anchor (issue #29)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const ids = parseStatusIds(loadFixture('profile.html'))
    const cropFor = (id: string) => new Uint8Array([0xff, 0xd8, Number(id.at(-1) ?? 1)])
    const context = contextWith({
      // The guest profile's card links are root-relative hrefs; the plugin
      // maps them back to the tweet by the status id inside the path.
      captureCards: () =>
        ids.map((id) => ({
          key: `/hariharips/status/${id}`,
          bytes: cropFor(id),
          contentType: 'image/jpeg',
        })),
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    // All 3 price tweets carry the crop of THEIR card, not a neighbour's.
    expect(result.items).toHaveLength(3)
    for (const item of result.items) {
      const id = /\/status\/(\d+)/.exec(item.pageUrl ?? '')![1]!
      expect(item.evidence).toEqual({
        bytes: cropFor(id),
        contentType: 'image/jpeg',
        key: `/hariharips/status/${id}`,
      })
    }
    // The 2 catalog-page tweets are OCR material — no item evidence involved.
    expect(result.pages).toHaveLength(6)
    expect(context.warnings.some((warning) => warning.includes('card crops'))).toBe(false)
  })

  it('settles the profile page before returning, so only object URLs leave the page (issue #31)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const ids = parseStatusIds(loadFixture('profile.html'))
    const settled: Array<{ pageUrl: string; itemCount: number; withBytes: number }> = []
    const context = contextWith({
      captureCards: () =>
        ids.map((id) => ({
          key: `/hariharips/status/${id}`,
          bytes: new Uint8Array([0xff, 0xd8, 1]),
          contentType: 'image/jpeg',
        })),
      uploadEvidence: (pageUrl, items) =>
        Effect.sync(() => {
          // Called once, for THIS page, after the shortfall measure has read
          // the bytes — the whole profile page is the unit of retention.
          settled.push({
            pageUrl,
            itemCount: items.length,
            withBytes: items.filter((item) => item.evidence).length,
          })
          return items.map((item, index) => ({
            ...item,
            evidence: null,
            evidenceUrl: `/api/brochures/hari-hari/20261103/item-${index}.jpg`,
          }))
        }),
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    // Three price tweets, all captured, handed over as ONE page.
    expect(settled).toEqual([{ pageUrl: PROFILE_URL, itemCount: 3, withBytes: 3 }])
    // And what left the page carries no bytes, only the object URL.
    expect(result.items).toHaveLength(3)
    for (const item of result.items) {
      expect(item.evidence).toBeNull()
      expect(item.evidenceUrl).toMatch(/^\/api\/brochures\/hari-hari\//)
    }
  })

  it('measures the capture shortfall before the settle releases the bytes (issue #31)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    const ids = parseStatusIds(loadFixture('profile.html'))
    // Every price tweet IS captured, but the settle brings back no object URL
    // (the run's breaker is open, or this is a dry run). That is the upload
    // warning's story, never a capture gap: measuring the shortfall after the
    // settle would read 0/3 and blame the browser for an object-store problem
    // (thermos A1).
    const context = contextWith({
      captureCards: () =>
        ids.map((id) => ({
          key: `/hariharips/status/${id}`,
          bytes: new Uint8Array([0xff, 0xd8, 1]),
          contentType: 'image/jpeg',
        })),
      uploadEvidence: (_pageUrl, items) =>
        Effect.succeed(items.map((item) => ({ ...item, evidence: null, evidenceUrl: null }))),
    })
    await Effect.runPromise(plugin.listHybrid(context))
    expect(context.warnings.some((warning) => warning.includes('Hari-Hari: captured '))).toBe(false)
  })

  it('warns once when a price tweet has no card crop and keeps the item (issue #29)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    // Which tweets are price tweets is the plugin's own answer: a bare run
    // (no capture capability) names them, then exactly ONE of their cards is
    // cropped below — the other two are the shortfall.
    const bare = await Effect.runPromise(plugin.listHybrid(contextWith({})))
    const priceId = /\/status\/(\d+)/.exec(bare.items[0]!.pageUrl!)![1]!
    const context = contextWith({
      captureCards: () => [
        { key: `/hariharips/status/${priceId}`, bytes: new Uint8Array([1, 2, 3]) },
      ],
    })
    const result = await Effect.runPromise(plugin.listHybrid(context))
    expect(result.items).toHaveLength(3)
    expect(result.items.filter((item) => item.evidence)).toHaveLength(1)
    // The shared shortfall definition (thermos A2/B2, PR #30): the same
    // sentence and the same "items with evidence" measure as Alfamart.
    expect(
      context.warnings.some((warning) => warning.includes('captured 1/3 item-card crops'))
    ).toBe(true)
    expect(context.warnings.some((warning) => warning.includes('2 item(s) without a crop'))).toBe(
      true
    )
  })
})

describe('profileTitleText', () => {
  it('extracts the whitespace-collapsed, bounded title; null when absent', () => {
    expect(profileTitleText('<title>  Request   Rejected </title>')).toBe('Request Rejected')
    expect(profileTitleText('<html><body>no title here</body></html>')).toBeNull()
    expect(profileTitleText(`<title>${'y'.repeat(200)}</title>`)).toHaveLength(120)
  })

  it('decodes entities log-safely: named entities decode once, numeric drop (review A2)', () => {
    expect(profileTitleText('<title>Promo &amp; Diskon</title>')).toBe('Promo & Diskon')
    // A double-escaped entity decodes ONCE, back to the literal text the
    // page showed — never re-armed into a tag.
    expect(profileTitleText('<title>see &amp;lt;here&amp;gt;</title>')).toBe('see &lt;here&gt;')
    // Numeric entities drop (bidi/control chars must not spoof the line).
    expect(profileTitleText('<title>a &#x1f600; b &#8238; c</title>')).toBe('a b c')
  })
})

describe('blockedDayExcerpt', () => {
  it('strips tags and script/style content, decodes the safe named entities', () => {
    expect(blockedDayExcerpt('<p>Hello <b>world</b></p>')).toBe('Hello world')
    expect(
      blockedDayExcerpt('<script>var bobcmn = "challenge";</script><body>Wall text</body>')
    ).toBe('Wall text')
    expect(blockedDayExcerpt('a &amp; b &lt;c&gt; &#x1f600; end')).toBe('a & b <c> end')
  })

  it('decodes a double-escaped entity exactly once — it never re-arms a tag (review A2)', () => {
    // The page's literal text "&lt;b&gt;" must not become a live-looking tag
    // inside the quoted excerpt.
    expect(blockedDayExcerpt('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;')
  })

  it('bounds the excerpt at 400 chars with a trailing ellipsis when cut', () => {
    const excerpt = blockedDayExcerpt('x'.repeat(1000))
    expect(excerpt).toHaveLength(401)
    expect(excerpt.endsWith('…')).toBe(true)
    expect(blockedDayExcerpt('x'.repeat(400))).toHaveLength(400)
  })
})

describe('blocked-day evidence (issue #133)', () => {
  // A credential-carrying fake: the assertions below prove neither the URL
  // nor its credentials ever reach the warning line — the env-var NAME is
  // the only proxy identity the evidence block may carry.
  const FAKE_PROXY = 'http://scraper:hunter2@proxy.example:8080'
  // Issue #130: the Apify key rides the same discipline — a fake value that
  // must never reach a warning line either.
  const FAKE_APIFY_KEY = 'fake-apify-key-harihari'
  const envBackup = {
    proxyUrl: process.env.HARIHARI_PROXY_URL,
    apifyKey: process.env.HARIHARI_APIFY_KEY,
  }

  function restoreEnv(): void {
    if (envBackup.proxyUrl === undefined) delete process.env.HARIHARI_PROXY_URL
    else process.env.HARIHARI_PROXY_URL = envBackup.proxyUrl
    if (envBackup.apifyKey === undefined) delete process.env.HARIHARI_APIFY_KEY
    else process.env.HARIHARI_APIFY_KEY = envBackup.apifyKey
  }

  /** A context whose profile read serves `html` (+ nav when given); anything further dies loudly. */
  function blockedContext(html: string, nav?: NavigationResponse) {
    return fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      captureCards: () =>
        Effect.succeed({
          html,
          cards: [] as CardCapture[],
          captureAttempted: true,
          ...(nav ? { nav } : {}),
        }),
      fetchRendered: () => Effect.die(new Error('blocked day: no fallback fetch expected')),
      fetchHtml: () => Effect.die(new Error('blocked day: no embed fetch expected')),
    })
  }

  it(
    'rides the evidence block on the blocked-day warning ' +
      '(status, markers, proxy flag, branch), leaking no proxy URL',
    async () => {
      process.env.HARIHARI_PROXY_URL = FAKE_PROXY
      delete process.env.HARIHARI_APIFY_KEY
      try {
        const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
        const context = blockedContext(loadFixture('login-wall.html'), {
          status: 200,
          contentType: 'text/html; charset=utf-8',
          redirects:
            'https://x.com/hariharips → https://x.com/i/flow/login?redirect_after_login=%2Fhariharips',
        })
        // Blocked-day semantics unchanged (issue #375): no window, no embeds,
        // a warn — never a failure.
        const result = await Effect.runPromise(plugin.listHybrid(context))
        expect(result).toEqual({ items: [], pages: [], window: null, failedEmbedIds: [] })
        const warning = context.warnings[0]!
        expect(warning).toContain('blocked day')
        expect(warning).toContain('status=200')
        expect(warning).toContain('ct=text/html; charset=utf-8')
        expect(warning).toContain('proxy=per-store (HARIHARI_PROXY_URL)')
        expect(warning).toContain('branch=login-wall')
        expect(warning).toContain('title=null')
        expect(warning).toContain('login: 2')
        expect(warning).toContain('articles: 0')
        expect(warning).toContain('redirect=https://x.com/hariharips → https://x.com/i/flow/login')
        expect(warning).toContain('body="Log in Sign in to X')
        // The proxy URL and its credentials never reach ANY warning — the
        // env-var name is the only proxy identity in the log.
        const logged = context.warnings.join('\n')
        expect(logged).not.toContain('proxy.example')
        expect(logged).not.toContain('hunter2')
        expect(logged).not.toContain('scraper:')
      } finally {
        restoreEnv()
      }
    }
  )

  it('degrades to an unknown status and the unset proxy without nav metadata', async () => {
    delete process.env.HARIHARI_PROXY_URL
    delete process.env.HARIHARI_APIFY_KEY
    try {
      const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
      const context = blockedContext(loadFixture('login-wall.html'))
      await Effect.runPromise(plugin.listHybrid(context))
      const warning = context.warnings[0]!
      expect(warning).toContain('status=?')
      expect(warning).toContain('ct=?')
      expect(warning).not.toContain('redirect=')
      expect(warning).toContain('proxy=none (HARIHARI_APIFY_KEY or HARIHARI_PROXY_URL unset)')
      // Body markers alone still classify the wall.
      expect(warning).toContain('branch=login-wall')
    } finally {
      restoreEnv()
    }
  })

  it('names the Apify key as the effective proxy by env var only (issue #130)', async () => {
    // The Apify key wins the precedence; the label carries its NAME and the
    // composed credential (key, session) never reaches any warning line.
    process.env.HARIHARI_APIFY_KEY = FAKE_APIFY_KEY
    delete process.env.HARIHARI_PROXY_URL
    try {
      const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
      const context = blockedContext(loadFixture('login-wall.html'), {
        status: 403,
        contentType: 'text/html; charset=utf-8',
        redirects: null,
      })
      await Effect.runPromise(plugin.listHybrid(context))
      const warning = context.warnings[0]!
      expect(warning).toContain('status=403')
      expect(warning).toContain('proxy=per-store (HARIHARI_APIFY_KEY)')
      const logged = context.warnings.join('\n')
      expect(logged).not.toContain(FAKE_APIFY_KEY)
      expect(logged).not.toContain('proxy.apify.com')
      expect(logged).not.toContain('groups-RESIDENTIAL')
    } finally {
      restoreEnv()
    }
  })

  it('names the anti-bot fingerprint when the empty page carries its markers', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    // TSP interstitial: the fingerprint lives in script content — named by
    // the challenge marker, never flooded into the body excerpt.
    const tsp = blockedContext(challengeHtml(), {
      status: 200,
      contentType: 'text/html',
      redirects: null,
    })
    await Effect.runPromise(plugin.listHybrid(tsp))
    expect(tsp.warnings[0]).toContain('branch=challenge: Trend Micro TSP')
    expect(tsp.warnings[0]).toContain('title=null')
    expect(tsp.warnings[0]).not.toContain('bobcmn')

    // F5 block page: titled, template text in the excerpt.
    const f5 = blockedContext(f5BlockHtml())
    await Effect.runPromise(plugin.listHybrid(f5))
    expect(f5.warnings[0]).toContain('branch=challenge: F5 policy block')
    expect(f5.warnings[0]).toContain('title="Request Rejected"')
  })

  it('names structure drift, not a wall, when articles rendered but no ids parsed (review A1)', async () => {
    const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
    // Login copy is X chrome on EVERY guest page, so a page that rendered
    // article cards none of which carried a parseable status link is a
    // redesign suspicion — never "login-wall" (which sends the operator to
    // the proxy config).
    const context = blockedContext(
      '<html><body><header><a href="/i/flow/login">Log in</a></header>' +
        '<main><article>tweet one</article><article>tweet two</article></main></body></html>'
    )
    await Effect.runPromise(plugin.listHybrid(context))
    const warning = context.warnings[0]!
    expect(warning).toContain('branch=articles-no-status-ids')
    expect(warning).toContain('login: 1')
    expect(warning).toContain('articles: 2')
    expect(warning).not.toContain('branch=login-wall')
  })

  it('does not count article tags inside script payloads (review A1)', () => {
    // The same no-script-noise rule as the login count: script-embedded DOM
    // copies are markup noise, not rendered articles.
    const evidence = blockedDayEvidence(
      storeBySlug(loadConfig(), 'hari-hari')!,
      '<script>const x = "<article><article></article>";</script><article>real</article>'
    )
    expect(evidence.markers).toContain('articles: 1')
    expect(evidence.branch).toBe('articles-no-status-ids')
  })
})

// Thermos A1 on #199: the evidence block's own per-field bounds (excerpt
// 400, title 120, redirect tail 240) sum past the contract's per-warning cap
// (warnings maxLength(500)) on realistic pages — the reviewer measured 590
// (wall copy), 769, and 868 (escaped body copy) — and ONE over-cap warning
// 400s the WHOLE run report at ingest (publish/runs.ts swallows it), losing
// that night's monitor row for every store. The zero-ids line therefore
// rides boundedWarningLine: the evidence fields compose status → ct →
// redirect → proxy → branch → title → markers → body, so the end-cut always
// sacrifices title/markers/body detail while status= and the proxy=
// attribution survive. These shapes pin the three over-cap classes.
describe('blocked-day evidence line respects the warning cap (thermos A1 on #199)', () => {
  // Credential-carrying fakes (the sibling describe's discipline): the
  // assertions prove the value never reaches the clamped line either.
  const FAKE_PROXY = 'http://scraper:hunter2@proxy.example:8080'
  const envBackup = {
    proxyUrl: process.env.HARIHARI_PROXY_URL,
    apifyKey: process.env.HARIHARI_APIFY_KEY,
  }

  function restoreEnv(): void {
    if (envBackup.proxyUrl === undefined) delete process.env.HARIHARI_PROXY_URL
    else process.env.HARIHARI_PROXY_URL = envBackup.proxyUrl
    if (envBackup.apifyKey === undefined) delete process.env.HARIHARI_APIFY_KEY
    else process.env.HARIHARI_APIFY_KEY = envBackup.apifyKey
  }

  const HEAD =
    'X profile rendered 0 status ids — treated as a blocked day (login wall or ' +
    `interstitial): ${PROFILE_URL} `
  const nav: NavigationResponse = {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    redirects: 'https://x.com/hariharips → https://x.com/i/flow/login',
  }

  /** A zero-ids wall page: login chrome, no articles, and `body` as the readable copy. */
  function wallHtml(body: string, title?: string): string {
    return (
      '<html>' +
      (title !== undefined ? `<head><title>${title}</title></head>` : '') +
      '<body><header><a href="/i/flow/login">Log in</a></header>' +
      `<p>${body}</p></body></html>`
    )
  }

  /** The zero-ids fetch context: the profile read succeeds, nothing else may run. */
  function wallContext(html: string) {
    return fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      captureCards: () =>
        Effect.succeed({
          html,
          cards: [] as CardCapture[],
          captureAttempted: true,
          nav,
        }),
      fetchRendered: () => Effect.die(new Error('blocked day: no fallback fetch expected')),
      fetchHtml: () => Effect.die(new Error('blocked day: no embed fetch expected')),
    })
  }

  /** The raw (unclamped) line the plugin WOULD have emitted pre-A1, and the clamped one it emits. */
  async function overCapCase(html: string): Promise<{ raw: string; warning: string }> {
    process.env.HARIHARI_PROXY_URL = FAKE_PROXY
    delete process.env.HARIHARI_APIFY_KEY
    try {
      const store = storeBySlug(loadConfig(), 'hari-hari')!
      const raw = HEAD + formatBlockedDayEvidence(blockedDayEvidence(store, html, nav))
      const plugin = createHariHariPlugin(store)
      const context = wallContext(html)
      await Effect.runPromise(plugin.listHybrid(context))
      return { raw, warning: context.warnings[0]! }
    } finally {
      restoreEnv()
    }
  }

  it('wall copy (~590 units) clamps to the cap with status and proxy surviving', async () => {
    const { raw, warning } = await overCapCase(
      wallHtml('Complete the sign in step to keep browsing. '.repeat(5))
    )
    // The pre-fix reality the reviewer measured: the composed line breached
    // the contract's per-warning cap on a realistic wall.
    expect(raw.length).toBeGreaterThan(500)
    // The clamp: whole line within the cap, head intact, the pre-title
    // evidence fields (status, ct, redirect, proxy, branch) all surviving.
    expect(warning.length).toBeLessThanOrEqual(500)
    expect(warning.startsWith(HEAD)).toBe(true)
    expect(warning).toContain('status=200')
    expect(warning).toContain('ct=text/html; charset=utf-8')
    expect(warning).toContain('redirect=https://x.com/hariharips → https://x.com/i/flow/login')
    expect(warning).toContain('proxy=per-store (HARIHARI_PROXY_URL)')
    expect(warning).toContain('branch=login-wall')
    // The env-name-only discipline holds under the clamp too.
    expect(warning).not.toContain('proxy.example')
    expect(warning).not.toContain('hunter2')
  })

  it('a cap-length title (measured ~850) clamps with title and attribution surviving', async () => {
    // Exactly 120 chars: the title bound is a hard slice (boundText), so a
    // cap-length title survives the evidence composition whole.
    const longTitle = (
      'X — Hari-Hari promo hub login gate interstitial notice ' + 'w'.repeat(100)
    ).slice(0, 120)
    const { raw, warning } = await overCapCase(
      wallHtml('Sign in to see the promo timeline. '.repeat(9), longTitle)
    )
    expect(raw.length).toBeGreaterThan(500)
    expect(warning.length).toBeLessThanOrEqual(500)
    expect(warning.startsWith(HEAD)).toBe(true)
    expect(warning).toContain('status=200')
    expect(warning).toContain('proxy=per-store (HARIHARI_PROXY_URL)')
    // The title (120 chars, JSON-stringified) still lands entirely before
    // the 500th unit — the cut eats the body, never the attribution.
    expect(warning).toContain(`title="${longTitle}"`)
    expect(warning).toContain('markers=[login:')
  })

  it('escaped body copy (measured ~868 class) clamps mid-excerpt with attribution surviving', async () => {
    // Quote-heavy wall copy: JSON.stringify escapes every `"` (2 units per
    // char), so the 400-char excerpt expands past its plain bound — the
    // reviewer's largest shape. The cut lands INSIDE the body field.
    const { raw, warning } = await overCapCase(wallHtml('promo "HARGA HEMAT" day '.repeat(17)))
    expect(raw.length).toBeGreaterThan(500)
    expect(warning.length).toBeLessThanOrEqual(500)
    expect(warning.startsWith(HEAD)).toBe(true)
    expect(warning).toContain('status=200')
    expect(warning).toContain('proxy=per-store (HARIHARI_PROXY_URL)')
    expect(warning).toContain('branch=login-wall')
    // The excerpt is honestly truncated mid-field: the line ends inside the
    // JSON-stringified body — an honestly truncated field, never a closed
    // block pretending the whole excerpt arrived.
    // The link chrome ("Log in") leads the excerpt; the escaped quotes prove
    // the JSON-stringified body is what got cut.
    expect(warning).toContain('body="Log in promo ')
    expect(warning).toContain('\\"HARGA HEMAT\\"')
    expect(warning.endsWith(')')).toBe(false)
  })
})

// Issue #130 evidence gap (2026-11-19 night): the transport-failure warnings
// (the pipeline's blocked-day catch AND the per-tweet embed skips) carried no
// egress attribution — only the rendered-page evidence block did — so a
// failed night under the new HARIHARI_APIFY_KEY could not answer whether
// Apify was actually engaged. Every X-fetch failure warning now appends the
// SAME env-name-only label the evidence block carries, clamped #192-style so
// the attribution survives a pathologically long error.
describe('X-fetch failure warnings carry the egress label (issue #130)', () => {
  // Credential-carrying fakes: the assertions prove neither value ever
  // reaches a warning line — the env-var NAME is the only proxy identity
  // (the #133 discipline, extended to the failure paths).
  const FAKE_PROXY = 'http://scraper:hunter2@proxy.example:8080'
  const FAKE_APIFY_KEY = 'fake-apify-key-harihari'
  const envBackup = {
    proxyUrl: process.env.HARIHARI_PROXY_URL,
    apifyKey: process.env.HARIHARI_APIFY_KEY,
  }

  function restoreEnv(): void {
    if (envBackup.proxyUrl === undefined) delete process.env.HARIHARI_PROXY_URL
    else process.env.HARIHARI_PROXY_URL = envBackup.proxyUrl
    if (envBackup.apifyKey === undefined) delete process.env.HARIHARI_APIFY_KEY
    else process.env.HARIHARI_APIFY_KEY = envBackup.apifyKey
  }

  function setEnv(apifyKey: string | undefined, legacyUrl: string | undefined): void {
    if (apifyKey === undefined) delete process.env.HARIHARI_APIFY_KEY
    else process.env.HARIHARI_APIFY_KEY = apifyKey
    if (legacyUrl === undefined) delete process.env.HARIHARI_PROXY_URL
    else process.env.HARIHARI_PROXY_URL = legacyUrl
  }

  /** A context whose profile read succeeds; every embed fetch fails with `error`. */
  function embedFailureContext(error: FetchError) {
    return fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      captureCards: () =>
        Effect.succeed({
          html: loadFixture('profile.html'),
          cards: [] as CardCapture[],
          captureAttempted: true,
        }),
      fetchHtml: () => Effect.fail(error),
    })
  }

  // The transport shapes the failure paths actually see: last night's 30s
  // navigation TIMEOUT (the Apify-cutover night) and a hard HTTP verdict.
  const FAILED_ID = '2116385554065702969'
  const transportTimeout = new FetchTransport({
    url: tweetResultUrl(FAILED_ID),
    cause: new Error('TimeoutError: Navigation timed out after 30000 ms'),
    message:
      'Navigation failed for https://cdn.syndication.twimg.com/tweet-result' +
      `?id=${FAILED_ID}: TimeoutError: Navigation timed out after 30000 ms`,
  })
  const httpForbidden = new FetchHttpStatus({
    url: tweetResultUrl(FAILED_ID),
    status: 403,
    statusText: 'Forbidden',
    message: `HTTP 403 Forbidden for ${tweetResultUrl(FAILED_ID)}`,
  })

  it.each([
    {
      name: 'Apify key wins the precedence over the legacy URL (transport timeout)',
      apifyKey: FAKE_APIFY_KEY,
      legacyUrl: FAKE_PROXY,
      error: transportTimeout,
      label: 'per-store (HARIHARI_APIFY_KEY)',
      // Thermos C1 on #199: a distinctive MIDDLE fragment per row — the
      // head-contains + endsWith(label) pair alone would pass a line that
      // dropped the error body between the two anchors.
      fragment: 'TimeoutError: Navigation timed out after 30000 ms',
    },
    {
      name: 'Apify key wins with only the key configured (HTTP status)',
      apifyKey: FAKE_APIFY_KEY,
      legacyUrl: undefined,
      error: httpForbidden,
      label: 'per-store (HARIHARI_APIFY_KEY)',
      fragment: `HTTP 403 Forbidden for ${tweetResultUrl(FAILED_ID)}`,
    },
    {
      name: 'legacy URL when the Apify key is unset',
      apifyKey: undefined,
      legacyUrl: FAKE_PROXY,
      error: transportTimeout,
      label: 'per-store (HARIHARI_PROXY_URL)',
      fragment: 'Navigation failed for https://cdn.syndication.twimg.com/tweet-result',
    },
    {
      name: 'unset candidates when no proxy is configured',
      apifyKey: undefined,
      legacyUrl: undefined,
      error: httpForbidden,
      label: 'none (HARIHARI_APIFY_KEY or HARIHARI_PROXY_URL unset)',
      fragment: 'HTTP 403 Forbidden for',
    },
  ] as const)('embed fetch failure — $name — ends with the env-name label', async (row) => {
    setEnv(row.apifyKey, row.legacyUrl)
    try {
      const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
      const context = embedFailureContext(row.error)
      // Per-tweet tolerance unchanged (issue #375): skipped embeds, window
      // kept, never a store failure.
      const result = await Effect.runPromise(plugin.listHybrid(context))
      expect(result.window).toHaveLength(5)
      expect(result.failedEmbedIds).toHaveLength(5)
      expect(result.items).toEqual([])
      // EVERY failure line ends with the SAME label shape the evidence block
      // carries — greppable `proxy=`, env NAME only.
      expect(context.warnings.length).toBeGreaterThan(0)
      for (const warning of context.warnings) {
        expect(warning).toContain('Hari-Hari embed fetch failed for status')
        expect(warning).toContain(row.fragment)
        expect(warning.endsWith(` [proxy=${row.label}]`)).toBe(true)
      }
      // Env-name-only discipline: neither credential value nor any composed
      // proxy URL material reaches any line.
      const logged = context.warnings.join('\n')
      expect(logged).not.toContain(FAKE_APIFY_KEY)
      expect(logged).not.toContain('proxy.example')
      expect(logged).not.toContain('hunter2')
      expect(logged).not.toContain('proxy.apify.com')
      expect(logged).not.toContain('groups-RESIDENTIAL')
      expect(logged).not.toContain('scraper:')
    } finally {
      restoreEnv()
    }
  })

  it('keeps the label intact when the transport error is pathologically long', async () => {
    setEnv(FAKE_APIFY_KEY, undefined)
    try {
      const huge = new FetchTransport({
        url: tweetResultUrl(FAILED_ID),
        cause: new Error(`TimeoutError: ${'x'.repeat(2000)}`),
        message:
          'Navigation failed for https://cdn.syndication.twimg.com: ' +
          `TimeoutError: ${'x'.repeat(2000)}`,
      })
      const plugin = createHariHariPlugin(storeBySlug(loadConfig(), 'hari-hari')!)
      const context = embedFailureContext(huge)
      await Effect.runPromise(plugin.listHybrid(context))
      const warning = context.warnings[0]!
      // The #192 clamp pattern: within the contract's per-warning cap, and
      // the attribution tail SURVIVES (a whole-line clamp would cut it off
      // exactly on the nights it matters).
      expect(warning.length).toBeLessThanOrEqual(500)
      expect(warning.endsWith(' [proxy=per-store (HARIHARI_APIFY_KEY)]')).toBe(true)
    } finally {
      restoreEnv()
    }
  })
})
