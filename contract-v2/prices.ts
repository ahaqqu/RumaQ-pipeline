import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'

// Design §2.2: member and shelf prices are separate evidenced bases,
// never flattened into one lowest number.
export const priceBasisSchema = picklist(['member', 'shelf'])
export type PriceBasis = InferOutput<typeof priceBasisSchema>

// Design §2.2: a discount names its reference basis — a printed original
// price or a dated prior approved reference greater than current. Without
// one, strike-through, percentage and savings are omitted.
export const referenceBasisSchema = picklist(['printed_original', 'dated_prior_approved'])
export type ReferenceBasis = InferOutput<typeof referenceBasisSchema>
