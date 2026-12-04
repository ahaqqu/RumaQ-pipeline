// The fetch ladder's typed errors. These live in their own module (not
// strategy.ts) so browser.ts and strategy.ts can share them without a
// runtime import cycle: strategy.ts pulls createBrowserFetcher from
// browser.ts (the Tier-2 dispatch), while browser.ts needs the error
// classes to type its failures — both now import them from here.

import { Data } from 'effect'

export class BrowserTierRequired extends Data.TaggedError('BrowserTierRequired')<{
  url: string
  message: string
}> {}

export class FetchTransport extends Data.TaggedError('FetchTransport')<{
  url: string
  cause: unknown
  message: string
  /**
   * Which step of the browser tier produced the failure, when the tier can
   * say so (issue #179 follow-up): `'navigation'` marks a `goto` failure —
   * the step the Tier-3 transport-timeout escalation keys on. Absent for
   * every other construction (anchor waits, body reads, the plain tier), so
   * the escalation's trigger stays exactly the navigation class and no other
   * failure can masquerade into it.
   */
  phase?: 'navigation'
}> {}

export class FetchHttpStatus extends Data.TaggedError('FetchHttpStatus')<{
  url: string
  status: number
  statusText: string
  message: string
}> {}

export class NonImageContent extends Data.TaggedError('NonImageContent')<{
  url: string
  contentType: string
  message: string
}> {}

/**
 * A document fetch (fetchDocument, issue #322) returned bytes that are not
 * a PDF — e.g. a 200 HTML challenge page served for the PDF URL (Cloudflare
 * fronts indomaret.co.id). Typed so the store reddens with a precise
 * "not a PDF" diagnosis instead of a misleading pdftoppm syntax error once
 * the bytes reach the renderer. Fatal by construction, like NonImageContent:
 * wrong content never succeeds on retry.
 */
export class NotPdfContent extends Data.TaggedError('NotPdfContent')<{
  url: string
  contentType: string | null
  message: string
}> {}

/**
 * A bot-challenge interstitial served over HTTP 200 (issue #417: Yogya's
 * www.yogyagroup.com hub behind Trend Micro TSP — `window["bobcmn"]` /
 * `/TSPD/` markers, 2 script tags, no title). An ACCESS problem, never a
 * structure change: the plain tier raises it from its challenge sniff and
 * store plugins raise it from their hub sentinels, so the #375 "structure
 * changed" sentinel keeps its meaning instead of wearing a challenge
 * disguise. The dispatcher surfaces it exactly like BrowserTierRequired:
 * a needs-proxy skip while the store's proxy env var is unset, red once
 * set-and-still-challenged. Fatal by construction — a challenge verdict
 * never burns the retry ladder.
 */
export class AntiBotChallenge extends Data.TaggedError('AntiBotChallenge')<{
  url: string
  message: string
}> {}

/**
 * Structural churn on a scraped surface: the anchors/config the parser
 * contract keys on are gone (zero brochure links on a hub, zero product
 * cards on a campaign page). Goes red — never a silent zero — while riding
 * the existing per-store isolation (the run's other stores keep publishing;
 * the failed store reddens the run). Deliberately NOT BrowserTierRequired,
 * so it never masquerades as a needs-proxy skip. Introduced with Indomaret's
 * sentinels (issue #322 design-arch §1.2); the first catalog+browser store
 * (Alfamart, §1.3) reuses the same tag.
 */
export class ScrapeStructureError extends Data.TaggedError('ScrapeStructureError')<{
  url: string
  message: string
}> {}

/**
 * The PDF → page-image render step failed (issue #322 design-arch §1.2):
 * poppler's pdftoppm missing from PATH (a typed red naming the binary,
 * never a silent zero), a non-zero exit on a corrupt document, or a render
 * that produced no pages.
 */
export class PdfRenderError extends Data.TaggedError('PdfRenderError')<{
  message: string
  cause?: unknown
}> {}

/**
 * A store's source list outgrew its configured maxPages budget (issue #176,
 * owner decision): overflow FAILS the store instead of warn-and-truncating
 * the tail — a partial snapshot that looks healthy is worse than a failed
 * night, because the next run re-ingests a red night while a silently
 * dropped tail just disappears. Maps to report code 'other'
 * (scrapeFailureCode's default) on purpose: the site is healthy and the
 * structure intact — the operator action is raising maxPages, not diffing
 * a site change. Deferral-style budgets (yogya's rotation, hari-hari's
 * novelty window) never raise this: their overflow rides a later run, it
 * does not drop the tail.
 */
export class MaxPagesExceeded extends Data.TaggedError('MaxPagesExceeded')<{
  url: string
  message: string
}> {}

/**
 * A document (brochure PDF) download whose body outgrew the fetch ladder's
 * hard byte cap (issue #218). A larger-than-cap body is deterministic — it
 * never shrinks on retry — so this is fatal by construction, like
 * NotPdfContent: the ladder fails fast instead of re-reading megabytes four
 * times to reach the same verdict. The cap is a memory guard (the bytes
 * buffer in memory before the renderer ever sees them), not a bandwidth
 * budget; the sized budget that decides slow-vs-hung is the document body
 * budget (fetch/strategy.ts DEFAULT_DOCUMENT_*).
 */
export class DocumentTooLarge extends Data.TaggedError('DocumentTooLarge')<{
  url: string
  bytes: number
  maxBytes: number
  message: string
}> {}

export type FetchError =
  | BrowserTierRequired
  | AntiBotChallenge
  | FetchTransport
  | FetchHttpStatus
  | NonImageContent
  | NotPdfContent
  | ScrapeStructureError
  | PdfRenderError
  | MaxPagesExceeded
  | DocumentTooLarge
