// Issue #537: the run report's typed failure projection, tested directly.
//
// These are the invariants a scenario inside the full pipeline harness cannot
// pin cheaply — above all the message cap, which is a SAFETY guard: an
// over-cap `failure.message` would 400 the WHOLE report at the strict ingest,
// so the monitor would see nothing at all on exactly the night it was needed.
import { describe, expect, it } from 'vite-plus/test'
import { parse } from 'valibot'
import { RUN_FAILURE_CODES, RUN_FAILURE_LIMITS, runFailureSchema } from '@rumaq/contract'

import {
  failureStage,
  runLevelFailure,
  scrapeFailureCode,
  storeFailure,
  type StoreFailure,
} from '../../src/status/failures.js'
import {
  AntiBotChallenge,
  BrowserTierRequired,
  ScrapeStructureError,
} from '../../src/fetch/errors.js'
import { OcrError, VisionModelError } from '../../src/ocr/vision.js'

/** The contract is the judge: every object these helpers build must validate. */
function validated(failure: StoreFailure | { store: null; code: string; message: string }) {
  return parse(runFailureSchema, failure)
}

describe('storeFailure (issue #537)', () => {
  it('repeats the store slug and carries the closed code unchanged', () => {
    expect(storeFailure('lotte-mart', 'blocked', 'blocked by Incapsula')).toEqual({
      store: 'lotte-mart',
      code: 'blocked',
      message: 'blocked by Incapsula',
    })
  })

  it('marks an expected external block with blocked: true, and nothing else', () => {
    expect(storeFailure('lotte-mart', 'blocked', 'x', { blocked: true }).blocked).toBe(true)
    // A real failure never sets the verdict flag — the predicate that reds a
    // run keys off it.
    expect(storeFailure('lotte-mart', 'fetch_timed_out', 'x').blocked).toBeUndefined()
    expect(storeFailure('lotte-mart', 'fetch_timed_out', 'x', {}).blocked).toBeUndefined()
  })

  it('truncates an over-cap message to EXACTLY the cap, so the report still validates', () => {
    const overCap = 'e'.repeat(RUN_FAILURE_LIMITS.message + 250)
    const failure = storeFailure('superindo', 'other', overCap)
    expect(failure.message).toHaveLength(RUN_FAILURE_LIMITS.message)
    expect(failure.message.endsWith('…')).toBe(true)
    // The point of the cap: the strict ingest accepts the object instead of
    // rejecting the whole report.
    expect(validated(failure).message).toHaveLength(RUN_FAILURE_LIMITS.message)
  })

  it('leaves a message at or under the cap untouched', () => {
    const atCap = 'e'.repeat(RUN_FAILURE_LIMITS.message)
    expect(storeFailure('superindo', 'other', atCap).message).toBe(atCap)
    expect(storeFailure('superindo', 'other', 'short').message).toBe('short')
    // No minLength: an empty human sentence must never cost the run's report.
    expect(validated(storeFailure('superindo', 'other', '')).message).toBe('')
  })

  it('emits only codes the contract enum defines', () => {
    for (const code of RUN_FAILURE_CODES) {
      expect(validated(storeFailure('superindo', code, 'x')).code).toBe(code)
    }
  })
})

describe('scrapeFailureCode (issue #537)', () => {
  it('maps every challenge class to blocked — both proxy configurations alike', () => {
    expect(scrapeFailureCode(new BrowserTierRequired({ url: 'u', message: 'm' }))).toBe('blocked')
    expect(scrapeFailureCode(new AntiBotChallenge({ url: 'u', message: 'm' }))).toBe('blocked')
  })

  it('maps the vision ladder to ocr_failed', () => {
    expect(scrapeFailureCode(new OcrError({ message: 'empty reply' }))).toBe('ocr_failed')
    expect(scrapeFailureCode(new VisionModelError({ model: 'm', message: 'x' }))).toBe('ocr_failed')
  })

  it('maps everything else to other, never to a fabricated class', () => {
    expect(scrapeFailureCode(new ScrapeStructureError({ url: 'u', message: 'm' }))).toBe('other')
    expect(scrapeFailureCode(new Error('boom'))).toBe('other')
    expect(scrapeFailureCode('a string')).toBe('other')
    expect(scrapeFailureCode(undefined)).toBe('other')
  })
})

describe('failureStage (issue #106)', () => {
  it('attributes a store failure to scrape, not to the stage the run reached', () => {
    // The QA #103 case: alfamart's fetch timed out, match/publish then ran over
    // the empty staged set, and the report blamed publish.
    expect(failureStage({ code: 'store_failed' }, 'publish')).toBe('scrape')
    expect(failureStage({ code: 'store_failed' }, 'match')).toBe('scrape')
    expect(failureStage({ code: 'store_failed' }, 'scrape')).toBe('scrape')
  })

  it('attributes a publish-phase store failure to publish (issue #159)', () => {
    // Since the per-store phases, a store's failure can BE its publish phase —
    // recorded at the completion boundary, not in the scrape loop. When every
    // red store carries the typed publish_failed, the stage follows.
    expect(failureStage({ code: 'store_failed' }, 'publish', ['publish_failed'])).toBe('publish')
    // Any other mix keeps the #106 answer: a scrape failure among the red
    // stores means the fetching half really did fail.
    expect(
      failureStage({ code: 'store_failed' }, 'publish', ['publish_failed', 'fetch_timed_out'])
    ).toBe('scrape')
    expect(failureStage({ code: 'store_failed' }, 'publish', ['other'])).toBe('scrape')
    // Undefined entries (a store without a typed failure) are not publish
    // failures either.
    expect(failureStage({ code: 'store_failed' }, 'publish', [undefined])).toBe('scrape')
  })

  it('keeps the stage the run stopped in for every other failure', () => {
    expect(failureStage({ code: 'embedding_quota' }, 'match')).toBe('match')
    expect(failureStage({ code: 'embedding_unavailable' }, 'match')).toBe('match')
    expect(failureStage({ code: 'publish_failed' }, 'publish')).toBe('publish')
    expect(failureStage({ code: 'missing_credential' }, 'scrape')).toBe('scrape')
    // A run-start guard fails before the first fetch — scrape is where it was.
    expect(failureStage({ code: 'embedding_cache_too_large' }, 'scrape')).toBe('scrape')
  })

  it('never invents a failure stage for a clean run', () => {
    expect(failureStage(undefined, 'done')).toBe('done')
    expect(failureStage(undefined, 'scrape')).toBe('scrape')
  })
})

describe('runLevelFailure (issue #537)', () => {
  it('returns null when there is no run-level failure', () => {
    expect(runLevelFailure(undefined, 'publish')).toBeNull()
  })

  it('adds no synthetic entry for a store failure — the per-store mirror IS it', () => {
    expect(
      runLevelFailure({ code: 'store_failed', message: 'Store failure(s): …' }, 'done')
    ).toBeNull()
  })

  it('maps the store-less codes to their contract code, with store: null', () => {
    expect(runLevelFailure({ code: 'embedding_unavailable', message: 'm' }, 'match')).toEqual({
      store: null,
      code: 'embedding_unavailable',
      message: 'm',
    })
    // A spent embedding quota is the same abort to a consumer.
    expect(runLevelFailure({ code: 'embedding_quota', message: 'm' }, 'match')?.code).toBe(
      'embedding_unavailable'
    )
    expect(runLevelFailure({ code: 'publish_failed', message: 'm' }, 'publish')?.code).toBe(
      'publish_failed'
    )
  })

  it('falls back on the stage for an untyped failure, and other outside publish', () => {
    // The publish client's own failures carry no code — the stage names them.
    expect(runLevelFailure({ message: 'ingest POST 500' }, 'publish')?.code).toBe('publish_failed')
    expect(runLevelFailure({ message: 'no stores matched' }, 'scrape')?.code).toBe('other')
    expect(runLevelFailure({ code: 'missing_credential', message: 'm' }, 'scrape')?.code).toBe(
      'other'
    )
  })

  it('truncates its own message to the same cap', () => {
    const failure = runLevelFailure(
      { code: 'publish_failed', message: 'x'.repeat(RUN_FAILURE_LIMITS.message + 1) },
      'publish'
    )!
    expect(failure.message).toHaveLength(RUN_FAILURE_LIMITS.message)
    expect(validated(failure as StoreFailure).store).toBeNull()
  })

  it('emits codes the contract enum defines, for every pipeline code', () => {
    const codes = [
      'embedding_unavailable',
      'embedding_quota',
      'embedding_cache_too_large',
      'missing_credential',
      'publish_failed',
      'store_failed',
    ] as const
    for (const code of codes) {
      const failure = runLevelFailure({ code, message: 'm' }, 'match')
      if (failure === null) continue
      expect(RUN_FAILURE_CODES).toContain(failure.code)
      expect(validated(failure as StoreFailure).code).toBe(failure.code)
    }
  })
})
