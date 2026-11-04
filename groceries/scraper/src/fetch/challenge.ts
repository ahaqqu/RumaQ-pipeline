// Bot-challenge sniffing shared by the fetch tiers and the store plugins
// (issue #417): a 200 challenge interstitial reads as "valid" HTML that a
// parser then empties, so the verdict must be typed (AntiBotChallenge /
// BrowserTierRequired) instead of wearing a ScrapeStructureError disguise.
// This module carries no imports so strategy.ts, browser.ts and the stores
// can all share it without a runtime cycle.

/**
 * Trend Micro TSP fingerprints (issue #417, the Yogya regression):
 * `bobcmn` is the challenge script's own global (`window["bobcmn"]`), and
 * `/TSPD/` its endpoint path. Neither appears on a healthy page — the
 * clean hub probe 2026-11-04 (clean IP) returned a 236 KB titled page with
 * `#katalog_promosi` and ZERO markers, while the interstitial is ~46 KB,
 * 2 script tags, no title. Either marker alone is verdict-grade evidence.
 */
const TSP_MARKERS = ['bobcmn', '/TSPD/'] as const

/** True when the HTML carries a Trend Micro TSP challenge marker. */
export function hasTspChallengeMarkers(html: string): boolean {
  return TSP_MARKERS.some((marker) => html.includes(marker))
}

/**
 * F5 ASM-style policy-block fingerprints (issue #13, the 2026-11-05 Yogya
 * drift): overnight the edge escalated from the TSP challenge to serving
 * its FIXED block page over HTTP 200 — a ~246-byte titled page whose body
 * is verbatim template text (`<title>Request Rejected</title>` +
 * "The requested URL was rejected. … Your support ID is: <digits>"). Unlike
 * the TSP beacon global (which protection scripts inject into healthy
 * pages), F5 never emits these strings outside the block template — but
 * either string alone is conceivable inside benign page copy, so the
 * CONJUNCTION is the verdict-grade marker set. The template guarantees
 * co-occurrence on every real block, and requiring both keeps a lone
 * "Request Rejected" mention from parking a store in a needs-proxy skip no
 * proxy config resolves (PR #11 review A1's plain-tier false-positive
 * lesson). Size bound (issue #15 A2): the conjunction's residual
 * false-positive class is a BENIGN page quoting the complete template
 * verbatim (a help/FAQ page copying the F5 verdict text). The real verdict
 * page is ~246 bytes and fixed, while quoting copy grows with its page —
 * so a body over F5_MAX_TEMPLATE_BYTES chars is page copy, not the
 * verdict, and falls through to the structure sentinels; 4096 still gives
 * ≥16x the real template as operator-customization headroom. The gate
 * lives inside the shared predicate, so the plain tier's markers-only
 * sniff and the browser tier keep keying on the SAME evidence (no title
 * gate: unlike the TSP detection-mode beacon, these strings are never
 * part of a healthy response).
 */
const F5_BLOCK_MARKERS = ['Request Rejected', 'Your support ID is'] as const

/** Generous ceiling for the F5 verdict template (issue #15 A2; ≥16x the real ~246-byte page). */
const F5_MAX_TEMPLATE_BYTES = 4096

/** True when the HTML carries F5's "Request Rejected" policy-block template text. */
export function hasF5BlockPageMarkers(html: string): boolean {
  return (
    html.length <= F5_MAX_TEMPLATE_BYTES &&
    F5_BLOCK_MARKERS.every((marker) => html.includes(marker))
  )
}

/**
 * The canonical challenge-verdict table (issue #15 B1): ONE row per
 * bot-challenge fingerprint, consumed by every sniff site — the plain
 * tier's 200-sniff (strategy.ts), the browser ladder (browser.ts), and
 * the store hub sentinels (yogya.ts). The per-marker-class asymmetry from
 * PR #14 is encoded per row, so the NEXT fingerprint is one row here
 * instead of four coordinated file edits:
 *   - `matches` is the plain tier's verdict evidence (markers only);
 *   - `browserShapeGate` is the EXTRA shape the browser tier demands on
 *     top of the markers — TSP needs the no-title interstitial shape, F5
 *     needs none (null);
 *   - `selfResolves` opts the fingerprint into the browser settle window
 *     (issue #15 C1): the capability is DECLARED per row, so a future
 *     verdict-style gate defaults to NO settle burn until it opts in.
 */
export type ChallengeKind = 'Trend Micro TSP' | 'F5 policy block'

interface ChallengeFingerprint {
  /** Canonical kind name — flows into the logs and the verdict messages. */
  readonly kind: ChallengeKind
  /** Marker predicate: the plain tier's verdict evidence. */
  readonly matches: (html: string) => boolean
  /** Extra browser-tier shape demanded beyond the markers; null = none. */
  readonly browserShapeGate: ((html: string) => boolean) | null
  /** Whether the challenge clears itself in the browser (issue #15 C1). */
  readonly selfResolves: boolean
  /** Plain-tier copy: what the 200 body is, article included. */
  readonly served: string
  /** Plain-tier copy: why the body is an access problem. */
  readonly reason: string
  /** Hub-sentinel copy: what the hub served, article included. */
  readonly hubServed: string
  /** The issue that introduced the fingerprint. */
  readonly issue: string
}

const CHALLENGE_FINGERPRINTS: readonly ChallengeFingerprint[] = [
  {
    kind: 'Trend Micro TSP',
    matches: hasTspChallengeMarkers,
    // The TSP INTERSTITIAL shape, not just a marker: markers AND no
    // `<title>`. The browser tier keys on this shape so a healthy page
    // that ever carries the TSP beacon script (its detection mode) is not
    // mistaken for a challenge — the same false-positive lesson as the
    // Incapsula size gate, where marker-only detection flagged every
    // healthy Lotte page. Evidence (probe 2026-11-04): the interstitial
    // is script-only with no title.
    browserShapeGate: (html) => !/<title[\s>]/i.test(html),
    // The challenge's own JS sets its cookies and reloads after
    // domcontentloaded — the settle window is its self-resolution shot.
    selfResolves: true,
    served: 'a bot-challenge interstitial (Trend Micro TSP markers)',
    reason: 'the egress is challenged',
    hubServed: 'a bot-challenge interstitial (Trend Micro TSP markers)',
    issue: '#417',
  },
  {
    kind: 'F5 policy block',
    matches: hasF5BlockPageMarkers,
    // No shape gate in either tier: unlike the TSP detection-mode beacon,
    // these strings are never part of a healthy response, and a titled
    // page defeats the TSP gate but IS the F5 verdict.
    browserShapeGate: null,
    // A fixed verdict page: no script, nothing to self-resolve — waiting
    // out the settle window would poll an unchanging body for the full
    // window before the same escalation (issue #13: no settle burn).
    selfResolves: false,
    served: 'an F5 "Request Rejected" policy-block page',
    reason: 'the egress is blocked by policy',
    hubServed: 'an F5 "Request Rejected" policy block',
    issue: '#13',
  },
]

/**
 * The one verdict copy every challenge shares (issue #15 B1): a challenge
 * is an ACCESS problem and must never wear the "site structure changed"
 * sentinel disguise.
 */
const ACCESS_PROBLEM_COPY = 'an access problem, not a site structure change'

/** A sniffed verdict: which gate fired and its ready-made error message. */
export interface ChallengeVerdict {
  readonly kind: ChallengeKind
  readonly message: string
}

/** The first table row whose markers the body carries, or null. */
function matchFingerprint(html: string): ChallengeFingerprint | null {
  return CHALLENGE_FINGERPRINTS.find((row) => row.matches(html)) ?? null
}

/**
 * The plain tier's marker-only sniff (strategy.ts fetchHtml): the first
 * fingerprint whose markers the body carries, with its AntiBotChallenge
 * message — null when the body carries none.
 */
export function sniffChallengeVerdict(html: string, url: string): ChallengeVerdict | null {
  const row = matchFingerprint(html)
  if (row === null) return null
  return {
    kind: row.kind,
    message:
      `HTTP 200 for ${url} is ${row.served} — ${row.reason}; this is ` +
      `${ACCESS_PROBLEM_COPY} (issue ${row.issue})`,
  }
}

/**
 * The store hub sentinels' sniff (yogya.ts): the same table under the
 * hub's framing, for a challenge that slipped past the fetcher's gates —
 * null when the hub body carries none.
 */
export function sniffHubChallengeVerdict(
  html: string,
  hub: string,
  section: string
): ChallengeVerdict | null {
  const row = matchFingerprint(html)
  if (row === null) return null
  return {
    kind: row.kind,
    message:
      `${hub} served ${row.hubServed} instead of ${section} — ` +
      `${ACCESS_PROBLEM_COPY} (issue ${row.issue})`,
  }
}

/**
 * The browser tier's walk of the table: each row's markers PLUS its
 * browserShapeGate (TSP's no-title interstitial shape; F5 needs none).
 * browser.ts layers its browser-local Incapsula fingerprint in front.
 */
export function browserChallengeKind(html: string): ChallengeKind | null {
  const row = CHALLENGE_FINGERPRINTS.find(
    (candidate) =>
      candidate.matches(html) &&
      (candidate.browserShapeGate === null || candidate.browserShapeGate(html))
  )
  return row?.kind ?? null
}

/**
 * Whether the named shared fingerprint opted into the browser settle
 * window (issue #15 C1): the table DECLARES the capability per row, and a
 * kind outside the table defaults to NO — a future fingerprint must
 * explicitly opt in before the browser burns the window on it.
 */
export function challengeSelfResolves(kind: ChallengeKind): boolean {
  return CHALLENGE_FINGERPRINTS.some((row) => row.kind === kind && row.selfResolves)
}
