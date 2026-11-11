// Fraction notation ("1/2 kg", "½ kg") has no grammar in the canonical parser:
// `parseUnit` would scan the trailing "2 kg" and invent a size. A fraction makes
// that source unprovable — no evidence at all — exactly like the canonical
// index's item guard. The matcher, the index and the raw detector must agree on
// what "no size" means, so the rule lives in one place.
export const FRACTION_SIZE_RE = /\d\s*\/\s*\d|[½¼¾⅓⅔]/

/** True when a size source carries fraction notation, hence no provable size. */
export function hasFractionalSize(value: string | null | undefined): boolean {
  return typeof value === 'string' && FRACTION_SIZE_RE.test(value)
}
