import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as v from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import { goldPageSchema } from '../../gold/schema.js'
import { runPilotCli } from '../../src/pilot/cli.js'
import { loadDecisionGold } from '../../src/pilot/decision-pilot.js'
import {
  createMockDecisionProvider,
  createMockExtractionProvider,
  createSyntheticPilotFixture,
  TEST_SUBSET_PAGE_NUMBERS,
} from './fixtures.js'

function createBufferStreams() {
  let out = ''
  let err = ''
  return {
    stdout: (chunk: string) => {
      out += chunk
    },
    stderr: (chunk: string) => {
      err += chunk
    },
    getOut: () => out,
    getErr: () => err,
  }
}

describe('pilot CLI', () => {
  it('defaults to --dry-run without GEMINI_API_KEY, verifies 6 frozen JPEGs and 60 decision items, and makes zero AI calls', async () => {
    const fx = await createSyntheticPilotFixture()
    const { calls: ocrCalls, provider: extractionProvider } = createMockExtractionProvider()
    const { calls: decCalls, provider: decisionProvider } = createMockDecisionProvider()
    const io = createBufferStreams()

    const { exitCode } = await runPilotCli(
      [
        `--freeze-dir=${fx.freezeDir}`,
        `--out-dir=${fx.outDir}`,
        `--subset=${fx.subsetPath}`,
        `--manifest=${fx.manifestPath}`,
      ],
      {
        stdout: io.stdout,
        stderr: io.stderr,
        extractionProvider,
        decisionProvider,
      }
    )

    expect(exitCode).toBe(0)
    expect(ocrCalls).toHaveLength(0)
    expect(decCalls).toHaveLength(0)
    expect(io.getErr()).toBe('')

    const output = io.getOut()
    expect(output).toContain('dry-run mode')
    expect(output).toContain('6 frozen JPEGs verified by SHA-256')
    expect(output).toContain('12 calls on model gemini-4-hydrogen')
    expect(output).toContain('60 gold items, taxonomy v0.4')
    expect(output).toContain('60 calls on model gemini-decision-1')
    expect(output).toContain('totalPlannedCalls:       72')
  })

  it('hard-refuses --publish and conflicting mode flag combinations with exit code 2', async () => {
    for (const flag of ['--publish', '--publish=true']) {
      const io = createBufferStreams()
      const { exitCode } = await runPilotCli([flag], {
        stdout: io.stdout,
        stderr: io.stderr,
      })
      expect(exitCode).toBe(2)
      expect(io.getErr()).toContain('never publishes')
    }

    for (const combo of [
      ['--dry-run', '--execute'],
      ['--serve-review', '--execute'],
      ['--score-verified', '--execute'],
      ['--serve-review', '--dry-run'],
      ['--score-verified', '--dry-run'],
      ['--serve-review', '--score-verified'],
    ]) {
      const io = createBufferStreams()
      const { exitCode } = await runPilotCli(combo, {
        stdout: io.stdout,
        stderr: io.stderr,
      })
      expect(exitCode).toBe(2)
      expect(io.getErr()).toContain('Cannot combine mode flags')
    }
  })

  it('executes full mocked pipeline (--execute --arm=all) and scores verified labels (--score-verified)', async () => {
    const fx = await createSyntheticPilotFixture()
    const gold = loadDecisionGold()
    const expectedByName = new Map(gold.items.map((i) => [i.name, i.expected]))

    const { calls: ocrCalls, provider: extractionProvider } = createMockExtractionProvider()
    const { calls: decCalls, provider: decisionProvider } = createMockDecisionProvider({
      answerResolver(input) {
        return { choice: expectedByName.get(input)!, confidence: 0.99 }
      },
    })

    const execIo = createBufferStreams()
    const execResult = await runPilotCli(
      [
        '--execute',
        '--arm=all',
        `--freeze-dir=${fx.freezeDir}`,
        `--out-dir=${fx.outDir}`,
        `--subset=${fx.subsetPath}`,
        `--manifest=${fx.manifestPath}`,
      ],
      {
        stdout: execIo.stdout,
        stderr: execIo.stderr,
        extractionProvider,
        decisionProvider,
      }
    )

    expect(execResult.exitCode).toBe(0)
    expect(ocrCalls).toHaveLength(12)
    expect(decCalls).toHaveLength(60)
    expect(existsSync(path.join(fx.outDir, 'decision-benchmark.json'))).toBe(true)
    expect(existsSync(path.join(fx.outDir, 'diff-high-vs-medium.json'))).toBe(true)

    // Adjudicate pages then run --score-verified
    for (const pageNo of TEST_SUBSET_PAGE_NUMBERS) {
      const pFile = path.join(
        fx.outDir,
        'labels',
        `page-${String(pageNo).padStart(2, '0')}.gold.json`
      )
      const draft = v.parse(goldPageSchema, JSON.parse(readFileSync(pFile, 'utf8')))
      const count = draft.regions.filter((r) => r.kind === 'priced_tile').length
      writeFileSync(
        pFile,
        `${JSON.stringify({ ...draft, adjudicationStatus: 'adjudicated', verifiedTileCount: count }, null, 2)}\n`
      )
    }

    const scoreIo = createBufferStreams()
    const scoreResult = await runPilotCli(
      ['--score-verified', `--out-dir=${fx.outDir}`, `--manifest=${fx.manifestPath}`],
      {
        stdout: scoreIo.stdout,
        stderr: scoreIo.stderr,
      }
    )

    expect(scoreResult.exitCode).toBe(0)
    expect(existsSync(path.join(fx.outDir, 'ocr-scorecard.json'))).toBe(true)
    expect(scoreIo.getOut()).toContain('OCR Scorecard written')
  })
})
