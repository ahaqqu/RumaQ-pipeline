// The RUMAQ_CATEGORY gate (issue #373, checklist item 2) — the exact #369
// RUMAQ_OCR_AUDIT pattern: off by default (unset → every run makes ZERO Jev
// calls and the payload/report carry no taxonomy data), `shadow` classifies
// and logs only (audit week-1: metrics ride the run report, the published
// category fields stay null), `on` publishes category + taxoVersion on the
// payload items. An unrecognized value logs and stays off — a typo must
// never silently turn a paid classifier on.

export type CategoryGateMode = 'off' | 'shadow' | 'on'

export interface CategoryGate {
  mode: CategoryGateMode
}

export function parseCategoryGate(raw: string | undefined): CategoryGate {
  const value = raw?.trim().toLowerCase()
  if (!value || value === 'off') return { mode: 'off' }
  if (value === 'shadow') return { mode: 'shadow' }
  if (value === 'on') return { mode: 'on' }
  return { mode: 'off' }
}

/** Whether the gate classifies at all (off makes zero calls, zero cost). */
export function gateActive(gate: CategoryGate): boolean {
  return gate.mode !== 'off'
}
