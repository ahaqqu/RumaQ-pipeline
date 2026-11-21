// Issue #204 prototype — coordinate-based item→price binding for the LOTTE
// /promosi catalog PDFs (www.lottemart.co.id, "Solusi Belanja" grosir
// editions). This is the PURE half of the probe: it works on plain coordinate
// arrays (whatever produced them), with no pdfjs-dist import and no I/O, so
// the clusterer/binder is unit-testable against synthetic fixtures without
// committing any PDF. The pdfjs half that feeds it lives in
// groceries/scraper/scripts/lotte-catalog-probe.ts (dev-only, NOT wired into
// any store plugin or pipeline path).
//
// Layout facts the rules below encode (probed 2026-11-21, PDF media/2304
// 8-page JABODETABEK grosir edition + media/2327 SBS mart edition, see #204):
// - y grows UP from the page bottom (pdf.js baseline transform f); x from the
//   left. A page is a grid of promo cards; a card = NAME block on top
//   (1-6 lines, Δy ≈ 7-14), optional qualifier chips (pack size "12 pcs",
//   "BELI N", "DAPAT N produk", "SPECIAL PRICE"), then the PRICE block
//   (~40-160pt below the name block's last line), then optional
//   "*Jatuhnya : RpX/pc" breakdown and "Luar <region> : RpY/unit" exception
//   footnotes. Some cards print a SECOND product line below the price block
//   sharing its prices (multi-product card).
// - Text is emitted twice per glyph run (fill + stroke) → exact duplicates;
//   dedupe first.
// - Price grammar per price line: optional "Rp" fragment (floats ≤9pt above
//   its amount's baseline), optional /unit token ("/pc", "/pak", "/karton",
//   "/jerigen", "/renceng", "/banded", "/2 produk"), the amount in
//   dot-thousands ("12.200"), plus in-line badges: "BELI N" tier chips
//   (staggered ≤9pt), "NON MEMBER" stacked badge (member cards),
//   "HARGA MULAI" stacked badge (from-price cards).
// - Two font tiers carry the semantics: the SMALL amount (fs ≈ 10) is the
//   upper reference price (struck regular / non-member / BELI-1 base); the
//   LARGE amount (fs ≈ 18) is the emphasized offer below it. Jatuhnya lines
//   and unit tokens print at fs 4-6.
// - Amounts occasionally kern-split into adjacent fragments ("2"+"0"+".800"
//   on the SBS edition) — merged back before classification.

/** One positioned text fragment (a pdf.js getTextContent item, simplified). */
export interface CatalogToken {
  str: string
  /** Left edge (transform e), page points. */
  x: number
  /** Baseline (transform f), page points from the bottom. */
  y: number
  /** Advance width, page points. */
  width: number
  /** Font size (hypot of the transform's scale components). */
  fontSize: number
}

/** Token classes the binder cares about. */
export type TokenKind = 'amount' | 'unit' | 'currency' | 'badge' | 'packunit' | 'name'

/** One price line inside a card's price block. */
export interface PricePoint {
  amount: number
  /** Printed unit with its slash ("/pc", "/karton", "/2 produk"); null when unpaired. */
  unit: string | null
  fontSize: number
  /** Baseline of the price line (page points from the bottom). */
  y: number
  /** 'base' = upper small reference price; 'offer' = lower large emphasized price. */
  kind: 'base' | 'offer'
  /** "BELI N" tier quantity when the line carries a BELI chip. */
  beliQty: number | null
  /** NON/MEMBER badge present (member-price context). */
  memberBadge: boolean
  /** HARGA MULAI badge present (from-price context). */
  hargaMulai: boolean
  /** DAPAT N produk multi-buy context (or a unit that embeds a quantity). */
  multiBuy: boolean
}

/** The per-unit breakdown line ("*Jatuhnya : Rp6.325/pc"). */
export interface Jatuhnya {
  amount: number
  unit: string
}

/** One bound promo card. */
export interface CatalogCell {
  /** Name lines joined with " / " (top line first). */
  name: string
  /** Second+ product lines printed BELOW the price block (multi-product cards). */
  sharedNames: string[]
  /** Left edge of the name block (the column anchor). */
  nameX: number
  /** Top (max y) baseline of the name block. */
  nameTopY: number
  /** Price lines, largest-font (offer) first. */
  prices: PricePoint[]
  jatuhnya: Jatuhnya | null
  /** Pack-size chip between name and price ("12 pcs", "40 pcs", "12 renceng"). */
  packSize: { qty: number; unit: string } | null
  /** Region/member-city exception footnotes ("Luar JABOTABEK-Karawang : Rp77.900/pak"). */
  regionNotes: string[]
  /**
   * A NON/MEMBER badge bound to this card WITHOUT touching a price run
   * (issue #204 checklist item (b)): decorative Point-SPECIAL-PRICE art, or
   * a badge whose stitch into the price line missed. The cell is a member
   * card iff ANY price run carries `memberBadge` OR this marker stands — the
   * row mapper's cell-level inference reads both, so a detached badge can
   * never downgrade a member card to a plain promo (whose offer, the member
   * price, would then publish as the shelf `price`).
   */
  memberMarker: boolean
  confidence: 'high' | 'medium' | 'low'
  /** Which rule produced the binding — the CONFIDENCE basis the probe reports. */
  bindingBasis: string
}

export interface ParsedPage {
  cells: CatalogCell[]
  /** Price lines that found no name block above them (binding failures). */
  unboundPrices: { text: string; x: number; y: number }[]
  /** Name blocks that bound no price and could not merge as a shared name. */
  orphanNames: string[]
  warnings: string[]
}

// ---- thresholds (page points, derived from the two probed editions) ----
const LINE_TOL = 2.5 // tokens on ONE visual line share the baseline (observed jitter ≈ 0)
const STITCH_DOWN = 10 // "Rp"/badge fragments float ≤8.5 above the line they belong to — attach DOWN
const CHIP_HOP = 16 // stacked chip lines hop ≤14pt ("12" over "renceng" is 13.2); price lines sit ≥18 apart
const RUN_GAP = 8 // intra-run gaps ≤ ~5 (price→BELI chip, name words); card gaps ≥9.6
const NAME_LINE_TOL = 14 // name lines within a block Δy ≤ 12; separate cards ≥ 40 apart
const NAME_CONT_GAP = 30 // a '-'-prefixed feature line attaches within this gap of the block's last line
const LEFT_EDGE_TOL = 25 // price run's left edge vs name block's left edge
const SHARED_NAME_WINDOW = 30 // name-below-price merge window (multi-product cards)
const BIND_WINDOW = 200 // sanity: a price further than this from its name is suspect
const UNIT_EDGE_GAP = 10 // unit token sits ≤ ~1pt from its amount's edge (either side)
const REGION_CONT_WINDOW = 12 // a "Luar <region> :" label's amount line follows within this gap

const BADGE_WORDS = new Set([
  'BELI',
  'DAPAT',
  'HARGA',
  'Harga',
  'MULAI',
  'MEMBER',
  'NON',
  'NEW',
  'SPECIAL',
  'PRICE',
  'GRATIS',
  'HEMAT',
  'LEBIH',
  'Luar',
  'Periode',
  'produk',
  'Produk',
])
const PACK_UNIT_WORDS = new Set(['pcs', 'renceng', 'pack', 'btl'])
const AMOUNT_RE = /^\d{1,3}(?:\.\d{3})+$/
const UNIT_RE = /^\/\S{1,11}$|^\/\d[^\s/]{0,10}(?:\s\S{1,6})?$/

function classifyToken(str: string): TokenKind {
  if (AMOUNT_RE.test(str)) return 'amount'
  if (str === 'Rp') return 'currency'
  if (/^Rp\d/.test(str)) return 'amount' // "Rp4.100" jatuhnya fragment
  if (UNIT_RE.test(str)) return 'unit'
  if (str === '%' || /^\d{1,3}%$/.test(str)) return 'badge' // "40" + "%" promo stamps
  if (
    BADGE_WORDS.has(str) ||
    /^Luar\b/.test(str) || // "Luar JABOTABEK-Karawang :" prints as ONE item
    /^Harga\b/.test(str) ||
    str.startsWith('*Jatuhnya') ||
    str.startsWith('*Harga')
  ) {
    return 'badge'
  }
  if (PACK_UNIT_WORDS.has(str.toLowerCase())) return 'packunit'
  if (/^\d{1,3}$/.test(str)) return 'packunit' // chip / BELI quantity digits
  return 'name'
}

/** pdf.js emits fill+stroke runs twice; drop exact duplicates and empties. */
export function dedupeTokens(tokens: CatalogToken[]): CatalogToken[] {
  const seen = new Set<string>()
  const out: CatalogToken[] = []
  for (const t of tokens) {
    if (!t.str || !t.str.trim()) continue
    if (!Number.isFinite(t.x) || !Number.isFinite(t.y) || !Number.isFinite(t.width)) continue
    const key = `${t.str}|${t.x.toFixed(1)}|${t.y.toFixed(1)}|${t.width.toFixed(1)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/**
 * Repair kerning-split amounts: a maximal run of adjacent same-baseline
 * digit/dot fragments (gap ≤3pt) whose FULL concatenation parses as a
 * dot-thousands amount merges into one token ("2"+"0"+".800" → "20.800").
 * Partial concats that don't parse ("2"+"0" → "20") keep collecting to the
 * right, so only genuine amounts fuse and word/BELI fragments never do.
 */
function mergeSplitAmounts(tokens: CatalogToken[]): CatalogToken[] {
  const sorted = [...tokens].sort((a, b) => b.y - a.y || a.x - b.x)
  const out: CatalogToken[] = []
  let i = 0
  while (i < sorted.length) {
    const cur = sorted[i]
    if (/^[\d.]+$/.test(cur.str)) {
      let j = i + 1
      let acc = cur.str
      let end = cur.x + cur.width
      let merged: CatalogToken | null = null
      let lastValid = i + 1
      while (j < sorted.length) {
        const nxt = sorted[j]
        if (Math.abs(nxt.y - cur.y) > 2) break
        const gap = nxt.x - end
        if (gap < -1 || gap > 3) break
        if (!/^[\d.]+$/.test(nxt.str)) break
        acc = acc + nxt.str
        end = nxt.x + nxt.width
        if (AMOUNT_RE.test(acc)) {
          merged = {
            str: acc,
            x: cur.x,
            y: cur.y,
            width: end - cur.x,
            fontSize: Math.max(cur.fontSize, nxt.fontSize),
          }
          lastValid = j + 1
        }
        j++
      }
      if (merged) {
        out.push(merged)
        // consume only up to the last fragment that still parsed; trailing
        // fragments that broke the parse stay in the stream
        i = lastValid
        continue
      }
    }
    out.push(cur)
    i++
  }
  return out
}

/** A same-baseline, x-contiguous cluster of tokens (one visual line segment). */
interface Run {
  tokens: CatalogToken[]
  kinds: TokenKind[]
  /** Topmost baseline in the run (stitched fragments can float a few pt). */
  y: number
  minX: number
  maxX: number
}

/**
 * Build visual lines (tokens share the baseline within LINE_TOL), then group
 * the floating auxiliary fragments that belong to something below them:
 * "Rp" and single badge words sit ≤8.5pt ABOVE their price line, and pack
 * chips stack vertically ("12" over "renceng", hops up to ~14pt). Two passes:
 * 1. chip-chain: vertically chain aux-only lines (badge/currency/packunit, no
 *    name, no amount) whose x-ranges overlap, hop ≤16 — a chain never crosses
 *    a price/name line and stops at region labels, so it cannot snowball.
 * 2. single-hop stitch: each remaining aux-only line attaches DOWN into the
 *    nearest line within 10pt (the attachment direction is always downward —
 *    "Rp" floats above its amount, badge words above their chip/price).
 *    Targets that received a stitch are closed, so badge stacks cannot chain
 *    down through a card's whole price block.
 */
function buildLines(tokens: CatalogToken[]): Run[] {
  const sorted = [...tokens].sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: { tokens: CatalogToken[]; top: number; bottom: number; origTop: number }[] = []
  for (const t of sorted) {
    const last = lines[lines.length - 1]
    if (last && last.top - t.y <= LINE_TOL) last.tokens.push(t)
    else lines.push({ tokens: [t], top: t.y, bottom: t.y, origTop: t.y })
  }
  for (const l of lines) {
    l.top = Math.max(...l.tokens.map((t) => t.y))
    l.bottom = Math.min(...l.tokens.map((t) => t.y))
    l.tokens.sort((a, b) => a.x - b.x)
  }
  // Region labels ("Luar … :", "*Harga …") are badge-only but must neither
  // chain nor stitch into the amount line below — the note text would scramble
  const isRegionLabelToken = (t: CatalogToken) => /^Luar\b|^(\*?)Harga\b/.test(t.str)
  // chain membership: badges and pack-unit fragments only — a floating "Rp"
  // belongs to the price line DIRECTLY below it (the stitch pass attaches it)
  // and must never chain a badge stack down across a price line
  const isChainMember = (l: { tokens: CatalogToken[] }) =>
    l.tokens.every((t) => {
      if (isRegionLabelToken(t)) return false
      const k = classifyToken(t.str)
      return k === 'badge' || k === 'packunit'
    })
  // stitch sources additionally include floating "Rp" fragments
  const isAuxOnly = (l: { tokens: CatalogToken[] }) =>
    l.tokens.every((t) => {
      if (isRegionLabelToken(t)) return false
      const k = classifyToken(t.str)
      return k === 'badge' || k === 'currency' || k === 'packunit'
    })
  const hasNonName = (l: { tokens: CatalogToken[] }) =>
    l.tokens.some((t) => classifyToken(t.str) !== 'name')
  const xGap = (a: { tokens: CatalogToken[] }, b: { tokens: CatalogToken[] }) => {
    const aMin = Math.min(...a.tokens.map((t) => t.x))
    const aMax = Math.max(...a.tokens.map((t) => t.x + t.width))
    const bMin = Math.min(...b.tokens.map((t) => t.x))
    const bMax = Math.max(...b.tokens.map((t) => t.x + t.width))
    return Math.max(bMin - aMax, aMin - bMax)
  }
  const normalize = (l: { tokens: CatalogToken[]; top: number; bottom: number }) => {
    const top = Math.max(...l.tokens.map((t) => t.y))
    const bottom = Math.min(...l.tokens.map((t) => t.y))
    l.tokens.sort((a, b) => a.x - b.x)
    return { top, bottom }
  }
  // pass 1 — chip chains: merge vertically-coherent aux-only line stacks. The
  // hop test runs against the ACCUMULATED head's x-range: a chip can chain
  // onto a head that also carries badges of neighbouring columns, as long as
  // its own x-range overlaps. The FIRST non-aux line (a price line, a name
  // line, a region label) ends the chain — a chain can never cross one, so it
  // cannot snowball into a card's price block.
  const absorbed = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    if (absorbed.has(i) || !isChainMember(lines[i])) continue
    for (let j = i + 1; j < lines.length; j++) {
      if (absorbed.has(j)) continue
      if (!isChainMember(lines[j])) break
      const dy = lines[i].bottom - lines[j].top
      if (dy <= 0) continue
      if (dy > CHIP_HOP) break
      if (xGap(lines[i], lines[j]) > RUN_GAP) continue
      lines[i].tokens.push(...lines[j].tokens)
      absorbed.add(j)
      Object.assign(lines[i], normalize(lines[i]))
    }
  }
  // pass 2 — single-hop stitch of the remaining aux-only lines. A COMPLETED
  // chip (pack-unit word + its quantity digit) never stitches — its chain is
  // already whole, and a wide multi-column chain head would x-overlap-match
  // foreign columns and snowball into their price lines. Targets may receive
  // several sources ("Rp" and a "BELI" chip can both float above one price
  // line). An aux-only TARGET can exist: a lone "Rp" line is deliberately
  // outside the chip chains (chain membership is badge/pack-unit only, so an
  // Rp float never fuses with a badge stack) — and when it receives a stitch
  // it re-scans as a source later in this pass, carrying its badge one more
  // hop down into its price line (badge → Rp → price; the end state is the
  // badge on the price line it belongs to). Termination is structural, not
  // target-closure: merges only move tokens downward (a target always sits
  // below its source in y-order), each line scans as a source exactly once
  // and drops itself after its single stitch, and completed chips / non-aux
  // lines never scan as sources — no upward bounce, no loop.
  const isCompleteChip = (l: { tokens: CatalogToken[] }) =>
    l.tokens.some((t) => PACK_UNIT_WORDS.has(t.str.toLowerCase())) &&
    l.tokens.some((t) => /^\d{1,3}$/.test(t.str))
  const drop = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    if (drop.has(i) || absorbed.has(i) || !isAuxOnly(lines[i]) || isCompleteChip(lines[i])) continue
    for (let j = i + 1; j < lines.length; j++) {
      if (drop.has(j) || absorbed.has(j)) continue // absorbed lines are ghosts
      const dy = lines[i].bottom - lines[j].origTop
      if (dy <= 0) continue
      if (dy > STITCH_DOWN) break
      if (xGap(lines[i], lines[j]) > RUN_GAP) continue
      if (!hasNonName(lines[j])) continue
      lines[j].tokens.push(...lines[i].tokens)
      Object.assign(lines[j], normalize(lines[j]))
      drop.add(i)
      break
    }
  }
  return lines
    .filter((_, i) => !drop.has(i) && !absorbed.has(i))
    .map((l) => ({
      tokens: l.tokens,
      kinds: l.tokens.map((t) => classifyToken(t.str)),
      y: l.top,
      minX: Math.min(...l.tokens.map((t) => t.x)),
      maxX: Math.max(...l.tokens.map((t) => t.x + t.width)),
    }))
}

function splitRuns(lines: Run[]): Run[] {
  // a line whose tokens span multiple cards (same baseline, different columns)
  // splits at large x-gaps
  const runs: Run[] = []
  for (const line of lines) {
    let cur: CatalogToken[] = []
    let end = -Infinity
    const flush = () => {
      if (!cur.length) return
      runs.push({
        tokens: cur,
        kinds: cur.map((t) => classifyToken(t.str)),
        y: Math.max(...cur.map((t) => t.y)),
        minX: Math.min(...cur.map((t) => t.x)),
        maxX: Math.max(...cur.map((t) => t.x + t.width)),
      })
      cur = []
      end = -Infinity
    }
    for (const t of line.tokens) {
      if (cur.length && t.x - end > RUN_GAP) flush()
      cur.push(t)
      end = Math.max(end, t.x + t.width)
    }
    flush()
  }
  return runs
}

/** Collapse a run's tokens into display text (word spaces at >1pt gaps). */
function runText(run: Run): string {
  let text = ''
  let end = -Infinity
  for (const t of run.tokens) {
    if (text && t.x - end > 1) text += ' '
    text += t.str
    end = t.x + t.width
  }
  return text
}

interface NameLine {
  text: string
  minX: number
  maxX: number
  topY: number
}

interface NameBlock {
  lines: NameLine[]
  minX: number
  maxX: number
  topY: number
  bottomY: number
}

function isNameRun(run: Run): boolean {
  // footnote/annotation runs mix name tokens with badges or amounts
  // ("Luar JABOTABEK-Karawang : Rp77.900/pak", "*Hanya tersedia di …") —
  // they must never become name blocks
  return run.kinds.includes('name') && !run.kinds.includes('amount') && !run.kinds.includes('badge')
}

function buildNameBlocks(runs: Run[]): NameBlock[] {
  const blocks: NameBlock[] = []
  for (const run of runs) {
    if (!isNameRun(run)) continue
    const line: NameLine = { text: runText(run), minX: run.minX, maxX: run.maxX, topY: run.y }
    // a new line of the same card: sits ≤14pt under the block's LAST line and
    // horizontally overlaps it (side-by-side cards never overlap in x)
    const target = blocks.find((b) => {
      const dy = b.bottomY - line.topY
      return dy >= 0 && dy <= NAME_LINE_TOL && line.minX <= b.maxX + 5 && line.maxX >= b.minX - 5
    })
    if (target) {
      target.lines.push(line)
      target.minX = Math.min(target.minX, line.minX)
      target.maxX = Math.max(target.maxX, line.maxX)
      target.bottomY = line.topY
      continue
    }
    // '-'-prefixed line = feature-list continuation of the card above
    if (line.text.startsWith('-')) {
      const cont = blocks.find((b) => {
        const dy = b.bottomY - line.topY
        return dy > 0 && dy <= NAME_CONT_GAP && line.minX <= b.maxX + 40 && line.maxX >= b.minX - 5
      })
      if (cont) {
        cont.lines.push(line)
        cont.bottomY = line.topY
        cont.maxX = Math.max(cont.maxX, line.maxX)
        continue
      }
    }
    blocks.push({
      lines: [line],
      minX: line.minX,
      maxX: line.maxX,
      topY: line.topY,
      bottomY: line.topY,
    })
  }
  return blocks
}

/** All name lines, grouped per card. */
function parsePriceRun(run: Run): PricePoint[] {
  const amounts = run.tokens.filter((t) => classifyToken(t.str) === 'amount')
  const units = run.tokens.filter((t) => classifyToken(t.str) === 'unit')
  const beliQty = (() => {
    const beli = run.tokens.findIndex((t) => t.str === 'BELI')
    if (beli === -1) return null
    for (let i = beli + 1; i < run.tokens.length; i++) {
      const t = run.tokens[i]
      const kind = classifyToken(t.str)
      if (kind === 'packunit' && /^\d{1,3}$/.test(t.str)) return Number(t.str)
      if (kind === 'badge' || kind === 'packunit') continue // "BELI 1 PAK"-style stagger
      break // a name/currency/amount token ends the chip
    }
    return null
  })()
  const memberBadge = run.tokens.some((t) => t.str === 'NON' || t.str === 'MEMBER')
  const hargaMulai = run.tokens.some((t) => t.str === 'HARGA' || t.str === 'MULAI')
  const multiBuy =
    run.tokens.some((t) => t.str === 'DAPAT') || units.some((u) => /^\/\d{1,2}\s/.test(u.str))
  return amounts.map((a) => {
    // the unit sits flush against the amount's edge ("/pc 12.200"); pair by
    // edge gap, either side (SBS prints "Rp 31.500" with the unit right of it)
    let unit: string | null = null
    let best = Infinity
    for (const u of units) {
      const leftGap = Math.abs(u.x + u.width - a.x)
      const rightGap = Math.abs(a.x + a.width - u.x)
      const d = Math.min(leftGap, rightGap)
      if (d < best) {
        best = d
        unit = u.str
      }
    }
    if (best > UNIT_EDGE_GAP) unit = null
    return {
      amount: Number(a.str.replace(/^Rp/, '').replace(/\./g, '')),
      unit,
      fontSize: a.fontSize,
      y: a.y,
      kind: 'offer', // finalized per-cell by relative font size (assignPriceKinds)
      beliQty,
      memberBadge,
      hargaMulai,
      multiBuy,
    }
  })
}

function parseJatuhnya(run: Run): Jatuhnya | null {
  const start = run.tokens.findIndex((t) => t.str.startsWith('*Jatuhnya') || t.str === 'Jatuhnya')
  if (start === -1) return null
  const unitTok = run.tokens.find((t) => classifyToken(t.str) === 'unit')
  const joined = run.tokens
    .slice(start + 1)
    .map((t) => t.str)
    .join('')
  const m = joined.match(/Rp\s*(\d{1,3}(?:\.\d{3})*)/)
  if (!m || !unitTok) return null
  return { amount: Number(m[1].replace(/\./g, '')), unit: unitTok.str }
}

/**
 * Bind a price/annotation run to the nearest name block ABOVE it in the same
 * column. Column membership = left-edge alignment (cards are left-aligned to
 * their price block) OR x-range overlap (right-aligned tier prices, indented
 * variants); among the candidates the vertically NEAREST block wins, so page
 * furniture above a card (headers, banners) cannot out-rank the card itself.
 * Left-edge matches report 'high', overlap-only 'medium'.
 */
function bindRun(
  run: Run,
  blocks: NameBlock[]
): { block: NameBlock | null; confidence: 'high' | 'medium' | 'low'; basis: string } {
  const above = blocks.filter((b) => b.bottomY > run.y)
  if (!above.length) return { block: null, confidence: 'low', basis: 'no name block above' }
  let best: { block: NameBlock; dy: number; leftEdge: boolean } | null = null
  for (const b of above) {
    const leftEdge = Math.abs(b.minX - run.minX) <= LEFT_EDGE_TOL
    const overlap = run.minX >= b.minX - 10 && run.minX <= b.maxX + 10
    if (!leftEdge && !overlap) continue
    const dy = b.bottomY - run.y
    if (!best || dy < best.dy || (dy === best.dy && leftEdge && !best.leftEdge)) {
      best = { block: b, dy, leftEdge }
    }
  }
  if (!best) return { block: null, confidence: 'low', basis: 'no column match' }
  if (best.dy > BIND_WINDOW) {
    return {
      block: best.block,
      confidence: 'low',
      basis: `column match but ${Math.round(best.dy)}pt above`,
    }
  }
  if (best.leftEdge) {
    return {
      block: best.block,
      confidence: 'high',
      basis: `same-column left edge (Δx=${Math.round(Math.abs(best.block.minX - run.minX))}pt, Δy=${Math.round(best.dy)}pt)`,
    }
  }
  return {
    block: best.block,
    confidence: 'medium',
    basis: `x-range overlap fallback (block ${Math.round(best.block.minX)}-${Math.round(best.block.maxX)}, run @${Math.round(run.minX)}, Δy=${Math.round(best.dy)}pt)`,
  }
}

/**
 * Font-size comparison epsilon (issue #204 checklist C2): pdf.js fontSize is
 * `Math.hypot` of the transform's scale components, so two tiers printed at
 * the same nominal size can arrive e.g. 17.999999 vs 18.000001 — exact float
 * equality would split them into offer/base by drift, not by print. Both the
 * max collection and the tie warning compare within this epsilon.
 */
const FONT_SIZE_EPSILON = 0.01

/**
 * Relative big/small resolution: the LARGEST-font amount in a card is the
 * emphasized offer; smaller ones are reference prices. Ties (the SIIP
 * 400.900/392.900 pair prints both at fs 18) fall to visual order — the
 * lower line wins the offer slot, the upper stays the reference — and raise
 * a warning.
 */
function assignPriceKinds(cell: CatalogCell, warnings: string[]): void {
  if (!cell.prices.length) return
  const maxFs = Math.max(...cell.prices.map((p) => p.fontSize))
  const isMax = (p: PricePoint) => maxFs - p.fontSize <= FONT_SIZE_EPSILON
  const offers = cell.prices.filter(isMax)
  if (offers.length > 1) {
    warnings.push(
      `card "${cell.name.slice(0, 60)}" has two same-size prices — kind order is guesswork`
    )
    const offer = offers.reduce((a, b) => (a.y < b.y ? a : b))
    for (const p of cell.prices) p.kind = p === offer ? 'offer' : 'base'
    return
  }
  for (const p of cell.prices) p.kind = isMax(p) ? 'offer' : 'base'
}

/**
 * The one pure entry point: positioned tokens of ONE PDF page in, bound promo
 * cards out. Throws nothing; every ambiguity surfaces as warnings/confidence.
 */
export function parseCatalogPage(rawTokens: CatalogToken[]): ParsedPage {
  const tokens = mergeSplitAmounts(dedupeTokens(rawTokens))
  const lines = buildLines(tokens)
  const runs = splitRuns(lines)
  const blocks = buildNameBlocks(runs)

  interface Cell extends CatalogCell {
    /** Lowest price-line baseline (for the name-below-price merge). */
    priceBottomY: number | null
  }
  const cellByBlock = new Map<NameBlock, Cell>()
  const boundBlocks = new Set<NameBlock>()
  const unboundPrices: ParsedPage['unboundPrices'] = []
  const warnings: string[] = []

  const getCell = (block: NameBlock, confidence: Cell['confidence'], basis: string): Cell => {
    const existing = cellByBlock.get(block)
    if (existing) {
      // keep the WORST confidence across a card's runs
      const rank = { high: 0, medium: 1, low: 2 } as const
      if (rank[confidence] > rank[existing.confidence]) {
        existing.confidence = confidence
        existing.bindingBasis = basis
      }
      return existing
    }
    const cell: Cell = {
      name: block.lines.map((l) => l.text).join(' / '),
      sharedNames: [],
      nameX: block.minX,
      nameTopY: block.topY,
      prices: [],
      jatuhnya: null,
      packSize: null,
      regionNotes: [],
      memberMarker: false,
      confidence,
      bindingBasis: basis,
      priceBottomY: null,
    }
    cellByBlock.set(block, cell)
    return cell
  }

  let pendingRegion: { cell: Cell; text: string; y: number; x: number } | null = null
  const consumed = new Set<Run>()
  for (const run of runs) {
    if (isNameRun(run)) {
      pendingRegion = null
      continue
    }
    const hasAmount = run.kinds.includes('amount')
    const hasCurrency = run.kinds.includes('currency')
    const isJatuhnya = run.tokens.some((t) => t.str.startsWith('*Jatuhnya') || t.str === 'Jatuhnya')
    const first = run.tokens[0]?.str ?? ''
    // region-exception notes: "Luar <region> : Rp…/unit" (label and amount on
    // one line or one line apart), "*Harga <region>", "Harga Pulau Jawa"
    const isRegionNote = run.tokens.some((t) => /^Luar\b|^(\*?)Harga\b/.test(t.str))
    // member-city exceptions: "Member Medan : Rp18.800/pc" (one printed item,
    // colon after the city; card-member prices never carry a colon)
    const isCityNote = /^Member\b/.test(first) && first.includes(':')
    const isPackChip =
      !hasAmount && !isJatuhnya && !isRegionNote && run.tokens.some((t) => /^\d{1,3}$/.test(t.str))

    // a region label's amount line ("Rp49.900/100 g" under "Luar … :")
    // follows within REGION_CONT_WINDOW in the same column — it completes the
    // bare label, replacing it in the note list
    if (
      pendingRegion &&
      hasAmount &&
      !isRegionNote &&
      !isCityNote &&
      pendingRegion.y - run.y > 0 &&
      pendingRegion.y - run.y <= REGION_CONT_WINDOW &&
      Math.abs(pendingRegion.x - run.minX) <= LEFT_EDGE_TOL
    ) {
      const combined = `${pendingRegion.text} ${runText(run)}`
      const idx = pendingRegion.cell.regionNotes.indexOf(pendingRegion.text)
      if (idx >= 0) pendingRegion.cell.regionNotes[idx] = combined
      else pendingRegion.cell.regionNotes.push(combined)
      pendingRegion = null
      consumed.add(run)
      continue
    }
    if (!isJatuhnya && !isRegionNote && !isCityNote) pendingRegion = null

    if (!hasAmount && !isJatuhnya && !isRegionNote && !isCityNote && !isPackChip) {
      // Issue #204 checklist item (b): a NON/MEMBER line that reached the
      // decorative-skip path is a DETACHED member badge — decorative
      // Point-SPECIAL-PRICE art or a badge whose stitch into its price line
      // missed. Bind it to its nearest name block and mark the cell, so the
      // row mapper's cell-level inference still classifies the card as a
      // member card (a plain-promo misread would publish the member price as
      // the shelf `price`). City notes ("Member Medan : …") never reach this
      // path; the standalone member words appear only in the member grammar.
      if (run.tokens.some((t) => t.str === 'NON' || t.str === 'MEMBER')) {
        const { block, confidence, basis } = bindRun(run, blocks)
        if (block) {
          boundBlocks.add(block)
          getCell(block, confidence, basis).memberMarker = true
        }
      }
      continue // decorative badge runs
    }

    const { block, confidence, basis } = bindRun(run, blocks)
    if (!block) {
      if (hasAmount) unboundPrices.push({ text: runText(run), x: run.minX, y: run.y })
      continue
    }
    boundBlocks.add(block)
    const cell = getCell(block, confidence, basis)

    // NOTE dispatch order: jatuhnya/region/city-note runs CONTAIN amounts
    // ("Rp4.100", "Rp77.900/pak", "Rp18.800/pc") and must be classified
    // before the generic price path.
    if (isJatuhnya) {
      const j = parseJatuhnya(run)
      if (j && !cell.jatuhnya) cell.jatuhnya = j
      else if (!j)
        warnings.push(`unparsable jatuhnya line at y=${run.y.toFixed(1)}: "${runText(run)}"`)
    } else if (isRegionNote) {
      const note = runText(run)
      if (!cell.regionNotes.includes(note)) cell.regionNotes.push(note)
      // a bare label ("Luar … :" with no amount) awaits its amount line below
      if (!hasAmount) pendingRegion = { cell, text: note, y: run.y, x: run.minX }
    } else if (isCityNote) {
      const note = runText(run)
      if (!cell.regionNotes.includes(note)) cell.regionNotes.push(note)
    } else if (hasAmount) {
      const stray = !run.kinds.includes('unit') && !hasCurrency
      if (stray) {
        // banner/furniture numbers ("KUOTA 1.350") — not prices
        unboundPrices.push({ text: runText(run), x: run.minX, y: run.y })
        warnings.push(
          `stray amount without unit/currency near y=${run.y.toFixed(1)}: "${runText(run)}"`
        )
        continue
      }
      // Issue #204 checklist C3: `beliQty` pairs a BELI chip with amounts
      // INSIDE the same run only, and the pairing assumes at most ONE amount
      // per run (observed layouts print one price per visual line segment).
      // A run carrying >1 amount makes that pairing ambiguous — warn so a
      // future layout change fails loud instead of mis-pairing chips.
      const amountCount = run.tokens.filter((t) => classifyToken(t.str) === 'amount').length
      if (amountCount > 1) {
        warnings.push(
          `price run at y=${run.y.toFixed(1)} carries ${amountCount} amounts — ` +
            `beli pairing is run-scoped and ambiguous here: "${runText(run).slice(0, 80)}"`
        )
      }
      const points = parsePriceRun(run).filter((p) => Number.isFinite(p.amount))
      cell.prices.push(...points)
      cell.priceBottomY = cell.priceBottomY === null ? run.y : Math.min(cell.priceBottomY, run.y)
      if (!points.some((p) => p.unit)) {
        warnings.push(`price without unit near y=${run.y.toFixed(1)}: "${runText(run)}"`)
      }
    } else if (isPackChip) {
      const digit = run.tokens.find((t) => /^\d{1,3}$/.test(t.str))
      const packUnit = run.tokens.find(
        (t) => classifyToken(t.str) === 'unit' || PACK_UNIT_WORDS.has(t.str.toLowerCase())
      )
      if (digit && packUnit && !cell.packSize) {
        cell.packSize = { qty: Number(digit.str), unit: packUnit.str }
      }
    }
  }

  // Multi-product cards: a name block that bound nothing but sits just below a
  // bound card's lowest price line shares that card's prices. The same fold-up
  // applies to price-less sub-cards that only captured annotations (region
  // notes, jatuhnya) — SBS prints per-region footnotes under the SECOND product
  // line of a card, and they belong to the priced card above.
  const orphanNames: string[] = []
  const dropBlocks = new Set<NameBlock>()
  for (const [block, cell] of cellByBlock) {
    if (cell.prices.length > 0) continue
    let best: { cell: Cell; gap: number } | null = null
    for (const [, host] of cellByBlock) {
      if (host === cell || host.priceBottomY === null) continue
      const gap = host.priceBottomY - block.topY
      if (gap <= 0 || gap > SHARED_NAME_WINDOW) continue
      if (Math.abs(host.nameX - block.minX) > LEFT_EDGE_TOL) continue
      if (!best || gap < best.gap) best = { cell: host, gap }
    }
    if (!best) continue
    best.cell.sharedNames.push(cell.name)
    best.cell.regionNotes.push(...cell.regionNotes)
    if (best.cell.jatuhnya === null && cell.jatuhnya) best.cell.jatuhnya = cell.jatuhnya
    if (best.cell.packSize === null && cell.packSize) best.cell.packSize = cell.packSize
    if (cell.memberMarker) best.cell.memberMarker = true
    dropBlocks.add(block)
  }
  for (const block of blocks) {
    if (boundBlocks.has(block) || dropBlocks.has(block)) continue
    const name = block.lines.map((l) => l.text).join(' / ')
    let best: { cell: Cell; gap: number } | null = null
    for (const [, cell] of cellByBlock) {
      if (cell.priceBottomY === null) continue
      const gap = cell.priceBottomY - block.topY
      if (gap <= 0 || gap > SHARED_NAME_WINDOW) continue
      if (Math.abs(cell.nameX - block.minX) > LEFT_EDGE_TOL) continue
      if (!best || gap < best.gap) best = { cell, gap }
    }
    if (best) best.cell.sharedNames.push(name)
    else orphanNames.push(name)
  }

  for (const cell of cellByBlock.values()) {
    if (!cell.prices.length) continue
    // relative big/small resolution, then display order: offer first
    assignPriceKinds(cell, warnings)
    cell.prices.sort((a, b) => b.fontSize - a.fontSize || a.y - b.y)
  }

  const cells = [...cellByBlock.entries()]
    .filter(([block]) => !dropBlocks.has(block))
    .map(([, cell]) => cell)
    .sort((a, b) => b.nameTopY - a.nameTopY || a.nameX - b.nameX)
  return {
    cells: cells.map(({ priceBottomY: _drop, ...cell }) => cell),
    unboundPrices,
    orphanNames,
    warnings: [...new Set(warnings)],
  }
}
