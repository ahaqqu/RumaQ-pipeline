// Payload builder tests: the benchmark must send the PRODUCTION question — the
// sealed 48-bucket instructions and per-bucket criteria, verbatim — in the
// record form the OpenRouter decisions endpoint requires. No network here.

import { describe, expect, it } from 'vite-plus/test'

import {
  BUCKETS,
  CRITERIA,
  kategoriQuestion,
} from '../../groceries/scraper/src/categorize/taxonomy.js'
import {
  buildPayload,
  criteriaRecord,
  parseDecisionResponse,
  parseNames,
  serializeCriteria,
  BadResponseError,
} from './payload.js'

const MODEL = '~typesafe/jev-latest'
const NAME = 'Filma Minyak Goreng 2 L pch'

describe('criteriaRecord', () => {
  it('turns the sealed "- slug: text" string into an ordered 48-key record', () => {
    // The string form is what older builders emitted; derive it from the sealed
    // record so this parser test survives the migration and stays verbatim.
    const sealed = serializeCriteria({ ...CRITERIA })
    const record = criteriaRecord(sealed)

    expect(Object.keys(record)).toEqual([...BUCKETS])
    expect(record).toEqual({ ...CRITERIA })
    expect(Object.keys(record)).toHaveLength(48)
    // Round-trip proves no wording was touched in the string → record rewrite.
    expect(serializeCriteria(record)).toBe(sealed)
  })

  it('accepts the record shape a migrated builder returns, preserving order', () => {
    const question = kategoriQuestion()
    // The post-migration builder returns a record; the string form is what main
    // returns today. Both must pass through.
    const record = criteriaRecord({ ...CRITERIA })
    expect(record).toEqual({ ...CRITERIA })
    expect(Object.keys(record)).toEqual([...BUCKETS])
    if (typeof question.kategori.criteria === 'string') {
      expect(serializeCriteria(record)).toBe(question.kategori.criteria)
    }
  })

  it('rejects a malformed line instead of silently dropping a bucket', () => {
    expect(() => criteriaRecord('- sayuran: ok\nnot a criteria line')).toThrow(/not "- slug: text"/)
  })

  it('rejects a record that is missing a sealed bucket', () => {
    const partial = { ...CRITERIA } as Record<string, string>
    delete partial.lainnya
    expect(() => criteriaRecord(partial)).toThrow(/missing buckets: lainnya/)
  })

  it('rejects a record carrying a bucket outside the sealed taxonomy', () => {
    const drifted: Record<string, string> = { ...CRITERIA, 'stale-bucket': 'old text' }
    expect(() => criteriaRecord(drifted)).toThrow(/unknown buckets: stale-bucket/)
  })
})

describe('buildPayload', () => {
  it('wraps the production question in the decisions envelope', () => {
    const payload = buildPayload(NAME, MODEL)
    const question = kategoriQuestion().kategori

    expect(payload.model).toBe(MODEL)
    // The decisions wire takes the state as an array of names.
    expect(payload.state).toEqual([NAME])
    expect(payload.questions.kategori.type).toBe('choice')
    expect(payload.questions.kategori.type).toBe(question.type)
    expect(payload.questions.kategori.instructions).toBe(question.instructions)
    expect(payload.questions.kategori.criteria).toEqual({ ...CRITERIA })
  })

  it('sends the model verbatim and the exact name in state', () => {
    const payload = buildPayload('Kopi Kapal Api Special Mix', 'perplexity/pplx-decider-v1.2')
    expect(payload.model).toBe('perplexity/pplx-decider-v1.2')
    expect(payload.state).toEqual(['Kopi Kapal Api Special Mix'])
  })
})

describe('parseNames', () => {
  it('drops the count line and keeps one name per line', () => {
    const parsed = parseNames('3\nSusu Ultra 1 L\nIndomie Goreng\nKopi Kapal Api\n')
    expect(parsed.declaredCount).toBe(3)
    expect(parsed.names).toEqual(['Susu Ultra 1 L', 'Indomie Goreng', 'Kopi Kapal Api'])
    expect(parsed.warnings).toEqual([])
  })

  it('warns when the declared count does not match the sample (never fails)', () => {
    const parsed = parseNames('2022\nA\nB\n')
    expect(parsed.declaredCount).toBe(2022)
    expect(parsed.names).toEqual(['A', 'B'])
    expect(parsed.warnings[0]).toContain('declares 2022 names but the file holds 2')
  })

  it('accepts CRLF, a BOM, blank lines and a file without a count line', () => {
    const parsed = parseNames('\uFEFFSabun Lifebuoy\r\n\r\n  Teh Pucuk 350 ml  \r\n')
    expect(parsed.declaredCount).toBeNull()
    expect(parsed.names).toEqual(['Sabun Lifebuoy', 'Teh Pucuk 350 ml'])
    expect(parsed.warnings).toEqual([])
  })

  it('keeps duplicate names as separate rows', () => {
    const parsed = parseNames('2\nA\nA\n')
    expect(parsed.names).toEqual(['A', 'A'])
  })
})

describe('parseDecisionResponse', () => {
  it('reads choice, confidence, probabilities, usage and the resolved model', () => {
    const parsed = parseDecisionResponse({
      model: 'typesafe/jev-1.14-20261014',
      provider: 'TypeSafe',
      answers: {
        kategori: {
          type: 'choice',
          choice: 'minyak-goreng',
          confidence: 0.99,
          probabilities: { 'minyak-goreng': 0.99, snack: 0.01 },
        },
      },
      usage: { input_tokens: 1042, output_tokens: 12, cost: 0.0000144 },
    })
    expect(parsed).toEqual({
      choice: 'minyak-goreng',
      confidence: 0.99,
      probabilities: { 'minyak-goreng': 0.99, snack: 0.01 },
      resolvedModel: 'typesafe/jev-1.14-20261014',
      provider: 'TypeSafe',
      costUsd: 0.0000144,
      inputTokens: 1042,
      outputTokens: 12,
    })
  })

  it('tolerates missing usage (cost/confidence stay null rather than guessed)', () => {
    const parsed = parseDecisionResponse({
      answers: { kategori: { choice: 'snack', confidence: 0.8 } },
    })
    expect(parsed.costUsd).toBeNull()
    expect(parsed.inputTokens).toBeNull()
    expect(parsed.probabilities).toBeNull()
  })

  it('rejects a 200 body without a kategori choice', () => {
    expect(() => parseDecisionResponse({ answers: { kategori: {} } })).toThrow(BadResponseError)
    expect(() => parseDecisionResponse(null)).toThrow(/no kategori choice/)
  })
})
