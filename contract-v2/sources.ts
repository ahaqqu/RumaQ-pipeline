import { picklist } from 'valibot'
import type { InferOutput } from 'valibot'

// Design §5.1: the four source modes. Certification and run mode are
// separate; only Superindo starts manual_only, every other source is
// disabled and absent from manual pickers until deliberately enabled. The
// §5.1 capability columns are enforced where they are used, not here.
export const sourceModeSchema = picklist(['disabled', 'manual_only', 'scheduled', 'suspended'])
export type SourceMode = InferOutput<typeof sourceModeSchema>
