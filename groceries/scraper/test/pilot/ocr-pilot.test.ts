import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as v from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import { goldPageSchema } from '../../gold/schema.js'
import { BudgetExceededError } from '../../src/ai/ports.js'
import { runOcrPilot } from '../../src/pilot/ocr-pilot.js'
import {
  createMockExtractionProvider,
  createSyntheticPilotFixture,
  TEST_SUBSET_PAGE_NUMBERS,
} from './fixtures.js'

describe('ocr-pilot (Gate C2 6-page micro-pilot)', () => {
  it('runs ocr-both (12 calls), saves arm outputs, builds high-vs-medium diff, and writes ai_draft_human_verified drafts', async () => {
    const fx = await createSyntheticPilotFixture()
    const { calls, provider } = createMockExtractionProvider()

    const result = await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-both',
      provider,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    expect(calls).toHaveLength(12)
    expect(calls.filter((c) => c.thinkingLevel === 'high')).toHaveLength(6)
    expect(calls.filter((c) => c.thinkingLevel === 'medium')).toHaveLength(6)
    expect(result.budget.callsUsed).toBe(12)
    expect(result.budget.spendUsd).toBeGreaterThan(0)
    expect(result.draftPaths).toHaveLength(6)

    for (const pageNo of TEST_SUBSET_PAGE_NUMBERS) {
      const padded = String(pageNo).padStart(2, '0')
      const highFile = path.join(fx.outDir, 'ocr', 'ocr-high', `page-${padded}.json`)
      const medFile = path.join(fx.outDir, 'ocr', 'ocr-medium', `page-${padded}.json`)
      const draftFile = path.join(fx.outDir, 'labels', `page-${padded}.gold.json`)

      expect(existsSync(highFile)).toBe(true)
      expect(existsSync(medFile)).toBe(true)
      expect(existsSync(draftFile)).toBe(true)

      const draftJson = JSON.parse(readFileSync(draftFile, 'utf8')) as unknown
      const parsedDraft = v.parse(goldPageSchema, draftJson)
      expect(parsedDraft.provenance).toBe('ai_draft_human_verified')
      expect(parsedDraft.adjudicationStatus).toBe('pending')
      expect(parsedDraft.draftModel).toBe('gemini-4-hydrogen')
      expect(parsedDraft.draftThinkingLevel).toBe('high')
      expect(parsedDraft.verifiedTileCount).toBeNull()
    }

    // Promo koran pages (12 & 13) inherit coverValidity when tile/page validity omitted
    const draft12 = v.parse(
      goldPageSchema,
      JSON.parse(readFileSync(path.join(fx.outDir, 'labels', 'page-12.gold.json'), 'utf8'))
    )
    const firstTile12 = draft12.regions.find((r) => r.kind === 'priced_tile')
    expect(firstTile12?.kind === 'priced_tile' && firstTile12.validDates?.source).toBe(
      'campaign_cover'
    )

    expect(result.diff).not.toBeNull()
    expect(result.diff?.totalPagesCompared).toBe(6)
    expect(result.diff?.pagesWithDifferences).toBeGreaterThanOrEqual(2)
    expect(existsSync(result.diffJsonPath!)).toBe(true)
    expect(existsSync(result.diffMdPath!)).toBe(true)
    const diffMd = readFileSync(result.diffMdPath!, 'utf8')
    expect(diffMd).toContain('OCR High vs Medium Diff')
    expect(diffMd).toContain('Ikan Bawal Hitam')
  })

  it('fails closed BEFORE calling provider when a frozen JPEG is corrupt (SHA-256 mismatch)', async () => {
    const fx = await createSyntheticPilotFixture()
    const { calls, provider } = createMockExtractionProvider()
    const hash2 = fx.pageHashes.get(2)!
    const imgPath = path.join(fx.freezeDir, 'pages', `${hash2}.jpg`)
    writeFileSync(imgPath, Buffer.from('corrupt-bytes'))

    await expect(
      runOcrPilot({
        freezeDir: fx.freezeDir,
        outDir: fx.outDir,
        arm: 'ocr-high',
        provider,
        subsetPath: fx.subsetPath,
        manifestPath: fx.manifestPath,
      })
    ).rejects.toThrow(/SHA-256 mismatch/i)

    expect(calls).toHaveLength(0)
  })

  it('fails closed BEFORE calling provider when a frozen JPEG is missing or symlinked', async () => {
    const fxMissing = await createSyntheticPilotFixture()
    const { calls: calls1, provider: provider1 } = createMockExtractionProvider()
    const hash3 = fxMissing.pageHashes.get(3)!
    rmSync(path.join(fxMissing.freezeDir, 'pages', `${hash3}.jpg`))

    await expect(
      runOcrPilot({
        freezeDir: fxMissing.freezeDir,
        outDir: fxMissing.outDir,
        arm: 'ocr-high',
        provider: provider1,
        subsetPath: fxMissing.subsetPath,
        manifestPath: fxMissing.manifestPath,
      })
    ).rejects.toThrow(/does not exist/i)
    expect(calls1).toHaveLength(0)

    const fxSymlink = await createSyntheticPilotFixture()
    const { calls: calls2, provider: provider2 } = createMockExtractionProvider()
    const hash6 = fxSymlink.pageHashes.get(6)!
    const targetPath = path.join(fxSymlink.dir, 'real.jpg')
    writeFileSync(targetPath, fxSymlink.imageBytesByPage.get(6)!)
    const symPath = path.join(fxSymlink.freezeDir, 'pages', `${hash6}.jpg`)
    rmSync(symPath)
    symlinkSync(targetPath, symPath)

    await expect(
      runOcrPilot({
        freezeDir: fxSymlink.freezeDir,
        outDir: fxSymlink.outDir,
        arm: 'ocr-high',
        provider: provider2,
        subsetPath: fxSymlink.subsetPath,
        manifestPath: fxSymlink.manifestPath,
      })
    ).rejects.toThrow(/non-symlink/i)
    expect(calls2).toHaveLength(0)
  })

  it('aborts BEFORE exceeding BudgetGuard maxCalls or maxSpendUsd', async () => {
    const fx1 = await createSyntheticPilotFixture()
    const { calls: calls1, provider: provider1 } = createMockExtractionProvider()

    await expect(
      runOcrPilot({
        freezeDir: fx1.freezeDir,
        outDir: fx1.outDir,
        arm: 'ocr-both',
        maxCalls: 3,
        provider: provider1,
        subsetPath: fx1.subsetPath,
        manifestPath: fx1.manifestPath,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)
    expect(calls1).toHaveLength(3)

    const fx2 = await createSyntheticPilotFixture()
    const { calls: calls2, provider: provider2 } = createMockExtractionProvider()

    await expect(
      runOcrPilot({
        freezeDir: fx2.freezeDir,
        outDir: fx2.outDir,
        arm: 'ocr-high',
        maxSpendUsd: 0.03,
        provider: provider2,
        subsetPath: fx2.subsetPath,
        manifestPath: fx2.manifestPath,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)
    // Each mock call costs ~$0.0234, so 2nd call succeeds ($0.0468 > $0.03) and 3rd aborts pre-call
    expect(calls2.length).toBeLessThan(6)
  })

  it('preserves existing adjudicated labels instead of overwriting them on re-run', async () => {
    const fx = await createSyntheticPilotFixture()
    const { provider: provider1 } = createMockExtractionProvider()

    await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-high',
      provider: provider1,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    // Mark page 2 as owner-adjudicated with a custom labeledBy marker
    const page2Path = path.join(fx.outDir, 'labels', 'page-02.gold.json')
    const page2 = v.parse(goldPageSchema, JSON.parse(readFileSync(page2Path, 'utf8')))
    const tileCount = page2.regions.filter((r) => r.kind === 'priced_tile').length
    const adjudicatedPage2 = v.parse(goldPageSchema, {
      ...page2,
      adjudicationStatus: 'adjudicated',
      verifiedTileCount: tileCount,
      labeledBy: 'owner-preserved',
    })
    writeFileSync(page2Path, `${JSON.stringify(adjudicatedPage2, null, 2)}\n`, 'utf8')

    // Re-run ocr-high: page 2 adjudicated file must not be overwritten, pending pages 3..13 update
    const { provider: provider2 } = createMockExtractionProvider()
    const rerun = await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-high',
      provider: provider2,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    expect(rerun.skippedAdjudicatedPages).toEqual([2])
    expect(rerun.draftPaths).toHaveLength(5)
    const afterRerun = v.parse(goldPageSchema, JSON.parse(readFileSync(page2Path, 'utf8')))
    expect(afterRerun.adjudicationStatus).toBe('adjudicated')
    expect(afterRerun.labeledBy).toBe('owner-preserved')
  })
})
