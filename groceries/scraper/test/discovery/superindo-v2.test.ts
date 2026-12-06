import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { MAX_EVIDENCE_PAGE_BYTES } from '@rumaq/contract-v2'
import { AntiBotChallenge, FetchHttpStatus, FetchTransport } from '../../src/fetch/errors.js'
import type { PlainFetcher } from '../../src/fetch/plain.js'
import { verifyImagePayload } from '../../src/discovery/image-probe.js'
import { runDiscover } from '../../src/discovery/run-discover.js'
import {
  ALL_DISCOVERY_SENTINEL_CODES,
  DiscoverySentinelError,
} from '../../src/discovery/sentinels.js'
import {
  assertUniqueHubContentHashes,
  fetchAndCaptureSuperindoHubs,
  isAllowedSuperindoHttpsUrl,
  parseKatalogHub,
  parsePromoKoranHub,
  SUPERINDO_KATALOG_URL,
  SUPERINDO_KORAN_URL,
  validateParsedHubs,
} from '../../src/discovery/superindo-v2.js'
import { challengeHtml } from '../helpers.js'
import {
  loadSuperindoHtmlFixture,
  makeSyntheticJpeg,
  makeSyntheticPng,
  makeSyntheticWebp,
} from './fixtures.js'

function fakeFetcher(options: {
  katalogHtml?: string | (() => Effect.Effect<string, never>)
  koranHtml?: string | (() => Effect.Effect<string, never>)
  fetchHtml?: (
    url: string
  ) => Effect.Effect<string, AntiBotChallenge | FetchHttpStatus | FetchTransport>
  fetchBytes?: (
    url: string
  ) => Effect.Effect<{ bytes: Uint8Array; contentType: string | null }, FetchTransport>
}): PlainFetcher {
  let seq = 0
  return {
    fetchHtml(url) {
      if (options.fetchHtml) return options.fetchHtml(url)
      if (url === SUPERINDO_KATALOG_URL) {
        return typeof options.katalogHtml === 'function'
          ? options.katalogHtml()
          : Effect.succeed(
              options.katalogHtml ?? loadSuperindoHtmlFixture('katalog-super-hemat.html')
            )
      }
      if (url === SUPERINDO_KORAN_URL) {
        return typeof options.koranHtml === 'function'
          ? options.koranHtml()
          : Effect.succeed(options.koranHtml ?? loadSuperindoHtmlFixture('promo-koran.html'))
      }
      return Effect.die(new Error(`Unexpected fetchHtml(${url})`))
    },
    fetchRendered(url) {
      return this.fetchHtml(url)
    },
    fetchBytes(url) {
      if (options.fetchBytes) return options.fetchBytes(url)
      seq += 1
      return Effect.succeed({ bytes: makeSyntheticJpeg(seq), contentType: 'image/jpeg' })
    },
    fetchDocument(url) {
      return Effect.die(new Error(`Unexpected fetchDocument(${url})`))
    },
    async close() {},
  }
}

async function catchSentinel(run: () => Promise<unknown>): Promise<DiscoverySentinelError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(DiscoverySentinelError)
    return error as DiscoverySentinelError
  }
  throw new Error('Expected DiscoverySentinelError to be thrown')
}

describe('superindo-v2 allowlist & real HTML fixture parsing', () => {
  it('enforces HTTPS-only superindo.co.id / *.superindo.co.id without userinfo', () => {
    expect(isAllowedSuperindoHttpsUrl('https://superindo.co.id/a.jpg')).toBe(true)
    expect(isAllowedSuperindoHttpsUrl('https://www.superindo.co.id/a.jpg')).toBe(true)
    expect(isAllowedSuperindoHttpsUrl('https://cdn.superindo.co.id/a.jpg')).toBe(true)

    expect(isAllowedSuperindoHttpsUrl('http://www.superindo.co.id/a.jpg')).toBe(false)
    expect(isAllowedSuperindoHttpsUrl('https://evil.com/a.jpg')).toBe(false)
    expect(isAllowedSuperindoHttpsUrl('https://superindo.co.id.evil.com/a.jpg')).toBe(false)
    expect(isAllowedSuperindoHttpsUrl('https://user:pass@www.superindo.co.id/a.jpg')).toBe(false)
    expect(isAllowedSuperindoHttpsUrl('/images/katalog/a.jpg')).toBe(false)
  })

  it('parses both saved Superindo HTML fixtures cleanly', () => {
    const katalog = parseKatalogHub(loadSuperindoHtmlFixture('katalog-super-hemat.html'))
    expect(katalog.hubSlug).toBe('katalog-super-hemat')
    expect(katalog.slides).toHaveLength(11)
    expect(katalog.editionNumber).toBe(20)
    expect(katalog.declaredSlideCount).toBeNull()

    const koran = parsePromoKoranHub(loadSuperindoHtmlFixture('promo-koran.html'))
    expect(koran.hubSlug).toBe('promo-koran')
    expect(koran.slides).toHaveLength(1)
    expect(koran.declaredSlideCount).toBe(1)
    expect(koran.slides[0]).toMatchObject({
      hubPageNo: 1,
      caption: 'SSRK 11-14 mei',
      slideId: '4024',
      captionSlug: 'ssrk-11-14-mei',
    })
  })
})

describe('all 11 fail-closed discovery sentinels', () => {
  it('accounts for all 11 sentinel codes in contract-v2', () => {
    expect(ALL_DISCOVERY_SENTINEL_CODES).toHaveLength(11)
  })

  it('1. source_not_runnable — rejects unregistered store before any network fetch', async () => {
    let fetched = false
    const err = await catchSentinel(() =>
      runDiscover({
        storeCode: 'hypermart',
        offline: true,
        fetcher: fakeFetcher({
          fetchHtml: () => {
            fetched = true
            return Effect.succeed('')
          },
        }),
      })
    )
    expect(err.code).toBe('source_not_runnable')
    expect(fetched).toBe(false)
  })

  it('2. missing_hub — fails on HTTP error, transport error, or AntiBotChallenge', async () => {
    const httpErr = await catchSentinel(() =>
      fetchAndCaptureSuperindoHubs({
        fetcher: fakeFetcher({
          fetchHtml: (url) =>
            url === SUPERINDO_KORAN_URL
              ? Effect.fail(
                  new FetchHttpStatus({
                    url,
                    status: 503,
                    statusText: 'Unavailable',
                    message: '503',
                  })
                )
              : Effect.succeed(loadSuperindoHtmlFixture('katalog-super-hemat.html')),
        }),
      })
    )
    expect(httpErr.code).toBe('missing_hub')

    const botErr = await catchSentinel(() =>
      fetchAndCaptureSuperindoHubs({
        fetcher: fakeFetcher({
          katalogHtml: challengeHtml(),
        }),
      })
    )
    expect(botErr.code).toBe('missing_hub')
  })

  it('3. selector_drift — fails when katalog or promo-koran selectors drift', async () => {
    const katalogDrift = await catchSentinel(async () =>
      parseKatalogHub('<html><body><div class="swiper-container"></div></body></html>')
    )
    expect(katalogDrift.code).toBe('selector_drift')

    const koranDrift = await catchSentinel(async () =>
      parsePromoKoranHub('<html><body><div class="koran-slider"></div></body></html>')
    )
    expect(koranDrift.code).toBe('selector_drift')
  })

  it('4. empty_hub — fails when either hub yields 0 slides', async () => {
    const katalogEmpty = await catchSentinel(async () =>
      parseKatalogHub(`
        <select id="category"><option data-value="jabodetabek-palembang">JKT</option></select>
        <div class="swiper-container"><div class="swiper-wrapper"></div></div>
      `)
    )
    expect(katalogEmpty.code).toBe('empty_hub')

    const koranEmpty = await catchSentinel(async () =>
      parsePromoKoranHub(`
        <input type="hidden" class="jumlah_promo_koran" value="0" />
        <div class="koran-slider"><div class="swiper-wrapper"></div></div>
      `)
    )
    expect(koranEmpty.code).toBe('empty_hub')
  })

  it('5. disallowed_image_host — fails closed instead of silently dropping off-domain or http URLs', async () => {
    const err = await catchSentinel(async () =>
      parseKatalogHub(`
        <select id="category"><option data-value="jabodetabek-palembang">JKT</option></select>
        <div class="swiper-container">
          <div class="swiper-slide">
            <a class="fancybox" data-fancybox="jabodetabek-palembang" href="https://evil.example/a.jpg"></a>
          </div>
        </div>
      `)
    )
    expect(err.code).toBe('disallowed_image_host')

    const httpUrlErr = await catchSentinel(async () =>
      parseKatalogHub(`
        <select id="category"><option data-value="jabodetabek-palembang">JKT</option></select>
        <div class="swiper-container">
          <div class="swiper-slide">
            <a class="fancybox" data-fancybox="jabodetabek-palembang" href="http://www.superindo.co.id/a.jpg"></a>
          </div>
        </div>
      `)
    )
    expect(httpUrlErr.code).toBe('disallowed_image_host')
  })

  it('6. duplicate_image_url — fails within a hub and across hubs instead of silent dedupe', async () => {
    const intraErr = await catchSentinel(async () =>
      parseKatalogHub(`
        <select id="category"><option data-value="jabodetabek-palembang">JKT</option></select>
        <div class="swiper-container">
          <div class="swiper-slide">
            <a class="fancybox" data-fancybox="jabodetabek-palembang" href="https://www.superindo.co.id/a.jpg"></a>
          </div>
          <div class="swiper-slide">
            <a class="fancybox" data-fancybox="jabodetabek-palembang" href="https://www.superindo.co.id/a.jpg"></a>
          </div>
        </div>
      `)
    )
    expect(intraErr.code).toBe('duplicate_image_url')

    const katalog = parseKatalogHub(`
      <select id="category"><option data-value="jabodetabek-palembang">JKT</option></select>
      <div class="swiper-container">
        <div class="swiper-slide">
          <a class="fancybox" data-fancybox="jabodetabek-palembang" href="https://www.superindo.co.id/shared.jpg"></a>
        </div>
      </div>
    `)
    const koran = parsePromoKoranHub(`
      <input type="hidden" class="jumlah_promo_koran" value="1" />
      <div class="koran-slider">
        <div class="swiper-slide" id="promo-koran1">
          <a class="fancybox" data-fancybox="promo-koran" href="https://www.superindo.co.id/shared.jpg" data-caption="SSRK 11-14 mei"></a>
        </div>
      </div>
    `)
    const crossErr = await catchSentinel(async () => validateParsedHubs(katalog, koran, 40))
    expect(crossErr.code).toBe('duplicate_image_url')
  })

  it('7. rotation_or_deferral — fails when jumlah_promo_koran disagrees with parsed slide count', async () => {
    const err = await catchSentinel(async () =>
      parsePromoKoranHub(`
        <input type="hidden" class="jumlah_promo_koran" value="3" />
        <div class="koran-slider">
          <div class="swiper-slide" id="promo-koran4024">
            <a class="fancybox" data-fancybox="promo-koran" href="https://www.superindo.co.id/a.jpg" data-caption="SSRK 11-14 mei"></a>
          </div>
        </div>
      `)
    )
    expect(err.code).toBe('rotation_or_deferral')
  })

  it('8. coverage_limit_exceeded — fails BEFORE downloading any image when total exceeds budget', async () => {
    let imageFetchCalls = 0
    const err = await catchSentinel(() =>
      fetchAndCaptureSuperindoHubs({
        maxPagesBudget: 5,
        fetcher: fakeFetcher({
          fetchBytes: () => {
            imageFetchCalls += 1
            return Effect.succeed({ bytes: makeSyntheticJpeg(1), contentType: 'image/jpeg' })
          },
        }),
      })
    )
    expect(err.code).toBe('coverage_limit_exceeded')
    expect(imageFetchCalls).toBe(0)
  })

  it('9. invalid_image_payload — fails on empty, oversized, bad magic, or MIME mismatch; accepts valid JPEG/PNG/WebP', async () => {
    expect(
      verifyImagePayload(makeSyntheticPng(1), {
        declaredContentType: 'image/png',
        hubSlug: 'katalog-super-hemat',
        imageUrl: 'https://www.superindo.co.id/1.png',
      }).mimeType
    ).toBe('image/png')

    expect(
      verifyImagePayload(makeSyntheticWebp(32, 48), {
        declaredContentType: 'image/webp',
        hubSlug: 'promo-koran',
        imageUrl: 'https://www.superindo.co.id/1.webp',
      })
    ).toMatchObject({ mimeType: 'image/webp', width: 32, height: 48 })

    const emptyErr = await catchSentinel(async () =>
      verifyImagePayload(new Uint8Array(0), {
        declaredContentType: 'image/jpeg',
        hubSlug: 'katalog-super-hemat',
        imageUrl: 'https://www.superindo.co.id/empty.jpg',
      })
    )
    expect(emptyErr.code).toBe('invalid_image_payload')

    const oversizeErr = await catchSentinel(async () =>
      verifyImagePayload(new Uint8Array(MAX_EVIDENCE_PAGE_BYTES + 1), {
        declaredContentType: 'image/jpeg',
        hubSlug: 'katalog-super-hemat',
        imageUrl: 'https://www.superindo.co.id/big.jpg',
      })
    )
    expect(oversizeErr.code).toBe('invalid_image_payload')

    const htmlDisguisedErr = await catchSentinel(async () =>
      verifyImagePayload(new TextEncoder().encode('<html>not an image</html>'), {
        declaredContentType: 'image/jpeg',
        hubSlug: 'katalog-super-hemat',
        imageUrl: 'https://www.superindo.co.id/fake.jpg',
      })
    )
    expect(htmlDisguisedErr.code).toBe('invalid_image_payload')

    const mimeMismatchErr = await catchSentinel(async () =>
      verifyImagePayload(makeSyntheticJpeg(2), {
        declaredContentType: 'image/png',
        hubSlug: 'katalog-super-hemat',
        imageUrl: 'https://www.superindo.co.id/mismatch.png',
      })
    )
    expect(mimeMismatchErr.code).toBe('invalid_image_payload')
  })

  it('10. duplicate_content_hash — fails when two distinct URLs in same hub have identical bytes', async () => {
    const sameBytes = makeSyntheticJpeg(7)
    const payload = verifyImagePayload(sameBytes, {
      declaredContentType: 'image/jpeg',
      hubSlug: 'katalog-super-hemat',
      imageUrl: 'https://www.superindo.co.id/1.jpg',
    })
    const err = await catchSentinel(async () =>
      assertUniqueHubContentHashes('katalog-super-hemat', [
        { hubPageNo: 1, imageUrl: 'https://www.superindo.co.id/1.jpg', payload },
        { hubPageNo: 2, imageUrl: 'https://www.superindo.co.id/2.jpg', payload },
      ])
    )
    expect(err.code).toBe('duplicate_content_hash')
  })

  it('11. validity_ambiguous — fails when promo-koran caption cannot resolve within ±30 d', async () => {
    const err = await catchSentinel(() =>
      runDiscover({
        offline: true,
        now: () => new Date('2026-12-06T03:00:00.000Z'),
        fetcher: fakeFetcher({}),
      })
    )
    expect(err.code).toBe('validity_ambiguous')
  })
})
