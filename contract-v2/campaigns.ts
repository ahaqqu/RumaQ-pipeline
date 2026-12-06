import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'
import type { TransitionTable } from './machine'

// Design §5.2: discovered → capturing → complete, with ↘ coverage_failed /
// review_required. Both are checkpoint outcomes of capture: a page missing
// or unaccounted, or ambiguity that needs a named human decision (design
// §5.3). All three ends are terminal — a retry is a new revision.
export const campaignRevisionStateSchema = picklist([
  'discovered',
  'capturing',
  'complete',
  'coverage_failed',
  'review_required',
])
export type CampaignRevisionState = InferOutput<typeof campaignRevisionStateSchema>

export const campaignRevisionTransitions = {
  discovered: ['capturing'],
  capturing: ['complete', 'coverage_failed', 'review_required'],
  complete: [],
  coverage_failed: [],
  review_required: [],
} as const satisfies TransitionTable<CampaignRevisionState>
