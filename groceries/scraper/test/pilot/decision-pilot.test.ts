import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vite-plus/test'

import { BudgetExceededError } from '../../src/ai/ports.js'
import {
  loadDecisionGold,
  runDecisionPilot,
  type DecisionBenchmarkReport,
} from '../../src/pilot/decision-pilot.js'
import { tempStateDir } from '../support/temp-dir.js'
import { createMockDecisionProvider } from './fixtures.js'

describe('decision-pilot (60-item benchmark against sealed 49 buckets)', () => {
  it('runs all 60 gold items, computes Wilson 95% CI, latency, cost, calibration, and misses report', async () => {
    const outDir = await tempStateDir('decision-pilot-ok')
    const gold = loadDecisionGold()
    expect(gold.items).toHaveLength(60)

    const expectedByName = new Map(gold.items.map((item) => [item.name, item]))

    // Inject 3 deterministic misses (1 high-confidence miss, 2 lower-confidence misses)
    const wrongIds = new Set(['g005', 'g024', 'g051'])
    const { calls, provider } = createMockDecisionProvider({
      answerResolver(input) {
        const item = expectedByName.get(input)!
        if (wrongIds.has(item.id)) {
          const fallbackBucket = item.expected === 'lainnya' ? 'snack' : 'lainnya'
          return {
            choice: fallbackBucket,
            confidence: item.id === 'g005' ? 0.92 : 0.65,
          }
        }
        return {
          choice: item.expected,
          confidence: 0.97,
        }
      },
    })

    const result = await runDecisionPilot({
      outDir,
      provider,
    })

    expect(calls).toHaveLength(60)
    expect(result.report.totalItems).toBe(60)
    expect(result.report.correctItems).toBe(57)
    expect(result.report.accuracyPct).toBe(95)
    expect(result.report.bucketCount).toBe(49)
    expect(result.report.wilson95Ci).not.toBeNull()
    expect(result.report.wilson95Ci!.lowPct).toBeGreaterThan(85)
    expect(result.report.wilson95Ci!.highPct).toBeLessThanOrEqual(100)
    expect(result.report.latencyMs.p50).not.toBeNull()
    expect(result.report.latencyMs.p95).not.toBeNull()
    expect(result.report.cost.totalUsd).toBeGreaterThan(0)
    expect(result.report.calibration.items).toBe(60)
    expect(result.report.calibration.ece).not.toBeNull()
    expect(result.report.misses).toHaveLength(3)
    expect(result.report.misses[0]!.id).toBe('g005') // sorted highest confidence miss first

    expect(existsSync(result.jsonPath)).toBe(true)
    expect(existsSync(result.mdPath)).toBe(true)

    const savedJson = JSON.parse(readFileSync(result.jsonPath, 'utf8')) as DecisionBenchmarkReport
    expect(savedJson.misses).toHaveLength(3)
    const md = readFileSync(result.mdPath, 'utf8')
    expect(md).toContain('Decision Pilot Benchmark')
    expect(md).toContain('95% Wilson CI')
    expect(md).toContain('g005')
  })

  it('aborts BEFORE exceeding BudgetGuard maxCalls', async () => {
    const outDir = await tempStateDir('decision-pilot-budget')
    const { calls, provider } = createMockDecisionProvider()

    await expect(
      runDecisionPilot({
        outDir,
        maxCalls: 10,
        provider,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)

    expect(calls).toHaveLength(10)
    expect(existsSync(path.join(outDir, 'decision-benchmark.json'))).toBe(false)
  })
})
