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
 * so a body over F5_MAX_TEMPLATE_CHARS is page copy, not the verdict, and
 * falls through to the structure sentinels; 4096 still gives ≥16x the real
 * template as operator-customization headroom. The gate lives inside the
 * shared predicate, so the two fetch tiers keep keying on the SAME evidence
 * (no title gate: unlike the TSP detection-mode beacon, these strings are
 * never part of a healthy response).
 */
const F5_BLOCK_MARKERS = ['Request Rejected', 'Your support ID is'] as const

/**
 * Generous ceiling for the F5 verdict template (issue #15 A2; ≥16x the real
 * ~246-byte page).
 *
 * Counted in CHARS, not bytes: the gate reads `html.length`, i.e. UTF-16 code
 * units (issue #15 S1 — the name used to say BYTES and invite an operator to
 * reason in the wrong unit). The distinction is academic at 4096 for the
 * ASCII template, so the name is what changed, not the bound.
 */
const F5_MAX_TEMPLATE_CHARS = 4096

/** True when the HTML carries F5's "Request Rejected" policy-block template text. */
export function hasF5BlockPageMarkers(html: string): boolean {
  return (
    html.length <= F5_MAX_TEMPLATE_CHARS &&
    F5_BLOCK_MARKERS.every((marker) => html.includes(marker))
  )
}

/**
 * Imperva Incapsula fingerprints (issue #25 — the ordering host
 * order.lottemart.co.id; same markers as scripts/check-lotte.ts's
 * `incapsulaScore` and the browser tier's local check): the interstitial's
 * `/_Incapsula_Resource` script and the incap session cookies it sets. Either
 * family alone is verdict-grade evidence, matching both existing consumers'
 * evidence exactly.
 *
 * Size gate (ported verbatim from browser.ts's CHALLENGE_MAX_HTML_BYTES —
 * issue #12 A1's one-gate-both-tiers rule): real Lotte pages carry the
 * protection script too — the healthy ~19.8 KB promo page embeds
 * `/_Incapsula_Resource` on EVERY load (captured 2026-11-16) — so
 * marker-only detection would flag every healthy page and park the store in
 * a needs-proxy skip no proxy config resolves. The interstitial is tiny; a
 * rendered listing page is hundreds of KB.
 */
const INCAPSULA_BODY_MARKER = '_Incapsula_Resource'
const INCAPSULA_COOKIE_MARKERS = /visid_incap_|incap_ses_|___utmvc/

/**
 * Generous ceiling for the Incapsula interstitial (browser.ts's port, counted
 * in CHARS like the F5 bound above): the healthy grosir page is ~19.8 KB and
 * over this gate, while the challenge is far under it.
 */
const INCAPSULA_MAX_INTERSTITIAL_CHARS = 10_000

/** True when the HTML carries an Incapsula challenge marker under the size gate. */
export function hasIncapsulaChallengeMarkers(html: string): boolean {
  if (html.length >= INCAPSULA_MAX_INTERSTITIAL_CHARS) return false
  return html.includes(INCAPSULA_BODY_MARKER) || INCAPSULA_COOKIE_MARKERS.test(html)
}

/**
 * The canonical challenge-verdict table (issue #15 B1): ONE row per
 * bot-challenge fingerprint, consumed by every sniff site — the plain-tier
 * 200-sniff (strategy.ts), the browser ladder (browser.ts), and the store
 * sentinels (yogya.ts). The evidence class is encoded per row, so the NEXT
 * fingerprint is one row here instead of four coordinated file edits:
 *   - `matches` is the marker evidence;
 *   - `shapeGate` is the SHAPE the FETCH tiers demand on top of the markers —
 *     TSP needs the no-title interstitial shape, F5 needs none (null). Issue
 *     #12 A1: ONE gate read by BOTH tiers, so Tier 1 and Tier 2 key on the
 *     same evidence and a healthy titled page that embeds the TSP beacon is
 *     served by both instead of parked as a needs-proxy skip;
 *   - `selfResolves` opts the fingerprint into the browser settle window
 *     (issue #15 C1): the capability is DECLARED per row, so a future
 *     verdict-style gate defaults to NO settle burn until it opts in.
 *
 * Issue #25 adds the third row (Incapsula) — the table's designed extension
 * path. Until #25 the fingerprint was browser-local because the plain tier
 * never saw Lotte HTML; the order.lottemart.co.id catalog store reads that
 * host's page + flight bodies on Tier 1, so the row moved here (the #417
 * lesson: a challenged 200 body without a fetch-tier verdict parses as
 * garbage and wears the ScrapeStructureError disguise).
 */
export type ChallengeKind = 'Trend Micro TSP' | 'F5 policy block' | 'Incapsula'

interface ChallengeFingerprint {
  /** Canonical kind name — flows into the logs and the verdict messages. */
  readonly kind: ChallengeKind
  /** Marker predicate: the evidence every sniff starts from. */
  readonly matches: (html: string) => boolean
  /** Shape the fetch tiers demand beyond the markers; null = none. */
  readonly shapeGate: ((html: string) => boolean) | null
  /** Whether the challenge clears itself in the browser (issue #15 C1). */
  readonly selfResolves: boolean
  /**
   * The spoken-form article for the kind (issue #15 S2): "an F5" (eff-five
   * is vowel-initial), "a Trend Micro TSP". Per-KIND knowledge, so it lives
   * in the row — a future fingerprint declares its own article instead of
   * teaching a browser.ts heuristic a new pronunciation.
   */
  readonly servedArticle: 'a' | 'an'
  /** Plain-tier copy: what the 200 body is, article included. */
  readonly served: string
  /** Plain-tier copy: why the body is an access problem. */
  readonly reason: string
  /**
   * Store-sentinel copy: what the surface served, article included. Used by
   * BOTH sentinels — the hub's zero-campaign backstop and each campaign
   * page's zero-image backstop (issue #12 A2).
   */
  readonly sentinelServed: string
  /** The issue that introduced the fingerprint. */
  readonly issue: string
}

const CHALLENGE_FINGERPRINTS: readonly ChallengeFingerprint[] = [
  {
    kind: 'Trend Micro TSP',
    matches: hasTspChallengeMarkers,
    // The TSP INTERSTITIAL shape, not just a marker: markers AND no
    // `<title>`. BOTH fetch tiers key on this shape (issue #12 A1 — Tier 1
    // used to sniff markers alone, so a healthy titled page carrying the
    // beacon was parked in a needs-proxy skip no proxy config resolves:
    // sticky, because the sniff still fires through the proxy). A healthy
    // page that ever carries the TSP beacon script (its detection mode) is
    // not a challenge — the same false-positive lesson as the Incapsula
    // size gate, where marker-only detection flagged every healthy Lotte
    // page. Evidence (probe 2026-11-04): the interstitial is script-only
    // with no title.
    shapeGate: (html) => !/<title[\s>]/i.test(html),
    // The challenge's own JS sets its cookies and reloads after
    // domcontentloaded — the settle window is its self-resolution shot.
    selfResolves: true,
    // "Trend Micro TSP" is consonant-initial however it is read out.
    servedArticle: 'a',
    served: 'a bot-challenge interstitial (Trend Micro TSP markers)',
    reason: 'the egress is challenged',
    sentinelServed: 'a bot-challenge interstitial (Trend Micro TSP markers)',
    issue: '#417',
  },
  {
    kind: 'F5 policy block',
    matches: hasF5BlockPageMarkers,
    // No shape gate in either tier: unlike the TSP detection-mode beacon,
    // these strings are never part of a healthy response, and a titled
    // page defeats the TSP gate but IS the F5 verdict.
    shapeGate: null,
    // A fixed verdict page: no script, nothing to self-resolve — waiting
    // out the settle window would poll an unchanging body for the full
    // window before the same escalation (issue #13: no settle burn).
    selfResolves: false,
    // "F5" is spoken eff-five — vowel-initial, so "an F5".
    servedArticle: 'an',
    served: 'an F5 "Request Rejected" policy-block page',
    reason: 'the egress is blocked by policy',
    sentinelServed: 'an F5 "Request Rejected" policy block',
    issue: '#13',
  },
  {
    kind: 'Incapsula',
    matches: hasIncapsulaChallengeMarkers,
    // The SIZE gate, ported from the browser tier's local check (the row's
    // whole point — issue #25): healthy Lotte pages carry the protection
    // script, so only the small interstitial shape is a verdict.
    shapeGate: (html) => html.length < INCAPSULA_MAX_INTERSTITIAL_CHARS,
    // The challenge's own JS sets the incap cookies and reloads — the same
    // self-resolution shape the TSP interstitial has (browser.ts has always
    // granted it the settle window on this evidence).
    selfResolves: true,
    servedArticle: 'an',
    served: 'an Imperva Incapsula challenge interstitial',
    reason: 'the egress is challenged',
    sentinelServed: 'an Imperva Incapsula challenge',
    issue: '#25',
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

/**
 * The first table row whose markers AND shape gate the body passes, or null.
 * This is the FETCH verdict evidence: both tiers walk it, so Tier 1 and Tier
 * 2 can never disagree about what a challenge looks like (issue #12 A1).
 */
function matchFingerprint(html: string): ChallengeFingerprint | null {
  return (
    CHALLENGE_FINGERPRINTS.find(
      (row) => row.matches(html) && (row.shapeGate === null || row.shapeGate(html))
    ) ?? null
  )
}

/**
 * The first table row whose MARKERS alone the body carries, or null — the
 * sentinel verdict evidence (see sniffSentinelChallengeVerdict).
 */
function matchMarkerFingerprint(html: string): ChallengeFingerprint | null {
  return CHALLENGE_FINGERPRINTS.find((row) => row.matches(html)) ?? null
}

/**
 * The FETCH tiers' 200-sniff (strategy.ts fetchHtml, browser.ts's ladder):
 * the first fingerprint whose markers AND shape gate the body passes, with
 * its AntiBotChallenge message — null when the body passes none. Issue #12
 * A1: ONE evidence class for both tiers, because a false positive here is a
 * sticky needs-proxy skip (configuring the proxy does not resolve it — the
 * sniff still fires through the proxy), so the TSP beacon's no-title shape
 * gate must hold on Tier 1 exactly as it does on Tier 2.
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
 * The store SENTINELS' sniff (yogya.ts's hub and campaign backstops): the
 * same table under the store's framing, MARKERS ONLY — no shape gate.
 *
 * The asymmetry with the fetch verdict is deliberate (issue #12 A1/A2). A
 * sentinel only runs once its surface already yielded nothing (zero hub
 * campaigns, zero catalogue pages), so the body is suspicious whatever it
 * carries: the markers then decide whether the failure is an ACCESS problem
 * or a structure change, and both outcomes are non-green. Naming a challenge
 * there can never park a HEALTHY page (the false positive the fetch-tier
 * shape gate exists for), so a titled challenge variant — which the fetch
 * tiers deliberately serve — is still diagnosed as a challenge instead of
 * wearing the "structure changed" disguise.
 */
export function sniffSentinelChallengeVerdict(
  html: string,
  servedBy: string,
  insteadOf: string
): ChallengeVerdict | null {
  const row = matchMarkerFingerprint(html)
  if (row === null) return null
  return {
    kind: row.kind,
    message:
      `${servedBy} served ${row.sentinelServed} instead of ${insteadOf} — ` +
      `${ACCESS_PROBLEM_COPY} (issue ${row.issue})`,
  }
}

/**
 * The browser tier's walk of the table — now the FETCH walk itself (issue
 * #12 A1 folded the two into one gate). browser.ts layers its browser-local
 * Incapsula fingerprint in front.
 */
export function browserChallengeKind(html: string): ChallengeKind | null {
  return matchFingerprint(html)?.kind ?? null
}

/**
 * The sentinel walk's bare KIND (issue #133): markers only, no shape gate —
 * the same evidence sniffSentinelChallengeVerdict keys on, for evidence
 * blocks that want the kind name (a titled challenge variant a fetch-tier
 * shape gate deliberately serves is still named a challenge here) without
 * the full message copy.
 */
export function sentinelChallengeKind(html: string): ChallengeKind | null {
  return matchMarkerFingerprint(html)?.kind ?? null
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

/**
 * The table's spoken-form article for a shared kind (issue #15 S2) — the
 * browser settle wording interpolates it ("still served an F5 policy block
 * challenge"). The fallback keeps the signature total: `ChallengeKind` is the
 * table's own union, so a kind outside it cannot reach here.
 */
export function challengeServedArticle(kind: ChallengeKind): 'a' | 'an' {
  return CHALLENGE_FINGERPRINTS.find((row) => row.kind === kind)?.servedArticle ?? 'a'
}
