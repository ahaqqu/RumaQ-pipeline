// The hybrid flow's error split (issue #12 C1): a bot-challenge verdict must
// reach the store loop's needs-proxy/blocked mapping, not the hybrid plugin's
// blocked-day skip. `isHybridAccessVerdict` IS that decision, and the
// end-to-end path is latent today — hari-hari rides the browser tier, which
// escalates BrowserTierRequired rather than the plain tier's AntiBotChallenge
// — so this pins the contract directly: a future hybrid store that can raise
// the plain-tier sniff must not be swallowed into "X source fetch failed —
// blocked day skipped" (day spent, wrong diagnosis, no needsProxy marker).

import { describe, expect, it } from 'vite-plus/test'

import {
  AntiBotChallenge,
  BrowserTierRequired,
  FetchHttpStatus,
  FetchTransport,
  NonImageContent,
  ScrapeStructureError,
} from '../../src/fetch/errors.js'
import { isHybridAccessVerdict } from '../../src/pipeline.js'

describe('isHybridAccessVerdict (issue #12 C1)', () => {
  it('claims BOTH bot-challenge verdicts for the store loop', () => {
    // One meaning — "this egress cannot reach the store" — so one outcome:
    // the needs-proxy skip while the proxy is unset, a reported per-store
    // block once it is configured. Never the blocked-day warn.
    expect(isHybridAccessVerdict(new BrowserTierRequired({ url: 'u', message: 'm' }))).toBe(true)
    expect(isHybridAccessVerdict(new AntiBotChallenge({ url: 'u', message: 'm' }))).toBe(true)
  })

  it('leaves the blocked-day semantics to every other failure', () => {
    // Transport and HTTP-status failures are exactly what the blocked-day
    // skip exists for (the day is spent, the next run retries, the window-gap
    // detector catches what was missed), and structural churn must keep
    // failing the store.
    expect(isHybridAccessVerdict(new FetchTransport({ url: 'u', cause: null, message: 'm' }))).toBe(
      false
    )
    expect(
      isHybridAccessVerdict(
        new FetchHttpStatus({ url: 'u', status: 404, statusText: 'Not Found', message: 'm' })
      )
    ).toBe(false)
    expect(
      isHybridAccessVerdict(
        new NonImageContent({ url: 'u', contentType: 'text/html', message: 'm' })
      )
    ).toBe(false)
    expect(isHybridAccessVerdict(new ScrapeStructureError({ url: 'u', message: 'm' }))).toBe(false)
    expect(isHybridAccessVerdict(new Error('boom'))).toBe(false)
  })
})
