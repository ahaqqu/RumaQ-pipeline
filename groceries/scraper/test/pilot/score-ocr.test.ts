import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as v from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import { goldPageSchema } from '../../gold/schema.js'
import { runOcrPilot } from '../../src/pilot/ocr-pilot.js'
import { scoreOcrPilot } from '../../src/pilot/score-ocr.js'
import {
  createMockExtractionProvider,
  createSyntheticPilotFixture,
  TEST_SUBSET_PAGE_NUMBERS,
} from './fixtures.js'

describe('score-ocr (Gate C2 scorecard against adjudicated gold pages)', () => {
  it('scores ocr-high and ocr-medium outputs against adjudicated goldPageSchema pages', async () => {
    const fx = await createSyntheticPilotFixture()
    const { provider } = createMockExtractionProvider()

    await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-both',
      provider,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    // Adjudicate all 6 draft pages (marking verifiedTileCount === priced_tile count)
    for (const pageNo of TEST_SUBSET_PAGE_NUMBERS) {
      const padded = String(pageNo).padStart(2, '0')
      const draftPath = path.join(fx.outDir, 'labels', `page-${padded}.gold.json`)
      const draft = v.parse(goldPageSchema, JSON.parse(readFileSync(draftPath, 'utf8')))
      const tileCount = draft.regions.filter((r) => r.kind === 'priced_tile').length
      const adjudicated = v.parse(goldPageSchema, {
        ...draft,
        adjudicationStatus: 'adjudicated',
        verifiedTileCount: tileCount,
        labeledBy: 'owner',
      })
      writeFileSync(draftPath, `${JSON.stringify(adjudicated, null, 2)}\n`, 'utf8')
    }

    const { scorecard, jsonPath, mdPath } = scoreOcrPilot({
      outDir: fx.outDir,
      manifestPath: fx.manifestPath,
    })

    expect(existsSync(jsonPath)).toBe(true)
    expect(existsSync(mdPath)).toBe(true)
    expect(scorecard.adjudicatedPageNos).toEqual([2, 3, 6, 8, 12, 13])
    expect(scorecard.pendingPageNos).toEqual([])

    const high = scorecard.arms['ocr-high']!
    const med = scorecard.arms['ocr-medium']!
    expect(high.pagesScored).toBe(6)
    expect(high.tileRecallVsVerifiedCount).toBe(1)
    expect(high.tilePrecision).toBe(1)
    expect(high.shelfPriceAccuracy).toBe(1)
    expect(high.brandMatchRate).toBe(1)
    expect(high.sizeMatchRate).toBe(1)
    expect(high.originalPriceMatchRate).toBe(1)
    expect(high.memberPriceMatchRate).toBe(1)
    expect(high.validDatesMatchRate).toBe(1)
    expect(high.costPerPageUsd).toBeGreaterThan(0)
    expect(high.p50LatencyMs).not.toBeNull()

    // Medium arm intentionally missed 1 tile on page 3 and had diff brand/shelfPrice on page 2
    expect(med.pagesScored).toBe(6)
    expect(med.matchedTiles).toBe(6)
    expect(med.goldVerifiedTileCountTotal).toBe(7)
    expect(med.tileRecallVsVerifiedCount).toBeLessThan(1)
    expect(med.shelfPriceAccuracy).toBeLessThan(1)
    expect(med.brandMatchRate).toBeLessThan(1)

    const md = readFileSync(mdPath, 'utf8')
    expect(md).toContain('Gate C2 OCR Scorecard')
    expect(md).toContain('ocr-high')
    expect(md).toContain('ocr-medium')
  })

  it('fails closed when no pages have been adjudicated yet', async () => {
    const fx = await createSyntheticPilotFixture()
    const { provider } = createMockExtractionProvider()

    await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-high',
      provider,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    expect(() => scoreOcrPilot({ outDir: fx.outDir })).toThrow(/No adjudicated gold pages/i)
  })
})
