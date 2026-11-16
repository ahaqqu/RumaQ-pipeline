// The canonical challenge-verdict table (issue #15 B1): one row per
// fingerprint, consumed by the plain tier's 200-sniff, the browser ladder
// and the store sentinels. These tests pin the table's walk order, the ONE
// shape gate both fetch tiers read (issue #12 A1), and the markers-only
// evidence the zero-yield store sentinels use (issue #12 A2).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import {
  browserChallengeKind,
  challengeSelfResolves,
  challengeServedArticle,
  hasF5BlockPageMarkers,
  sentinelChallengeKind,
  sniffChallengeVerdict,
  sniffSentinelChallengeVerdict,
  type ChallengeKind,
} from '../../src/fetch/challenge.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Marker-only TSP body (no title) — the interstitial's fingerprint half. */
const TSP_BODY = '<html><body><script>window["bobcmn"]="1";</script>/TSPD/</body></html>'

/** The F5 block template's fingerprint half: both markers, a title. */
const F5_BODY =
  '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. ' +
  'Your support ID is: 123456</body></html>'

/** The reproduced Incapsula interstitial (issue #25; markers + small size). */
function incapsulaHtml(): string {
  return readFileSync(
    path.join(__dirname, '../fixtures/challenge/incapsula-interstitial.html'),
    'utf8'
  )
}

describe('challenge verdict table (issue #15 B1)', () => {
  it('returns the TSP verdict for a body carrying the TSP markers', () => {
    const verdict = sniffChallengeVerdict(TSP_BODY, 'https://www.yogyagroup.com/')
    expect(verdict?.kind).toBe('Trend Micro TSP')
    expect(verdict?.message).toContain('bot-challenge interstitial')
    expect(verdict?.message).toContain('Trend Micro TSP markers')
    expect(verdict?.message).toContain('the egress is challenged')
    expect(verdict?.message).toContain('not a site structure change')
    expect(verdict?.message).toContain('issue #417')
  })

  it('returns the F5 verdict for the block-template marker conjunction', () => {
    const verdict = sniffChallengeVerdict(F5_BODY, 'https://www.yogyagroup.com/')
    expect(verdict?.kind).toBe('F5 policy block')
    expect(verdict?.message).toContain('Request Rejected')
    expect(verdict?.message).toContain('policy-block page')
    expect(verdict?.message).toContain('the egress is blocked by policy')
    expect(verdict?.message).toContain('not a site structure change')
    expect(verdict?.message).toContain('issue #13')
  })

  it('walks the table in declaration order — TSP before F5', () => {
    const both = TSP_BODY + F5_BODY
    // Markers-only evidence (the store sentinels): declaration order decides,
    // so the TSP row wins.
    expect(sniffSentinelChallengeVerdict(both, 'Yogya hub', 'x')?.kind).toBe('Trend Micro TSP')
    // The FETCH walk applies each row's shape gate first: the concatenation
    // carries a `<title>` (F5's), so the TSP interstitial shape does not hold
    // and the walk falls through to the F5 row. A real response is one
    // verdict or the other, never both.
    expect(sniffChallengeVerdict(both, 'https://www.yogyagroup.com/')?.kind).toBe('F5 policy block')
  })

  it('returns null for a clean body', () => {
    expect(
      sniffChallengeVerdict('<html><body>promo listing</body></html>', 'https://x.test/')
    ).toBeNull()
  })

  it('builds the sentinel message for the store backstop', () => {
    const verdict = sniffSentinelChallengeVerdict(F5_BODY, 'Yogya hub', '#katalog_promosi')
    expect(verdict?.kind).toBe('F5 policy block')
    expect(verdict?.message).toContain('Yogya hub served')
    expect(verdict?.message).toContain('instead of #katalog_promosi')
    expect(verdict?.message).toContain('not a site structure change')
  })

  it('the TSP shape gate holds in BOTH fetch tiers — one evidence class (issue #12 A1)', () => {
    // A healthy titled page carrying the TSP detection beacon is served by
    // the browser tier AND the plain tier: markers alone are not enough.
    // The plain tier used to sniff markers only, so this body parked a plain
    // store in a needs-proxy skip no proxy config resolves.
    const titledTsp =
      '<html><head><title>Katalog</title></head><body>window["bobcmn"] /TSPD/</body></html>'
    expect(browserChallengeKind(titledTsp)).toBeNull()
    expect(sniffChallengeVerdict(titledTsp, 'https://x.test/')).toBeNull()
    expect(browserChallengeKind(TSP_BODY)).toBe('Trend Micro TSP')
    expect(sniffChallengeVerdict(TSP_BODY, 'https://x.test/')?.kind).toBe('Trend Micro TSP')
    // F5: the conjunction needs no shape gate in either tier.
    expect(browserChallengeKind(F5_BODY)).toBe('F5 policy block')
    expect(sniffChallengeVerdict(F5_BODY, 'https://x.test/')?.kind).toBe('F5 policy block')
  })

  it('the store sentinels sniff MARKERS ONLY — a titled variant is still a challenge', () => {
    // The deliberate asymmetry (issue #12 A1/A2): a sentinel only runs after
    // its surface yielded nothing, so the markers decide the WORDING of an
    // already-red outcome — and a titled challenge variant, which the fetch
    // tiers must serve, is diagnosed as a challenge instead of wearing the
    // "structure changed" disguise.
    const titledTsp =
      '<html><head><title>Katalog</title></head><body>window["bobcmn"] /TSPD/</body></html>'
    expect(sniffSentinelChallengeVerdict(titledTsp, 'Yogya hub', '#katalog_promosi')?.kind).toBe(
      'Trend Micro TSP'
    )
    expect(sniffSentinelChallengeVerdict(TSP_BODY, 'Yogya hub', '#katalog_promosi')?.kind).toBe(
      'Trend Micro TSP'
    )
    expect(sniffSentinelChallengeVerdict('<html><body>promo</body></html>', 'Yogya hub', 'x')).toBe(
      null
    )
  })
})

describe('challengeSelfResolves (issue #15 C1: settle is opt-in)', () => {
  it('the TSP interstitial opts in — its JS sets cookies and reloads', () => {
    expect(challengeSelfResolves('Trend Micro TSP')).toBe(true)
  })

  it('the F5 policy block opts out — a fixed verdict page, no script', () => {
    expect(challengeSelfResolves('F5 policy block')).toBe(false)
  })

  it('a kind outside the table defaults to NO settle burn', () => {
    // The C1 inversion: the old browser-side blacklist
    // (`kind !== 'F5 policy block'`) granted every future kind the settle
    // window by default. Opt-in flips the default — a fingerprint must
    // DECLARE selfResolves in the table before the browser burns the
    // window on it.
    const futureKind = 'Some future verdict gate' as unknown as ChallengeKind
    expect(challengeSelfResolves(futureKind)).toBe(false)
  })
})

describe('challengeServedArticle (issue #15 S2: the article lives in the row)', () => {
  it("reads each KIND's spoken form from its own row", () => {
    // Per-kind knowledge in the table, not a pronunciation heuristic in
    // browser.ts: a future row declares its article.
    expect(challengeServedArticle('Trend Micro TSP')).toBe('a')
    expect(challengeServedArticle('F5 policy block')).toBe('an')
  })

  it('a kind outside the table falls back to "a" — Incapsula declares its own', () => {
    expect(challengeServedArticle('Some future verdict' as unknown as ChallengeKind)).toBe('a')
  })
})

describe('hasF5BlockPageMarkers size bound (issue #15 A2, unit per S1)', () => {
  /** The block template's verbatim text, as a quoting page would carry it. */
  const template =
    '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. ' +
    'Your support ID is: 123456</body></html>'

  /** A page of an exact char length that quotes the complete template. */
  function quotingPage(totalChars: number): string {
    return (template + 'x'.repeat(totalChars)).slice(0, totalChars)
  }

  it('flags the real ~246-byte verdict page', () => {
    expect(hasF5BlockPageMarkers(template)).toBe(true)
  })

  it('still flags a quoting page at the 4096 bound', () => {
    const atBound = quotingPage(4096)
    expect(atBound.length).toBe(4096)
    expect(hasF5BlockPageMarkers(atBound)).toBe(true)
  })

  it('a quoting page above the bound is page copy, not the verdict', () => {
    // A help/FAQ page quoting the complete F5 template verbatim grows
    // with its page; the verdict template does not. Without the bound
    // such a body typed as AntiBotChallenge in every tier — a sticky
    // needs-proxy skip no proxy config resolves.
    expect(hasF5BlockPageMarkers(quotingPage(4097))).toBe(false)
    expect(hasF5BlockPageMarkers(quotingPage(50_000))).toBe(false)
  })

  it('still requires the full conjunction regardless of size', () => {
    expect(hasF5BlockPageMarkers(template.replace('Your support ID is: 123456', ''))).toBe(false)
  })

  it('counts UTF-16 code units, not bytes (issue #15 S1)', () => {
    // The bound reads `html.length` — code units. This 4096-char body is
    // 8192 UTF-8 bytes, so a BYTE gate would reject it; the name now says
    // CHAR so a reader reasons in the unit the code actually counts.
    const nonAscii = (template + 'é'.repeat(8192)).slice(0, 4096)
    expect(nonAscii.length).toBe(4096)
    expect(new TextEncoder().encode(nonAscii).byteLength).toBeGreaterThan(4096)
    expect(hasF5BlockPageMarkers(nonAscii)).toBe(true)
  })
})

// Issue #25: the Incapsula row. The plain tier now READS Lotte HTML (the
// order.lottemart.co.id page + flight bodies), so the browser-local
// fingerprint had to move into the shared table — the #417 lesson: without a
// fetch-tier row, a challenged 200 body parses as garbage and wears the
// ScrapeStructureError disguise. The 10 KB size gate is what keeps the
// healthy 19.8 KB promo page (which carries the protection script on EVERY
// load) green in both tiers.
describe('Incapsula row (issue #25 — the plain tier reads Lotte HTML now)', () => {
  it('returns the Incapsula verdict for the reproduced interstitial', () => {
    const html = incapsulaHtml()
    expect(html.length).toBeLessThan(10_000)
    const verdict = sniffChallengeVerdict(
      html,
      'https://order.lottemart.co.id/promo-detail/harga-spesial'
    )
    expect(verdict?.kind).toBe('Incapsula')
    expect(verdict?.message).toContain('Incapsula')
    expect(verdict?.message).toContain('the egress is challenged')
    expect(verdict?.message).toContain('not a site structure change')
    expect(verdict?.message).toContain('issue #25')
  })

  it('the healthy 19.8 KB grosir promo page carries the protection script and stays green', () => {
    // CAPTURED from the live host 2026-11-16: the real page embeds
    // /_Incapsula_Resource on every load. Marker-only detection would park
    // the store in a needs-proxy skip no proxy config resolves (the same
    // false-positive lesson as the TSP shape gate, issue #12 A1) — the size
    // gate is the verdict boundary.
    const healthyPage = readFileSync(
      path.join(__dirname, '../fixtures/lotte-grosir/promo-page.html'),
      'utf8'
    )
    expect(healthyPage).toContain('_Incapsula_Resource')
    expect(healthyPage.length).toBeGreaterThan(10_000)
    expect(
      sniffChallengeVerdict(healthyPage, 'https://order.lottemart.co.id/promo-detail/harga-spesial')
    ).toBeNull()
    expect(browserChallengeKind(healthyPage)).toBeNull()
  })

  it('a body over the 10 KB gate stays green even when cookie markers ride along', () => {
    // Size is the gate, marker presence alone is never enough: a large page
    // that merely references the incap cookie names is page copy.
    const big = `<html><body>${'x'.repeat(10_001)}visid_incap_ incap_ses_ ___utmvc _Incapsula_Resource</body></html>`
    expect(big.length).toBeGreaterThan(10_000)
    expect(sniffChallengeVerdict(big, 'https://x.test/')).toBeNull()
  })

  it('each incap marker family alone passes the small-body gate', () => {
    for (const marker of ['_Incapsula_Resource', 'visid_incap_1', 'incap_ses_1', '___utmvc']) {
      const body = `<html><body>${marker}</body></html>`
      expect(sniffChallengeVerdict(body, 'https://x.test/')?.kind).toBe('Incapsula')
    }
  })

  it('the sentinel walk names Incapsula on markers only (titled variant included)', () => {
    const titled =
      '<html><head><title>Access Denied</title></head><body><script src="/_Incapsula_Resource?SWJIYLWA=x"></script></body></html>'
    expect(
      sniffSentinelChallengeVerdict(titled, 'lotte-grosir flight', 'the page-1 flight')?.kind
    ).toBe('Incapsula')
    expect(sentinelChallengeKind(titled)).toBe('Incapsula')
  })

  it('Incapsula opts into the settle window and declares its own article', () => {
    expect(challengeSelfResolves('Incapsula')).toBe(true)
    expect(challengeServedArticle('Incapsula')).toBe('an')
  })

  it('the browser tier keeps serving the healthy page through the shared row too', () => {
    // One gate, both tiers: the browser-local check and the shared row key on
    // identical evidence, so a healthy page is green on both (issue #12 A1).
    expect(browserChallengeKind(incapsulaHtml())).toBe('Incapsula')
  })
})
