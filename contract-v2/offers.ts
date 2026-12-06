import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'
import type { TransitionTable } from './machine'

// Design §5.2: draft → pending_review → accepted → superseded, with
// ↘ rejected. A rejection is a named human decision (design §2.1);
// accepting a correction supersedes the old version in the same
// transaction, so `accepted` has exactly one exit.
export const offerVersionStateSchema = picklist([
  'draft',
  'pending_review',
  'accepted',
  'superseded',
  'rejected',
])
export type OfferVersionState = InferOutput<typeof offerVersionStateSchema>

export const offerVersionTransitions = {
  draft: ['pending_review'],
  pending_review: ['accepted', 'rejected'],
  accepted: ['superseded'],
  superseded: [],
  rejected: [],
} as const satisfies TransitionTable<OfferVersionState>
