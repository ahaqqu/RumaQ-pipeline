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
 * The TSP INTERSTITIAL shape, not just a marker: markers AND no `<title>`.
 * The browser tier keys on this shape so a healthy page that ever carries
 * the TSP beacon script (its detection mode) is not mistaken for a
 * challenge — the same false-positive lesson as the Incapsula size gate,
 * where marker-only detection flagged every healthy Lotte page. Evidence
 * (probe 2026-11-04): the interstitial is script-only with no title.
 */
export function looksLikeTspInterstitial(html: string): boolean {
  return hasTspChallengeMarkers(html) && !/<title[\s>]/i.test(html)
}
