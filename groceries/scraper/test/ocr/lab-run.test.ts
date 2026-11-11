// OCR prompt lab: retry, resume and hard-cap behaviour. The model call is a
// fake `send` — no SDK, no key, no network — so the tests drive the real
// executor and log parser. Manual action I's first live run failed on 503
// UNAVAILABLE and 120 s aborts; these cases pin the recovery contract.

import { describe, expect, it } from 'vite-plus/test'

import { generationConfigFor } from '../../scripts/ocr-lab/generation.js'
import { deterministicConfig } from '../../src/ocr/generation.js'
import {
  buildResumeState,
  cellId,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_TIMEOUT_MS,
  classifyProviderError,
  effectiveRecords,
  executeCells,
  filterPagesByOnly,
  generationFingerprint,
  matrixMeta,
  matrixSettingsFrom,
  recordedGenerations,
  parseCallLog,
  retryDelayMs,
  selectPendingCells,
  tallyFailures,
  type RunCell,
  type RunMatrixFile,
  type SendResult,
} from '../../scripts/ocr-lab/runner.js'
import type { CallRecord, PageRef } from '../../scripts/ocr-lab/types.js'

function page(store: string, filename: string, period = '20261106'): PageRef {
  return { store, period, filename, path: `/tmp/${store}/${period}/${filename}` }
}

function cell(variantId: string, ref: PageRef): RunCell {
  return {
    id: cellId(variantId, ref),
    variantId,
    store: ref.store,
    period: ref.period,
    filename: ref.filename,
    pagePath: ref.path,
    model: 'gemini-3.8-flash',
    promptHash: 'sha256:test',
    generation: {},
  }
}

/** An SDK-shaped error: status on the object, provider body in the message. */
function apiError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status })
}

function unavailableError(): Error {
  return apiError(
    503,
    '{"error":{"code":503,"message":"The model is experiencing high demand.","status":"UNAVAILABLE"}}'
  )
}

function timeoutError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function rateLimitError(): Error {
  return apiError(429, '429 RESOURCE_EXHAUSTED: rate limit exceeded, please retry in 20s')
}

function authError(): Error {
  return apiError(400, 'API key not valid. Please pass a valid API key.')
}

function badRequestError(): Error {
  return apiError(400, 'INVALID_ARGUMENT: Invalid JSON payload received for response_schema')
}

function record(input: {
  cell: RunCell
  ok: boolean
  error?: string
  errorClass?: CallRecord['errorClass']
  attempts?: number
}): CallRecord {
  const { cell: target } = input
  const value: CallRecord = {
    id: target.id,
    variantId: target.variantId,
    store: target.store,
    period: target.period,
    filename: target.filename,
    model: target.model,
    promptHash: target.promptHash,
    generation: target.generation,
    startedAt: '2026-11-07T00:00:00.000Z',
    latencyMs: 100,
    ok: input.ok,
    attempts: input.attempts ?? 1,
  }
  if (input.error !== undefined) value.error = input.error
  if (input.errorClass !== undefined) value.errorClass = input.errorClass
  if (input.ok) value.textPath = `raw/${target.id}.txt`
  return value
}

describe('classifyProviderError', () => {
  it.each([
    ['503 UNAVAILABLE from the live run', unavailableError(), 'unavailable', true],
    ['429 per-minute throttle', rateLimitError(), 'rate_limit', true],
    ['AbortError from our timeout', timeoutError(), 'timeout', true],
    ['plain abort text without a status', new Error('This operation was aborted'), 'timeout', true],
    ['connection reset', new Error('read ECONNRESET'), 'network', true],
    ['invalid API key', authError(), 'auth', false],
    ['deterministic 400', badRequestError(), 'bad_request', false],
    [
      'dead model (404)',
      apiError(404, 'NOT_FOUND: models/gemini-9 is no longer available'),
      'fatal',
      false,
    ],
    [
      "the live run's free-tier daily quota",
      apiError(
        429,
        '{"error":{"code":429,"message":"You exceeded your current quota, please check your ' +
          'plan and billing details. Quota exceeded for metric: ' +
          'generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, ' +
          'description: Generate content requests per day limit exceeded on Free Tier. ' +
          'Please retry in 10h30m39s.","status":"RESOURCE_EXHAUSTED"}}'
      ),
      'quota',
      false,
    ],
    ['unknown error', new Error('something exploded'), 'fatal', false],
  ])('classifies %s as %s (retryable=%s)', (_label, error, kind, retryable) => {
    const failure = classifyProviderError(error)
    expect(failure.kind).toBe(kind)
    expect(failure.retryable).toBe(retryable)
  })

  it('redacts credentials and keeps the provider text', () => {
    const key = `AIza${'a'.repeat(35)}`
    const failure = classifyProviderError(
      new Error(`503 UNAVAILABLE at https://x.test/v1?key=${key}`)
    )
    expect(failure.kind).toBe('unavailable')
    expect(failure.message).not.toContain(key)
    expect(failure.message).toContain('key=[redacted]')
  })
})

describe('retry policy defaults', () => {
  it('keeps one short-backoff retry and the raised 180 s per-attempt timeout', () => {
    expect(DEFAULT_RETRIES).toBe(1)
    expect(DEFAULT_RETRY_BACKOFF_MS).toBe(2000)
    // 180 s, not the 120 s that aborted live pages taking 40–95 s.
    expect(DEFAULT_TIMEOUT_MS).toBe(180_000)
  })
})

describe('retryDelayMs', () => {
  it('adds 0–50% jitter on top of the base backoff', () => {
    expect(retryDelayMs(2000, () => 0)).toBe(2000)
    expect(retryDelayMs(2000, () => 0.5)).toBe(2500)
    expect(retryDelayMs(2000, () => 1)).toBe(3000)
    expect(retryDelayMs(0, () => 1)).toBe(0)
  })
})

describe('executeCells', () => {
  const ref = page('hypermart', 'JAWA-10.jpg')
  const target = cell('current-r1', ref)

  function run(
    send: (call: RunCell) => Promise<SendResult>,
    overrides: { cells?: RunCell[]; maxCalls?: number; retries?: number } = {}
  ) {
    const sleeps: number[] = []
    return {
      sleeps,
      promise: executeCells({
        cells: overrides.cells ?? [target],
        send,
        maxCalls: overrides.maxCalls ?? 10,
        retries: overrides.retries ?? 1,
        backoffMs: 2000,
        jitter: () => 0,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      }),
    }
  }

  it('retries a 503 UNAVAILABLE once and keeps the successful response', async () => {
    let attempts = 0
    const { sleeps, promise } = run(async () => {
      attempts += 1
      if (attempts === 1) throw unavailableError()
      return { text: '[{"name":"A 1 L","price":15000}]', latencyMs: 42 }
    })
    const result = await promise
    expect(result.sent).toBe(2)
    expect(result.retries).toBe(1)
    expect(result.outcomes).toHaveLength(1)
    expect(result.outcomes[0]!.record.ok).toBe(true)
    expect(result.outcomes[0]!.record.attempts).toBe(2)
    // The retry happened once, with the short jittered backoff.
    expect(attempts).toBe(2)
    expect(sleeps).toEqual([2000])
  })

  it('retries the abort/timeout class exactly like a 503', async () => {
    let attempts = 0
    const { sleeps, promise } = run(async () => {
      attempts += 1
      if (attempts === 1) throw timeoutError()
      return { text: '[]', latencyMs: 30 }
    })
    const result = await promise
    expect(result.sent).toBe(2)
    expect(result.outcomes[0]!.record.ok).toBe(true)
    expect(result.outcomes[0]!.record.attempts).toBe(2)
    expect(sleeps).toEqual([2000])
  })

  it('never retries an auth error (a dead key cannot recover in-run)', async () => {
    let attempts = 0
    const { sleeps, promise } = run(async () => {
      attempts += 1
      throw authError()
    })
    const result = await promise
    expect(attempts).toBe(1)
    expect(result.sent).toBe(1)
    expect(result.retries).toBe(0)
    expect(sleeps).toEqual([])
    expect(result.outcomes[0]!.record.ok).toBe(false)
    expect(result.outcomes[0]!.record.errorClass).toBe('auth')
    expect(result.outcomes[0]!.record.attempts).toBe(1)
  })

  it('never retries a deterministic 400', async () => {
    let attempts = 0
    const { promise } = run(async () => {
      attempts += 1
      throw badRequestError()
    })
    const result = await promise
    expect(attempts).toBe(1)
    expect(result.outcomes[0]!.record.errorClass).toBe('bad_request')
  })

  it('stops the retry ladder at --retries and records the last failure', async () => {
    let attempts = 0
    const { sleeps, promise } = run(
      async () => {
        attempts += 1
        throw rateLimitError()
      },
      { retries: 1 }
    )
    const result = await promise
    expect(attempts).toBe(2)
    expect(sleeps).toEqual([2000])
    expect(result.sent).toBe(2)
    expect(result.outcomes[0]!.record.ok).toBe(false)
    expect(result.outcomes[0]!.record.errorClass).toBe('rate_limit')
    expect(result.outcomes[0]!.record.attempts).toBe(2)
  })

  it('counts retries against --max-calls and leaves later cells unattempted', async () => {
    // Cell 1 needs two sends (503 then success), which spends the whole
    // two-send cap; cell 2 must never be sent.
    const first = cell('current-r1', page('hypermart', 'JAWA-10.jpg'))
    const second = cell('current-r1', page('hypermart', 'JAWA-11.jpg'))
    let attempts = 0
    const sentTo: string[] = []
    const { promise } = run(
      async (call) => {
        sentTo.push(call.id)
        attempts += 1
        if (call.id === first.id && attempts === 1) throw unavailableError()
        return { text: '[]', latencyMs: 10 }
      },
      { cells: [first, second], maxCalls: 2, retries: 1 }
    )
    const result = await promise
    expect(result.sent).toBe(2)
    expect(result.outcomes.map((outcome) => outcome.cell.id)).toEqual([first.id])
    expect(result.notAttempted.map((call) => call.id)).toEqual([second.id])
    expect(result.stoppedByCap).toBe(true)
    expect(sentTo).toEqual([first.id, first.id])
  })

  it('never spends a retry past --max-calls', async () => {
    // The failed primary attempt already spends the whole one-send cap, so the
    // retry guard must not borrow a send the cap never granted.
    let attempts = 0
    const { sleeps, promise } = run(
      async () => {
        attempts += 1
        throw unavailableError()
      },
      { maxCalls: 1, retries: 1 }
    )
    const result = await promise
    expect(attempts).toBe(1)
    expect(result.sent).toBe(1)
    expect(result.retries).toBe(0)
    expect(sleeps).toEqual([])
    expect(result.outcomes[0]!.record.attempts).toBe(1)
    expect(result.outcomes[0]!.record.errorClass).toBe('unavailable')
  })

  it('stops the whole run on hard quota instead of spending one 429 per cell', async () => {
    const first = cell('current-r1', page('hypermart', 'JAWA-10.jpg'))
    const second = cell('current-r1', page('hypermart', 'JAWA-11.jpg'))
    let attempts = 0
    const { promise } = run(
      async () => {
        attempts += 1
        throw apiError(
          429,
          '{"error":{"code":429,"message":"You exceeded your current quota, please check your ' +
            'plan and billing details. Quota exceeded for metric: generate_content_free_tier_requests, ' +
            'limit: 20, description: Generate content requests per day limit exceeded on Free Tier. ' +
            'Please retry in 10h30m39s.","status":"RESOURCE_EXHAUSTED"}}'
        )
      },
      { cells: [first, second], maxCalls: 10, retries: 1 }
    )
    const result = await promise
    expect(attempts).toBe(1)
    expect(result.sent).toBe(1)
    expect(result.outcomes).toHaveLength(1)
    expect(result.outcomes[0]!.record.errorClass).toBe('quota')
    expect(result.notAttempted.map((call) => call.id)).toEqual([second.id])
    expect(result.stoppedByKind).toBe('quota')
  })

  it('stops the whole run when the API key is dead', async () => {
    const first = cell('current-r1', page('hypermart', 'JAWA-10.jpg'))
    const second = cell('current-r1', page('hypermart', 'JAWA-11.jpg'))
    let attempts = 0
    const { promise } = run(
      async () => {
        attempts += 1
        throw authError()
      },
      { cells: [first, second], maxCalls: 10, retries: 1 }
    )
    const result = await promise
    expect(attempts).toBe(1)
    expect(result.outcomes[0]!.record.errorClass).toBe('auth')
    expect(result.notAttempted.map((call) => call.id)).toEqual([second.id])
    expect(result.stoppedByKind).toBe('auth')
  })

  it('honours --retries 0 (no retry) while still metering the send', async () => {
    let attempts = 0
    const { sleeps, promise } = run(
      async () => {
        attempts += 1
        throw unavailableError()
      },
      { retries: 0 }
    )
    const result = await promise
    expect(attempts).toBe(1)
    expect(sleeps).toEqual([])
    expect(result.sent).toBe(1)
    expect(result.outcomes[0]!.record.errorClass).toBe('unavailable')
  })
})

describe('resume state', () => {
  const pages = [
    page('hypermart', 'JAWA-10.jpg'),
    page('hypermart', 'JAWA-11.jpg'),
    page('yogya', 'NAT-16.jpg'),
    page('superindo', 'S-01.jpg'),
  ]
  const cells = pages.map((ref) => cell('current-r1', ref))

  it('skips successes and re-attempts every recorded failure (transient and deterministic)', () => {
    const records = [
      record({ cell: cells[0]!, ok: true }),
      // Failed transiently, then succeeded on a later resume: succeeded.
      record({ cell: cells[1]!, ok: false, errorClass: 'timeout', error: 'aborted' }),
      record({ cell: cells[1]!, ok: true }),
      record({ cell: cells[2]!, ok: false, errorClass: 'auth', error: 'API key not valid' }),
      // Legacy record with no errorClass: classify the text on the fly.
      record({
        cell: cells[3]!,
        ok: false,
        error: '{"error":{"code":503,"status":"UNAVAILABLE"}}',
      }),
    ]
    const state = buildResumeState(records)
    const selection = selectPendingCells(cells, state)
    expect(selection.skippedSucceeded).toBe(2)
    expect(selection.retriedTransient).toBe(1)
    expect(selection.retriedTerminal).toBe(1)
    expect(selection.newCells).toBe(0)
    // Both recorded failures are re-attempted: the transient 503 (the gap a
    // resume exists to fill) and the auth failure (worth it after a key fix).
    expect(selection.pending.map((call) => call.id)).toEqual([cells[2]!.id, cells[3]!.id])
  })

  it('treats cells with no record as new work', () => {
    const state = buildResumeState([record({ cell: cells[0]!, ok: true })])
    const selection = selectPendingCells(cells, state)
    expect(selection.skippedSucceeded).toBe(1)
    expect(selection.newCells).toBe(3)
    expect(selection.retriedTransient).toBe(0)
    expect(selection.retriedTerminal).toBe(0)
    expect(selection.pending).toHaveLength(3)
  })

  it('sends only the pending cells of a resumed run', async () => {
    const state = buildResumeState([
      record({ cell: cells[0]!, ok: true }),
      record({ cell: cells[1]!, ok: false, errorClass: 'unavailable', error: '503' }),
    ])
    const selection = selectPendingCells(cells, state)
    const sentIds: string[] = []
    const result = await executeCells({
      cells: selection.pending,
      send: async (call) => {
        sentIds.push(call.id)
        return { text: '[]', latencyMs: 5 }
      },
      maxCalls: 10,
      retries: 1,
      sleep: async () => {},
    })
    expect(sentIds).toEqual([cells[1]!.id, cells[2]!.id, cells[3]!.id])
    expect(result.sent).toBe(3)
    expect(result.outcomes).toHaveLength(3)
  })
})

describe('parseCallLog', () => {
  it('skips the truncated last line a killed run leaves behind', () => {
    const target = cell('current-r1', page('hypermart', 'JAWA-10.jpg'))
    const good = JSON.stringify(record({ cell: target, ok: true }))
    const parsed = parseCallLog(`${good}\n{"id":"current-r1__hypermart__2026`)
    expect(parsed.records).toHaveLength(1)
    expect(parsed.skippedLines).toBe(1)
    expect(parsed.records[0]!.id).toBe(target.id)
  })

  it('counts sends and collapses a retried-then-succeeded cell to one record', () => {
    const target = cell('current-r1', page('hypermart', 'JAWA-10.jpg'))
    const failed = record({
      cell: target,
      ok: false,
      errorClass: 'unavailable',
      error: '503',
      attempts: 2,
    })
    const succeeded = record({ cell: target, ok: true, attempts: 1 })
    const effective = effectiveRecords([failed, succeeded])
    expect(effective.records).toHaveLength(1)
    expect(effective.records[0]!.ok).toBe(true)
    expect(effective.sent).toBe(3)
    expect(effective.retries).toBe(1)
  })
})

describe('tallyFailures', () => {
  it('separates provider-side failures from configuration failures', () => {
    const ref = page('hypermart', 'JAWA-10.jpg')
    const records = [
      record({ cell: cell('current-r1', ref), ok: true }),
      record({
        cell: cell('current-r1', page('hypermart', 'JAWA-11.jpg')),
        ok: false,
        errorClass: 'unavailable',
        error: '503 UNAVAILABLE',
      }),
      record({
        cell: cell('current-r1', page('hypermart', 'JAWA-12.jpg')),
        ok: false,
        error: 'The operation was aborted',
      }),
      record({
        cell: cell('current-r2', page('hypermart', 'JAWA-10.jpg')),
        ok: false,
        errorClass: 'auth',
        error: 'API key not valid',
      }),
      record({
        cell: cell('current-r2', page('hypermart', 'JAWA-11.jpg')),
        ok: false,
        errorClass: 'bad_request',
        error: '400 INVALID_ARGUMENT',
      }),
      record({
        cell: cell('current-r2', page('hypermart', 'JAWA-12.jpg')),
        ok: false,
        errorClass: 'quota',
        error: 'quota exceeded per day',
      }),
    ]
    const tally = tallyFailures(records)
    expect(tally.provider).toBe(2)
    expect(tally.providerByKind).toEqual({ unavailable: 1, timeout: 1 })
    expect(tally.config).toBe(3)
    expect(tally.configByKind).toEqual({ auth: 1, bad_request: 1, quota: 1 })
  })
})

describe('filterPagesByOnly', () => {
  const pages = [
    page('superindo', 'S-01.jpg'),
    page('hypermart', 'JAWA-10.jpg'),
    page('hypermart', 'JAWA-11.jpg'),
    page('yogya', 'NAT-16.jpg'),
  ]

  it('matches <store>/<filename> so hypermart/JAWA selects both pages', () => {
    expect(filterPagesByOnly(pages, ['hypermart/JAWA']).map((ref) => ref.filename)).toEqual([
      'JAWA-10.jpg',
      'JAWA-11.jpg',
    ])
  })

  it('is case-insensitive and accepts a single page filename', () => {
    expect(filterPagesByOnly(pages, ['HYPERMART/jawa-10'])).toHaveLength(1)
    expect(filterPagesByOnly(pages, ['jawa-10'])).toHaveLength(1)
  })

  it('accepts the full store/period/filename key', () => {
    expect(filterPagesByOnly(pages, ['hypermart/20261106/JAWA-11.jpg'])).toHaveLength(1)
  })

  it('returns every page when no filter is given', () => {
    expect(filterPagesByOnly(pages, [])).toHaveLength(4)
  })
})

describe('cell ids and matrix settings', () => {
  it("keeps the first live run's cell id format so resume can match it", () => {
    expect(
      cellId('current-r1', {
        store: 'hypermart',
        period: '20261106',
        filename: 'JAWA-10.jpg',
      })
    ).toBe('current-r1__hypermart__20261106__JAWA-10')
  })

  it('recovers repeats/pinned/candidate settings from matrix.json', () => {
    const matrix: RunMatrixFile = {
      generatedAt: '2026-11-07T00:00:00.000Z',
      model: 'gemini-3.8-flash',
      maxCalls: 60,
      totalCalls: 60,
      candidate: 'candidate.md',
      candidateHash: 'sha256:test',
      candidatePages: 8,
      pinnedPages: 10,
      dropped: [],
      variants: [
        { id: 'current-r1', prompt: 'current', config: 'default', pages: 20 },
        { id: 'current-r2', prompt: 'current', config: 'default', pages: 20 },
        { id: 'current-pinned', prompt: 'current', config: 'pinned', pages: 10 },
        { id: 'candidate', prompt: 'candidate', config: 'candidate', pages: 8 },
      ],
    }
    expect(matrixSettingsFrom(matrix)).toEqual({
      repeats: 2,
      pinnedPages: 10,
      pinnedRepeats: 1,
      candidatePages: 8,
      candidateSchema: true,
    })
  })

  it('records the shipping prompt hash at run start and never re-stamps it on resume', () => {
    // Issue #50: the run identity now includes the SHIPPING prompt hash, so a
    // resume after a prompt edit cannot mix two prompts under one variant id.
    const input = (prior: RunMatrixFile | undefined, shippingPromptHash: string) => ({
      prior,
      current: {
        totalCalls: 3,
        dropped: [] as string[],
        variants: [
          {
            id: 'current-r1',
            prompt: 'current' as const,
            config: 'default' as const,
            repeat: 1,
            pages: [page('hypermart', 'JAWA-01.jpg'), page('yogya', 'NAT-01.jpg')],
          },
        ],
      },
      model: 'gemini-3.8-flash',
      maxCalls: 3,
      candidateFile: undefined,
      candidateHash: null,
      retries: 1,
      retryBackoffMs: 2_000,
      timeoutMs: 180_000,
      shippingPromptHash,
    })

    const fresh = matrixMeta(input(undefined, 'sha256:ship'))
    expect(fresh.shippingPromptHash).toBe('sha256:ship')
    expect(fresh.totalCalls).toBe(3)
    expect(fresh.variants).toEqual([
      { id: 'current-r1', prompt: 'current', config: 'default', pages: 2 },
    ])

    // A resume keeps what the run recorded. The CLI refuses a changed hash
    // before this point; if that guard ever regressed, the file must still not
    // claim today's prompt for cells that were sent with the old one.
    const resumed = matrixMeta(input(fresh, 'sha256:next'))
    expect(resumed.shippingPromptHash).toBe('sha256:ship')
    expect(resumed.totalCalls).toBe(3)
    expect(resumed.variants).toEqual(fresh.variants)

    // A pre-#50 run has no field: a resume keeps it unknown rather than
    // stamping today's hash on a run whose prompt it cannot verify.
    const legacy: RunMatrixFile = { ...fresh }
    delete legacy.shippingPromptHash
    expect(matrixMeta(input(legacy, 'sha256:next')).shippingPromptHash).toBeUndefined()
  })

  it('recovers a multi-repeat pinned probe from its per-repeat variant ids', () => {
    // --pinned-repeats 2 records `current-pinned-r1`/`-r2` over one page
    // sample; a resume must plan exactly that shape again.
    const matrix: RunMatrixFile = {
      generatedAt: '2026-11-07T00:00:00.000Z',
      model: 'gemini-3.8-flash',
      maxCalls: 70,
      totalCalls: 70,
      candidate: null,
      candidateHash: null,
      candidatePages: 10,
      pinnedPages: 10,
      pinnedRepeats: 2,
      dropped: [],
      variants: [
        { id: 'current-r1', prompt: 'current', config: 'default', pages: 20 },
        { id: 'current-r2', prompt: 'current', config: 'default', pages: 20 },
        { id: 'current-pinned-r1', prompt: 'current', config: 'pinned', pages: 10 },
        { id: 'current-pinned-r2', prompt: 'current', config: 'pinned', pages: 10 },
        { id: 'candidate', prompt: 'candidate', config: 'default', pages: 10 },
      ],
    }
    expect(matrixSettingsFrom(matrix)).toEqual({
      repeats: 2,
      pinnedPages: 10,
      pinnedRepeats: 2,
      candidatePages: 10,
      candidateSchema: false,
    })
  })
})

describe('generation fingerprints (verdict §2)', () => {
  it('fingerprints the same config identically regardless of key order', () => {
    expect(generationFingerprint({ temperature: 0, seed: 42 })).toBe(
      generationFingerprint({ seed: 42, temperature: 0 })
    )
    // The pre-fix `default` arm recorded no config at all — that must NOT
    // compare equal to production's pinned config.
    expect(generationFingerprint({})).not.toBe(generationFingerprint({ temperature: 0, seed: 42 }))
    expect(generationFingerprint(undefined)).toBe('{}')
  })

  it('reads one fingerprint per variant from the call log', () => {
    const ref = page('hypermart', 'JAWA-10.jpg')
    const records = [
      record({ cell: cell('current-r1', ref), ok: true }),
      record({ cell: cell('current-pinned', ref), ok: true }),
    ]
    // Both fixtures record `generation: {}` (the legacy shape).
    const fingerprints = recordedGenerations(records)
    expect([...fingerprints.keys()]).toEqual(['current-r1', 'current-pinned'])
    expect(fingerprints.get('current-r1')).toBe('{}')
  })
})

describe('generationConfigFor (verdict §2)', () => {
  it("sends production's deterministicConfig() on the default arm", () => {
    // The lab's `default` arm used to send NO generation config, so every
    // "repeat variance" number measured provider defaults — a config
    // production does not use. The recorded generation must now equal what
    // src/ocr/vision.ts sends, by construction.
    const { generation, sdk } = generationConfigFor('default')
    expect(deterministicConfig()).toEqual({ temperature: 0, seed: 42 })
    expect(generation).toEqual(deterministicConfig())
    expect(sdk).toEqual(deterministicConfig())
  })

  it('records the pinned arm as the production values unless a probe overrides them', () => {
    const pinned = generationConfigFor('pinned')
    expect(pinned.generation).toEqual(deterministicConfig())
    expect(pinned.sdk).toEqual(deterministicConfig())

    const probe = generationConfigFor('pinned', {
      temperature: 0.4,
      seed: 7,
      thinkingBudget: 0,
    })
    expect(probe.generation).toEqual({ temperature: 0.4, seed: 7, thinkingBudget: 0 })
    expect(probe.sdk).toEqual({
      temperature: 0.4,
      seed: 7,
      thinkingConfig: { thinkingBudget: 0 },
    })
  })

  it('samples the schema arm under the production config too', () => {
    // A response schema is a format constraint, not a licence to sample at the
    // provider defaults — the candidate must be measured under the config
    // production actually uses.
    const candidate = generationConfigFor('candidate')
    expect(candidate.generation).toEqual({
      ...deterministicConfig(),
      responseMimeType: 'application/json',
      responseSchema: true,
    })
    expect(candidate.sdk).toMatchObject(deterministicConfig())
    expect(candidate.sdk.responseMimeType).toBe('application/json')
    expect(candidate.sdk.responseJsonSchema).toBeDefined()
  })
})
