import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'

// Design §2.1 and §5.3: every candidate receives a coded disposition, and
// every printed priced tile ends accepted, human-approved rejected, or as
// a visible blocker. `quarantined` is the unresolved ambiguity of design
// §2.2: the candidate remains private until it is resolved.
export const dispositionSchema = picklist(['accepted', 'rejected', 'blocker', 'quarantined'])
export type Disposition = InferOutput<typeof dispositionSchema>
