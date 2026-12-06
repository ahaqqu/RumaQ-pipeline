import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'
import type { TransitionTable } from './machine'

// Design §5.2: draft → blocked/awaiting_approval → approved → publishing
// → published, and published → withdrawn only through a compensating
// publication. The slash names two alternative states (the design's own
// notation): a batch leaves draft into exactly one of them, and either may
// be approved — the publication transaction re-asserts acceptability at
// execution. The compensating publication is R8's transaction; the kernel
// records the edge, not the guard's proof.
export const publicationStateSchema = picklist([
  'draft',
  'blocked',
  'awaiting_approval',
  'approved',
  'publishing',
  'published',
  'withdrawn',
])
export type PublicationState = InferOutput<typeof publicationStateSchema>

export const publicationTransitions = {
  draft: ['blocked', 'awaiting_approval'],
  blocked: ['approved'],
  awaiting_approval: ['approved'],
  approved: ['publishing'],
  publishing: ['published'],
  // Guarded: only through a compensating publication (design §5.2).
  published: ['withdrawn'],
  withdrawn: [],
} as const satisfies TransitionTable<PublicationState>
