// The #145 emission-parity probe, committed as a test: one corpus, every
// consumer that reads an `N x M unit` spelling — the gates' canonical
// evidence (`sizeEvidenceOf`), the payload's `sizeForPayload`, the canonical
// index's `parseSizeTuple`, the publisher's unitQty/unitPrice (`parseUnit` +
// `computeUnitPrice` at a fixed 12000 price) and the raw third state
// (`rawSizeEvidenceOf`).
//
// Provenance: PR #144's review finding A4 ran this class of probe as a
// base-vs-head script (22 inputs, base 84a12b4) and flagged the zero-padded
// split it found for a follow-up ticket. This file is that instrument
// rebuilt in-repo. The "unaffected" rows freeze the pre-#145 outputs
// (captured at base daf60e9) so any future grammar change that moves an
// unaffected spelling fails here; the "zero-padded" rows pin the one agreed
// reading the #145 fix aligned the gates to — for those rows payload and
// index never moved (they already read a zero-padded count as packs), while
// the gates' evidence and the publisher's unitQty/unitPrice change in the
// documented direction (disclosed in the PR).

import { describe, expect, it } from 'vite-plus/test'

import { computeUnitPrice, parseUnit } from '../../src/units/parse.js'
import { parseSizeTuple, sizeEvidenceOf, sizeForPayload } from '../../src/match/normalize.js'
import { rawSizeEvidenceOf } from '../../src/match/raw-size.js'

const PRICE = 12000

/** All emission-relevant surfaces of one spelling, exactly as the PR freezes them. */
interface Snapshot {
  /** Gates evidence (`sizeEvidenceOf` → `toMatchSize`). */
  gates: ReturnType<typeof sizeEvidenceOf>
  /** Payload size (`sizeForPayload`; undefined → null for deep equality). */
  payload: ReturnType<typeof sizeForPayload> | null
  /** Canonical index tuple (`parseSizeTuple`). */
  index: ReturnType<typeof parseSizeTuple>
  /** Publisher read (`parseUnit` over the unit field). */
  parseUnit: ReturnType<typeof parseUnit>
  /** `computeUnitPrice` at the fixed probe price. */
  unitPrice: number | null
  /** Raw third state (`rawSizeEvidenceOf`). */
  raw: ReturnType<typeof rawSizeEvidenceOf>
}

function snapshot(unit: string): Snapshot {
  const parsed = parseUnit(unit, '')
  return {
    gates: sizeEvidenceOf({ unit, name: '' }),
    payload: sizeForPayload(unit) ?? null,
    index: parseSizeTuple(unit),
    parseUnit: parsed,
    unitPrice: parsed ? computeUnitPrice(PRICE, parsed) : null,
    raw: rawSizeEvidenceOf({ unit, name: '' }),
  }
}

function nameSnapshot(name: string): {
  parseUnit: ReturnType<typeof parseUnit>
  gates: ReturnType<typeof sizeEvidenceOf>
  unitPrice: number | null
} {
  const parsed = parseUnit(null, name)
  return {
    parseUnit: parsed,
    gates: sizeEvidenceOf({ unit: null, name }),
    unitPrice: parsed ? computeUnitPrice(PRICE, parsed) : null,
  }
}

describe('emission parity — spellings unaffected by #145 (frozen at base daf60e9)', () => {
  it.each([
    // every live multipack spelling the data carries, unpadded
    {
      unit: '6 x 200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '6X200ML',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '6 x200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '2 X 1,5 L',
      gates: { value: 3000, type: 'volume', perPack: 1500, packCount: 2 },
      payload: { quantity: 1500, unit: 'ml', packCount: 2 },
      index: { type: 'volume', perPack: 1500, packCount: 2, min: null, max: null },
      parseUnit: { qty: 3000, unit: 'ml', perPack: 1500, packCount: 2 },
      unitPrice: 4000,
      raw: { unit: 'ml', perPack: 1500, packCount: 2 },
    },
    {
      unit: '24 x 330 ml',
      gates: { value: 7920, type: 'volume', perPack: 330, packCount: 24 },
      payload: { quantity: 330, unit: 'ml', packCount: 24 },
      index: { type: 'volume', perPack: 330, packCount: 24, min: null, max: null },
      parseUnit: { qty: 7920, unit: 'ml', perPack: 330, packCount: 24 },
      unitPrice: 1515,
      raw: { unit: 'ml', perPack: 330, packCount: 24 },
    },
    {
      unit: '5 x 71 g',
      gates: { value: 355, type: 'weight', perPack: 71, packCount: 5 },
      payload: { quantity: 71, unit: 'g', packCount: 5 },
      index: { type: 'weight', perPack: 71, packCount: 5, min: null, max: null },
      parseUnit: { qty: 355, unit: 'g', perPack: 71, packCount: 5 },
      unitPrice: 33803,
      raw: { unit: 'g', perPack: 71, packCount: 5 },
    },
    {
      unit: '6 x 38 g',
      gates: { value: 228, type: 'weight', perPack: 38, packCount: 6 },
      payload: { quantity: 38, unit: 'g', packCount: 6 },
      index: { type: 'weight', perPack: 38, packCount: 6, min: null, max: null },
      parseUnit: { qty: 228, unit: 'g', perPack: 38, packCount: 6 },
      unitPrice: 52632,
      raw: { unit: 'g', perPack: 38, packCount: 6 },
    },
    // `*` is outside the pack grammar on both sides — one plain pack
    {
      unit: '6*200 ml',
      gates: { value: 200, type: 'volume', perPack: 200, packCount: 1 },
      payload: { quantity: 200, unit: 'ml', packCount: 1 },
      index: { type: 'volume', perPack: 200, packCount: 1, min: null, max: null },
      parseUnit: { qty: 200, unit: 'ml' },
      unitPrice: 60000,
      raw: null,
    },
    // the #119 third state: the canonical scan flattens, the raw detector
    // carries the pack identity — unchanged by #145
    {
      unit: 'Pack 24 x 330 ml',
      gates: { value: 24, type: 'count', perPack: 24, packCount: 1 },
      payload: { quantity: 330, unit: 'ml', packCount: 24 },
      index: { type: 'volume', perPack: 330, packCount: 24, min: null, max: null },
      parseUnit: { qty: 24, unit: 'pcs' },
      unitPrice: 500,
      raw: { unit: 'ml', perPack: 330, packCount: 24 },
    },
    {
      unit: 'isi 6 x 200 ml',
      gates: { value: 6, type: 'count', perPack: 6, packCount: 1 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 6, unit: 'pcs' },
      unitPrice: 2000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    // plain sizes
    {
      unit: '1200 ml',
      gates: { value: 1200, type: 'volume', perPack: 1200, packCount: 1 },
      payload: { quantity: 1200, unit: 'ml', packCount: 1 },
      index: { type: 'volume', perPack: 1200, packCount: 1, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml' },
      unitPrice: 10000,
      raw: null,
    },
    {
      unit: '200 ml',
      gates: { value: 200, type: 'volume', perPack: 200, packCount: 1 },
      payload: { quantity: 200, unit: 'ml', packCount: 1 },
      index: { type: 'volume', perPack: 200, packCount: 1, min: null, max: null },
      parseUnit: { qty: 200, unit: 'ml' },
      unitPrice: 60000,
      raw: null,
    },
    {
      unit: '1.5 L',
      gates: { value: 1500, type: 'volume', perPack: 1500, packCount: 1 },
      payload: { quantity: 1500, unit: 'ml', packCount: 1 },
      index: { type: 'volume', perPack: 1500, packCount: 1, min: null, max: null },
      parseUnit: { qty: 1500, unit: 'ml' },
      unitPrice: 8000,
      raw: null,
    },
    {
      unit: '900-1000gram',
      gates: { value: 1000, type: 'weight', perPack: 1000, packCount: 1 },
      payload: { quantity: 1000, unit: 'g', packCount: 1 },
      index: { type: 'weight', perPack: 1000, packCount: 1, min: null, max: null },
      parseUnit: { qty: 1000, unit: 'g' },
      unitPrice: 12000,
      raw: null,
    },
    // the bare model-number guard is intact: "0562" is not a quantity. The
    // gates-vs-payload split this row shows (bare shape, opposite direction
    // of #145's x-shape) is pre-existing, disclosed in the PR, and untouched
    // by the fix — the payload only reads structured unit fields, and the one
    // live sample (CLARIS TRAVESSA) is name-borne, where the payload never
    // parses (§2.4).
    {
      unit: '0562 PCS',
      gates: { value: 1, type: 'count', perPack: 1, packCount: 1 },
      payload: { quantity: 562, unit: 'pcs', packCount: 1 },
      index: { type: 'count', perPack: 562, packCount: 1, min: null, max: null },
      parseUnit: { qty: 1, unit: 'pcs' },
      unitPrice: 12000,
      raw: null,
    },
    // refusal rows: no size anywhere (dimension ranges, sheet counts)
    {
      unit: '100X120CM',
      gates: null,
      payload: null,
      index: null,
      parseUnit: null,
      unitPrice: null,
      raw: null,
    },
    {
      unit: "2X200'S",
      gates: null,
      payload: null,
      index: null,
      parseUnit: null,
      unitPrice: null,
      raw: null,
    },
    // fractional / explicit-zero operands refuse on the payload side, as
    // before; unchanged by #145 (padding noise starts at a multi-digit count)
    {
      unit: '2.5 x 200 ml',
      gates: { value: 500, type: 'volume', perPack: 200, packCount: 2.5 },
      payload: null,
      index: { type: 'volume', perPack: 200, packCount: 2.5, min: null, max: null },
      parseUnit: { qty: 500, unit: 'ml', perPack: 200, packCount: 2.5 },
      unitPrice: 24000,
      raw: { unit: 'ml', perPack: 200, packCount: 2.5 },
    },
    {
      unit: '0 x 200 ml',
      gates: { value: 200, type: 'volume', perPack: 200, packCount: 1 },
      payload: null,
      index: { type: 'volume', perPack: 200, packCount: 0, min: null, max: null },
      parseUnit: { qty: 200, unit: 'ml' },
      unitPrice: 60000,
      raw: null,
    },
    // fraction notation: canonical parser scans "2 kg" past the fraction —
    // the payload/index-side hasFractionalSize guard still refuses
    {
      unit: '1/2 kg',
      gates: null,
      payload: null,
      index: { type: 'weight', perPack: 2000, packCount: 1, min: null, max: null },
      parseUnit: { qty: 2000, unit: 'g' },
      unitPrice: 6000,
      raw: null,
    },
  ])('$unit', (expected) => {
    expect(snapshot(expected.unit)).toEqual({
      gates: expected.gates,
      payload: expected.payload,
      index: expected.index,
      parseUnit: expected.parseUnit,
      unitPrice: expected.unitPrice,
      raw: expected.raw,
    })
  })

  it.each([
    {
      name: 'INDOMIE GORENG 5 X 85 G',
      parseUnit: { qty: 425, unit: 'g', perPack: 85, packCount: 5 },
      gates: { value: 425, type: 'weight', perPack: 85, packCount: 5 },
      unitPrice: 28235,
    },
    {
      name: 'CLARIS TRAVESSA 0562 PCS LARGE, FOODSAVER SQ 2728 ASSORTED PCS',
      parseUnit: { qty: 1, unit: 'pcs' },
      gates: { value: 1, type: 'count', perPack: 1, packCount: 1 },
      unitPrice: 12000,
    },
    {
      name: 'SUPER 02 AIR MINUM DENGAN OKSIGEN BTL 385ML',
      parseUnit: { qty: 385, unit: 'ml' },
      gates: { value: 385, type: 'volume', perPack: 385, packCount: 1 },
      unitPrice: 31169,
    },
  ])('$name', (expected) => {
    expect(nameSnapshot(expected.name)).toEqual({
      parseUnit: expected.parseUnit,
      gates: expected.gates,
      unitPrice: expected.unitPrice,
    })
  })
})

describe('emission parity — zero-padded pack counts agree across all consumers (#145)', () => {
  // The base readings these rows replaced (disclosed emission change):
  //   gates:  {value: 200, type: 'volume', perPack: 200, packCount: 1}
  //   parseUnit: {qty: 200, unit: 'ml'}  → unitPrice 60000 at 12000
  //   raw:    null
  //   (payload and index were ALREADY the values pinned below — the fix made
  //   the gates agree with them, it did not move them)
  // For "6 x 0200 ml" the base gates evidence was worse: the dropped x shape
  // fell to the bare-"ml" rescue — {value: 1, perPack: 1, packCount: 1}.
  it.each([
    {
      unit: '06 x 200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '06X200ML',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '06 x200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    {
      unit: '006 x 200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
    // a zero-padded SECOND operand is the same padding noise
    {
      unit: '6 x 0200 ml',
      gates: { value: 1200, type: 'volume', perPack: 200, packCount: 6 },
      payload: { quantity: 200, unit: 'ml', packCount: 6 },
      index: { type: 'volume', perPack: 200, packCount: 6, min: null, max: null },
      parseUnit: { qty: 1200, unit: 'ml', perPack: 200, packCount: 6 },
      unitPrice: 10000,
      raw: { unit: 'ml', perPack: 200, packCount: 6 },
    },
  ])('$unit', (expected) => {
    const snap = snapshot(expected.unit)
    expect(snap).toEqual({
      gates: expected.gates,
      payload: expected.payload,
      index: expected.index,
      parseUnit: expected.parseUnit,
      unitPrice: expected.unitPrice,
      raw: expected.raw,
    })

    // the one-size-identity invariant, asserted per row: gates evidence ==
    // index tuple == payload size, in the §6.4 shape
    expect(snap.gates).not.toBeNull()
    expect(snap.payload).not.toBeNull()
    expect(snap.index).not.toBeNull()
    expect(snap.gates!.perPack).toBe(snap.payload!.quantity)
    expect(snap.gates!.packCount).toBe(snap.payload!.packCount)
    expect(snap.index!.packCount).toBe(snap.payload!.packCount)
    expect(snap.index!.perPack).toBe(snap.payload!.quantity)
  })

  it('reads a zero-padded name-borne multipack like its unpadded twin', () => {
    // Base: {qty: 85, unit: 'g'} (no pack fields) → gates {85 g, packCount 1},
    // unitPrice 141176 at 12000. The twin "5 X 85 G" always read 5 × 85.
    const snap = nameSnapshot('INDOMIE GORENG 06 X 85 G')
    expect(snap).toEqual({
      parseUnit: { qty: 510, unit: 'g', perPack: 85, packCount: 6 },
      gates: { value: 510, type: 'weight', perPack: 85, packCount: 6 },
      unitPrice: 23529,
    })
    expect(snap.gates!.packCount).toBe(6)
  })
})
