// Prompt loading for the OCR lab. The CURRENT prompt is imported from the
// pipeline itself — one definition, so the lab always measures what ships.
// The CANDIDATE prompt is a file (a proposal, never imported by the pipeline)
// so a review run can diff wording without touching src/ocr/vision.ts.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { getPrompt } from '../../src/ocr/vision.js'

/** Store labels used by the candidate prompt's first line. */
export const STORE_LABELS: Record<string, string> = {
  superindo: 'Superindo',
  'lotte-mart': 'Lotte Mart',
  hypermart: 'Hypermart',
  indomaret: 'Indomaret',
  'hari-hari': 'Hari Hari',
  yogya: 'Yogya',
}

export function currentPrompt(store: string): string {
  return getPrompt(store)
}

/**
 * Load a candidate prompt file. `{{STORE}}` is replaced with the store label
 * (falling back to the slug) so one file covers every brochure store.
 */
export function candidatePrompt(store: string, file: string): string {
  const template = readFileSync(file, 'utf8')
  const label = STORE_LABELS[store] ?? store
  return template.replaceAll('{{STORE}}', label)
}

/** Stable prompt identity for the run record; the text itself is not logged. */
export function promptHash(prompt: string): string {
  return `sha256:${createHash('sha256').update(prompt).digest('hex').slice(0, 16)}`
}

/**
 * Structured-output schema for the candidate variant (`--candidate-schema`).
 * Deliberately the SAME item shape the parser already accepts, plus the
 * grounding field `priceText` (the quoted Rupiah string). `price` is nullable
 * because a brochure tile can legitimately show no price — the current prompt
 * forbids that, which is where the 0-price rejects come from. `memberPrice`
 * (issue #627 part 2) is nullable for the same reason: most tiles print no
 * member/app price.
 */
export const ITEM_JSON_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      brand: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
      unit: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
      price: {
        anyOf: [{ type: 'integer' }, { type: 'null' }],
      },
      priceText: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
      memberPrice: {
        anyOf: [{ type: 'integer' }, { type: 'null' }],
      },
      originalPrice: {
        anyOf: [{ type: 'integer' }, { type: 'null' }],
      },
      priceQty: {
        anyOf: [{ type: 'integer' }, { type: 'null' }],
      },
      promo: {
        anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
      },
      period: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
    },
    required: ['name', 'price', 'priceText', 'memberPrice', 'priceQty'],
    additionalProperties: false,
  },
} as const
