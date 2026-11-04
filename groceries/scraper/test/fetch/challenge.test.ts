// The canonical challenge-verdict table (issue #15 B1): one row per
// fingerprint, consumed by the plain tier's 200-sniff, the browser ladder
// and the store hub sentinels. These tests pin the table's walk order and
// each row's per-tier marker class (plain = markers-only; browser = the
// row's extra shape gate).

import { describe, expect, it } from 'vite-plus/test'

import {
  browserChallengeKind,
  challengeSelfResolves,
  hasF5BlockPageMarkers,
  sniffChallengeVerdict,
  sniffHubChallengeVerdict,
  type ChallengeKind,
} from '../../src/fetch/challenge.js'

/** Marker-only TSP body (no title) — the interstitial's fingerprint half. */
const TSP_BODY = '<html><body><script>window["bobcmn"]="1";</script>/TSPD/</body></html>'

/** The F5 block template's fingerprint half: both markers, a title. */
const F5_BODY =
  '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. ' +
  'Your support ID is: 123456</body></html>'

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
    expect(sniffChallengeVerdict(both, 'https://www.yogyagroup.com/')?.kind).toBe('Trend Micro TSP')
  })

  it('returns null for a clean body', () => {
    expect(
      sniffChallengeVerdict('<html><body>promo listing</body></html>', 'https://x.test/')
    ).toBeNull()
  })

  it('builds the hub-sentinel message for the store backstop', () => {
    const verdict = sniffHubChallengeVerdict(F5_BODY, 'Yogya hub', '#katalog_promosi')
    expect(verdict?.kind).toBe('F5 policy block')
    expect(verdict?.message).toContain('Yogya hub served')
    expect(verdict?.message).toContain('instead of #katalog_promosi')
    expect(verdict?.message).toContain('not a site structure change')
  })

  it('the browser walk keeps the per-marker-class asymmetry', () => {
    // TSP: markers alone are NOT enough in the browser tier — the titled
    // shape (a healthy page carrying the detection beacon) is served.
    const titledTsp =
      '<html><head><title>Katalog</title></head><body>window["bobcmn"] /TSPD/</body></html>'
    expect(browserChallengeKind(titledTsp)).toBeNull()
    expect(browserChallengeKind(TSP_BODY)).toBe('Trend Micro TSP')
    // F5: the conjunction needs no shape gate in either tier.
    expect(browserChallengeKind(F5_BODY)).toBe('F5 policy block')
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

describe('hasF5BlockPageMarkers size bound (issue #15 A2)', () => {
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
})
