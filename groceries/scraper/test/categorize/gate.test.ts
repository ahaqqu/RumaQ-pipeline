// The RUMAQ_CATEGORY gate matrix (issue #373, checklist item 2) — the exact
// RUMAQ_OCR_AUDIT semantics: unset/unknown stays off, shadow classifies +
// logs, on publishes.

import { describe, expect, it } from 'vite-plus/test'

import { gateActive, parseCategoryGate } from '../../src/categorize/gate.js'

describe('parseCategoryGate (#373)', () => {
  it('unset, empty, and off stay off', () => {
    expect(parseCategoryGate(undefined).mode).toBe('off')
    expect(parseCategoryGate('').mode).toBe('off')
    expect(parseCategoryGate('off').mode).toBe('off')
    expect(parseCategoryGate('  OFF  ').mode).toBe('off')
  })

  it('shadow and on parse case-insensitively', () => {
    expect(parseCategoryGate('shadow').mode).toBe('shadow')
    expect(parseCategoryGate(' Shadow ').mode).toBe('shadow')
    expect(parseCategoryGate('on').mode).toBe('on')
    expect(parseCategoryGate('ON').mode).toBe('on')
  })

  it('an unrecognized value stays off (a typo never turns the classifier on)', () => {
    expect(parseCategoryGate('production').mode).toBe('off')
    expect(parseCategoryGate('all').mode).toBe('off')
    expect(parseCategoryGate('sample:2').mode).toBe('off')
    expect(parseCategoryGate('1').mode).toBe('off')
  })

  it('only non-off gates classify', () => {
    expect(gateActive(parseCategoryGate(undefined))).toBe(false)
    expect(gateActive(parseCategoryGate('off'))).toBe(false)
    expect(gateActive(parseCategoryGate('shadow'))).toBe(true)
    expect(gateActive(parseCategoryGate('on'))).toBe(true)
  })
})
