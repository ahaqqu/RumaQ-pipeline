import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jpeg from 'jpeg-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import {
  BudgetExceededError,
  type CanonicalizationProvider,
  type DecisionProvider,
} from '../../src/ai/ports.js'
import * as aiRegistry from '../../src/ai/registry.js'
import {
  runCanonicalizerBenchmark,
  runCanonicalizerBenchmarkCli,
} from '../../src/pilot/canonicalizer-benchmark.js'
import {
  applyProductRecanonicalization,
  planProductRecanonicalization,
  runRecanonicalizeProductsCli,
} from '../../src/pilot/recanonicalize-products.js'
import { sha256Hex } from '../../src/pilot/shared.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const UUID_1 = '01930000-0000-7000-8000-000000000001'
const UUID_2 = '01930000-0000-7000-8000-000000000002'

describe('OD4=A benchmark CLI (canonicalizer-benchmark)', () => {
  it('supports --dry-run (0 paid calls), refuses missing --confirm-paid and --publish, and runs Arms A/B/C under BudgetGuard', async () => {
    const workDir = makeTempDir('rumaq-canon-bench-')
    const freezeDir = path.join(workDir, 'freeze')
    const pagesDir = path.join(freezeDir, 'pages')
    const outDir = path.join(workDir, 'out')
    mkdirSync(pagesDir, { recursive: true })

    const pageBytes = new Uint8Array(
      jpeg.encode(
        {
          width: 400,
          height: 400,
          data: new Uint8Array(400 * 400 * 4).fill(150),
        },
        85
      ).data
    )
    const pageSha = sha256Hex(pageBytes)
    writeFileSync(path.join(pagesDir, `${pageSha}.jpg`), pageBytes)

    const corpusPath = path.join(workDir, 'corpus.json')
    writeFileSync(
      corpusPath,
      JSON.stringify({
        schemaVersion: 1,
        items: [
          {
            id: UUID_1,
            subset: 'low_confidence',
            tileNo: 1,
            rawName: 'FINNA NASIONAL KRP UDANG 380G',
            rawBrand: 'Finna',
            sizeRaw: '380g',
            sizeValue: 380,
            sizeUnit: 'g',
            pack: 'BAG',
            form: null,
            variant: null,
            shelfPriceIdr: 25900,
            memberPriceIdr: null,
            promoLabels: [],
            notes: null,
            baselineSlug: 'lainnya',
            baselineConfidence: 0.65,
            expectedCategorySlug: 'snack',
            expectedIsMultiSizeBundle: false,
            expectedSplitCount: 0,
            pageSha256Hex: pageSha,
            pageMimeType: 'image/jpeg',
            box2d: [100, 100, 600, 600],
          },
          {
            id: UUID_2,
            subset: 'multi_size',
            tileNo: 2,
            rawName: "MAMY POKO PANTS BAG L52'S, XL46'S",
            rawBrand: 'MamyPoko',
            sizeRaw: "L52'S, XL46'S",
            sizeValue: null,
            sizeUnit: null,
            pack: 'BAG',
            form: 'Pants',
            variant: null,
            shelfPriceIdr: 129900,
            memberPriceIdr: null,
            promoLabels: [],
            notes: null,
            baselineSlug: null,
            baselineConfidence: null,
            expectedCategorySlug: null,
            expectedIsMultiSizeBundle: true,
            expectedSplitCount: 2,
            pageSha256Hex: null,
            pageMimeType: null,
            box2d: null,
          },
        ],
      }),
      'utf8'
    )

    // 1. Refuse --publish and conflicting flags
    expect(await runCanonicalizerBenchmarkCli(['--publish'])).toBe(2)
    expect(await runCanonicalizerBenchmarkCli(['--dry-run', '--confirm-paid'])).toBe(2)
    await expect(
      runCanonicalizerBenchmark({
        corpusPath,
        freezeDir,
        outDir,
        dryRun: false,
        confirmPaid: false,
      })
    ).rejects.toMatchObject({ exitCode: 2 })

    // 2. --dry-run makes 0 AI calls
    let canonCalls = 0
    let decisionCalls = 0
    const mockCanon: CanonicalizationProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async canonicalizeBatch(req) {
        canonCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: req.promptVersion,
          thinkingLevel: 'low',
          items: req.items.map((item) =>
            item.extractionItemId === UUID_1
              ? {
                  extractionItemId: UUID_1,
                  brand: 'Finna',
                  name: 'Kerupuk Udang',
                  variant: null,
                  sizeValue: 380,
                  sizeUnit: 'g',
                  packCount: 1,
                  sizeLabel: '380 g',
                  packLabel: 'Bag',
                  form: null,
                  isMultiSizeBundle: false,
                  suggestedSplitSkus: [],
                  notes: null,
                }
              : {
                  extractionItemId: UUID_2,
                  brand: 'MamyPoko',
                  name: 'Pants',
                  variant: 'L / XL',
                  sizeValue: null,
                  sizeUnit: null,
                  packCount: 1,
                  sizeLabel: null,
                  packLabel: 'Bag',
                  form: 'Celana',
                  isMultiSizeBundle: true,
                  suggestedSplitSkus: [
                    {
                      brand: 'MamyPoko',
                      name: 'Pants',
                      variant: 'L',
                      sizeValue: 52,
                      sizeUnit: 'pcs',
                      packCount: 1,
                      packLabel: 'Bag',
                      form: 'Celana',
                      shelfPriceIdr: 129900,
                      memberPriceIdr: null,
                    },
                    {
                      brand: 'MamyPoko',
                      name: 'Pants',
                      variant: 'XL',
                      sizeValue: 46,
                      sizeUnit: 'pcs',
                      packCount: 1,
                      packLabel: 'Bag',
                      form: 'Celana',
                      shelfPriceIdr: 129900,
                      memberPriceIdr: null,
                    },
                  ],
                  notes: null,
                }
          ),
          usage: {
            inputTokens: 500,
            outputTokens: 200,
            thinkingTokens: 50,
            cachedInputTokens: 0,
            totalTokens: 750,
            estimatedCostUsd: 0.002625,
          },
          rawText: '{}',
        }
      },
    }

    const mockDecision: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice(req) {
        decisionCalls += 1
        const isImage = Boolean(req.image)
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'snack',
          confidence: isImage ? 0.94 : 0.78,
          probabilities: { snack: isImage ? 0.94 : 0.78 },
          usage: {
            inputTokens: isImage ? 250 : 180,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: isImage ? 250 : 180,
            estimatedCostUsd: isImage ? 0.000025 : 0.000018,
          },
        }
      },
    }

    const dryCode = await runCanonicalizerBenchmarkCli(
      [`--corpus=${corpusPath}`, `--freeze-dir=${freezeDir}`, `--out-dir=${outDir}`, '--dry-run'],
      { canonicalizationProvider: mockCanon, decisionProvider: mockDecision }
    )
    expect(dryCode).toBe(0)
    expect(canonCalls).toBe(0)
    expect(decisionCalls).toBe(0)

    // 3. --confirm-paid runs Arms A/B/C and writes JSON + MD reports
    const paidRes = await runCanonicalizerBenchmark({
      corpusPath,
      freezeDir,
      outDir,
      dryRun: false,
      confirmPaid: true,
      maxCalls: 60,
      maxSpendUsd: 0.5,
      canonicalizationProvider: mockCanon,
      decisionProvider: mockDecision,
    })
    expect(canonCalls).toBe(1)
    expect(decisionCalls).toBe(2) // Arm B (1 item) + Arm C (1 item)
    expect(paidRes.report.canonicalizerQuality?.schemaAdherencePct).toBe(100)
    expect(paidRes.report.canonicalizerQuality?.splitClassificationPct).toBe(100)
    expect(paidRes.report.canonicalizerQuality?.hallucinatedPriceCount).toBe(0)
    expect(paidRes.report.armA?.promotedCount).toBe(0)
    expect(paidRes.report.armC?.promotedCount).toBe(1)
    expect(paidRes.report.armC?.accuracyPromotedPct).toBe(100)
    expect(JSON.parse(readFileSync(paidRes.jsonPath!, 'utf8')).budget.callsUsed).toBe(3)
    expect(readFileSync(paidRes.mdPath!, 'utf8')).toContain('Campaign A Canonicalizer')

    // 4. BudgetGuard maxCalls cap fails closed
    await expect(
      runCanonicalizerBenchmark({
        corpusPath,
        freezeDir,
        outDir,
        dryRun: false,
        confirmPaid: true,
        maxCalls: 1,
        maxSpendUsd: 0.5,
        canonicalizationProvider: mockCanon,
        decisionProvider: mockDecision,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)
  })

  it('resolves process.env.GEMINI_API_KEY in CLI --confirm-paid and fails closed when unset or empty', async () => {
    const workDir = makeTempDir('rumaq-canon-bench-env-')
    const freezeDir = path.join(workDir, 'freeze')
    const pagesDir = path.join(freezeDir, 'pages')
    const outDir = path.join(workDir, 'out')
    mkdirSync(pagesDir, { recursive: true })

    const pageBytes = new Uint8Array(
      jpeg.encode(
        {
          width: 400,
          height: 400,
          data: new Uint8Array(400 * 400 * 4).fill(150),
        },
        85
      ).data
    )
    const pageSha = sha256Hex(pageBytes)
    writeFileSync(path.join(pagesDir, `${pageSha}.jpg`), pageBytes)

    const corpusPath = path.join(workDir, 'corpus.json')
    writeFileSync(
      corpusPath,
      JSON.stringify({
        schemaVersion: 1,
        items: [
          {
            id: UUID_1,
            subset: 'low_confidence',
            tileNo: 1,
            rawName: 'FINNA NASIONAL KRP UDANG 380G',
            rawBrand: 'Finna',
            sizeRaw: '380g',
            sizeValue: 380,
            sizeUnit: 'g',
            pack: 'BAG',
            form: null,
            variant: null,
            shelfPriceIdr: 25900,
            memberPriceIdr: null,
            promoLabels: [],
            notes: null,
            baselineSlug: 'lainnya',
            baselineConfidence: 0.65,
            expectedCategorySlug: 'snack',
            expectedIsMultiSizeBundle: false,
            expectedSplitCount: 0,
            pageSha256Hex: pageSha,
            pageMimeType: 'image/jpeg',
            box2d: [100, 100, 600, 600],
          },
        ],
      }),
      'utf8'
    )

    const prevKey = process.env.GEMINI_API_KEY
    try {
      delete process.env.GEMINI_API_KEY

      let stderrMissing = ''
      const missingCode = await runCanonicalizerBenchmarkCli(
        [
          '--confirm-paid',
          `--corpus=${corpusPath}`,
          `--freeze-dir=${freezeDir}`,
          `--out-dir=${outDir}`,
        ],
        {
          stdout: () => {},
          stderr: (msg) => {
            stderrMissing += msg
          },
        }
      )
      expect(missingCode).toBe(1)
      expect(stderrMissing).toContain('GEMINI_API_KEY')

      process.env.GEMINI_API_KEY = 'env-gemini-bench-key'

      let stderrExplicitEmpty = ''
      const emptyCode = await runCanonicalizerBenchmarkCli(
        [
          '--confirm-paid',
          `--corpus=${corpusPath}`,
          `--freeze-dir=${freezeDir}`,
          `--out-dir=${outDir}`,
        ],
        {
          apiKey: '',
          stdout: () => {},
          stderr: (msg) => {
            stderrExplicitEmpty += msg
          },
        }
      )
      expect(emptyCode).toBe(1)
      expect(stderrExplicitEmpty).toContain('GEMINI_API_KEY')

      const mockCanon: CanonicalizationProvider = {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async canonicalizeBatch(req) {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            promptVersion: req.promptVersion,
            thinkingLevel: 'low',
            items: [
              {
                extractionItemId: UUID_1,
                brand: 'Finna',
                name: 'Kerupuk Udang',
                variant: null,
                sizeValue: 380,
                sizeUnit: 'g',
                packCount: 1,
                sizeLabel: '380 g',
                packLabel: 'Bag',
                form: null,
                isMultiSizeBundle: false,
                suggestedSplitSkus: [],
                notes: null,
              },
            ],
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thinkingTokens: 10,
              cachedInputTokens: 0,
              totalTokens: 160,
              estimatedCostUsd: 0.001,
            },
            rawText: '{}',
          }
        },
      }
      const mockDecision: DecisionProvider = {
        provider: 'google-ai-studio',
        model: 'gemini-decision-1',
        async decideChoice() {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'snack',
            confidence: 0.95,
            probabilities: { snack: 0.95 },
            usage: {
              inputTokens: 100,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 100,
              estimatedCostUsd: 0.00001,
            },
          }
        },
      }

      const canonFactorySpy = vi
        .spyOn(aiRegistry, 'createCanonicalizationProvider')
        .mockReturnValue(mockCanon)
      const decisionFactorySpy = vi
        .spyOn(aiRegistry, 'createDecisionProvider')
        .mockReturnValue(mockDecision)

      let stderrOk = ''
      const okCode = await runCanonicalizerBenchmarkCli(
        [
          '--confirm-paid',
          `--corpus=${corpusPath}`,
          `--freeze-dir=${freezeDir}`,
          `--out-dir=${outDir}`,
        ],
        {
          stdout: () => {},
          stderr: (msg) => {
            stderrOk += msg
          },
        }
      )
      expect(okCode).toBe(0)
      expect(stderrOk).toBe('')
      expect(canonFactorySpy).toHaveBeenCalledWith({ apiKey: 'env-gemini-bench-key' })
      expect(decisionFactorySpy).toHaveBeenCalledWith({ apiKey: 'env-gemini-bench-key' })
    } finally {
      vi.restoreAllMocks()
      if (prevKey === undefined) {
        delete process.env.GEMINI_API_KEY
      } else {
        process.env.GEMINI_API_KEY = prevKey
      }
    }
  })
})

describe('OD1=A product re-canonicalization CLI (recanonicalize-products)', () => {
  it('plans sanitized diff under --confirm-paid and applies PATCH /api/admin/products/:productId cleanly', async () => {
    const workDir = makeTempDir('rumaq-recanon-')
    const outDir = path.join(workDir, 'out')
    const inputPath = path.join(workDir, 'products.json')

    writeFileSync(
      inputPath,
      JSON.stringify({
        schemaVersion: 1,
        products: [
          {
            productId: UUID_1,
            version: 3,
            brand: 'Bango',
            name: 'BANGO KECAP MANIS PCH 520ML',
            variant: null,
            sizeValue: 520,
            sizeUnit: 'ml',
            packCount: 1,
            sizeLabel: '520ml',
            packLabel: 'pch',
            form: null,
          },
          {
            productId: UUID_2,
            version: 2,
            brand: 'MamyPoko',
            name: "MAMY POKO PANTS L52'S, XL46'S",
            variant: null,
            sizeValue: null,
            sizeUnit: null,
            packCount: 1,
            sizeLabel: null,
            packLabel: 'BAG',
            form: 'Pants',
          },
        ],
      }),
      'utf8'
    )

    let canonCalls = 0
    const mockCanon: CanonicalizationProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async canonicalizeBatch(req) {
        canonCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: req.promptVersion,
          thinkingLevel: 'low',
          items: [
            {
              extractionItemId: UUID_1,
              brand: 'Bango',
              name: 'Kecap Manis',
              variant: null,
              sizeValue: 520,
              sizeUnit: 'ml',
              packCount: 1,
              sizeLabel: '520 ml',
              packLabel: 'Pouch',
              form: null,
              isMultiSizeBundle: false,
              suggestedSplitSkus: [],
              notes: null,
            },
            {
              extractionItemId: UUID_2,
              brand: 'MamyPoko',
              name: 'Pants',
              variant: 'L / XL',
              sizeValue: null,
              sizeUnit: null,
              packCount: 1,
              sizeLabel: null,
              packLabel: 'Bag',
              form: 'Celana',
              isMultiSizeBundle: true,
              suggestedSplitSkus: [
                {
                  brand: 'MamyPoko',
                  name: 'Pants',
                  variant: 'L',
                  sizeValue: 52,
                  sizeUnit: 'pcs',
                  packCount: 1,
                  packLabel: 'Bag',
                  form: 'Celana',
                  shelfPriceIdr: null,
                  memberPriceIdr: null,
                },
                {
                  brand: 'MamyPoko',
                  name: 'Pants',
                  variant: 'XL',
                  sizeValue: 46,
                  sizeUnit: 'pcs',
                  packCount: 1,
                  packLabel: 'Bag',
                  form: 'Celana',
                  shelfPriceIdr: null,
                  memberPriceIdr: null,
                },
              ],
              notes: null,
            },
          ],
          usage: {
            inputTokens: 400,
            outputTokens: 180,
            thinkingTokens: 40,
            cachedInputTokens: 0,
            totalTokens: 620,
            estimatedCostUsd: 0.00225,
          },
          rawText: '{}',
        }
      },
    }

    // 1. --plan --dry-run makes 0 paid calls
    expect(
      await runRecanonicalizeProductsCli(
        ['--plan', '--dry-run', `--input=${inputPath}`, `--out-dir=${outDir}`],
        { canonicalizationProvider: mockCanon }
      )
    ).toBe(0)
    expect(canonCalls).toBe(0)

    // 2. --plan --confirm-paid writes diff (UUID_1 applyRecommended=true; UUID_2 multi-size -> applyRecommended=false!)
    const planRes = await planProductRecanonicalization({
      inputPath,
      outDir,
      dryRun: false,
      confirmPaid: true,
      canonicalizationProvider: mockCanon,
    })
    expect(canonCalls).toBe(1)
    expect(planRes.diff?.changedCount).toBe(2)
    expect(planRes.diff?.multiSizeFlaggedCount).toBe(1)
    expect(planRes.diff?.entries[0]!.applyRecommended).toBe(true)
    expect(planRes.diff?.entries[1]!.applyRecommended).toBe(false)

    // 3. --apply sends PATCH /api/admin/products/:productId for applyRecommended=true only
    const patches: Array<{ url: string; method?: string; origin?: string; body: unknown }> = []
    const applyRes = await applyProductRecanonicalization({
      diffPath: planRes.jsonPath!,
      baseUrl: 'https://admin.example.com',
      adminToken: 'admin-bearer-token',
      fetchFn: (async (url, init) => {
        patches.push({
          url: String(url),
          method: init?.method,
          origin: (init?.headers as Record<string, string>)?.Origin,
          body: JSON.parse(String(init?.body)),
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
    })

    expect(applyRes.applied).toBe(1)
    expect(applyRes.skipped).toBe(1)
    expect(applyRes.failed).toEqual([])
    expect(patches).toHaveLength(1)
    expect(patches[0]!).toEqual({
      url: `https://admin.example.com/api/admin/products/${UUID_1}`,
      method: 'PATCH',
      origin: 'https://admin.example.com',
      body: {
        expectedVersion: 3,
        brand: 'Bango',
        name: 'Kecap Manis',
        variant: null,
        sizeValue: 520,
        sizeUnit: 'ml',
        packCount: 1,
        sizeLabel: '520 ml',
        packLabel: 'Pouch',
        form: null,
      },
    })
  })

  it('resolves process.env.GEMINI_API_KEY in CLI --plan --confirm-paid and fails closed when unset or empty', async () => {
    const workDir = makeTempDir('rumaq-recanon-env-')
    const outDir = path.join(workDir, 'out')
    const inputPath = path.join(workDir, 'products.json')

    writeFileSync(
      inputPath,
      JSON.stringify({
        schemaVersion: 1,
        products: [
          {
            productId: UUID_1,
            version: 3,
            brand: 'Bango',
            name: 'BANGO KECAP MANIS PCH 520ML',
            variant: null,
            sizeValue: 520,
            sizeUnit: 'ml',
            packCount: 1,
            sizeLabel: '520ml',
            packLabel: 'pch',
            form: null,
          },
        ],
      }),
      'utf8'
    )

    const prevKey = process.env.GEMINI_API_KEY
    try {
      delete process.env.GEMINI_API_KEY

      let stderrMissing = ''
      const missingCode = await runRecanonicalizeProductsCli(
        ['--plan', '--confirm-paid', `--input=${inputPath}`, `--out-dir=${outDir}`],
        {
          stdout: () => {},
          stderr: (msg) => {
            stderrMissing += msg
          },
        }
      )
      expect(missingCode).toBe(1)
      expect(stderrMissing).toContain('GEMINI_API_KEY')

      process.env.GEMINI_API_KEY = 'env-gemini-recanon-key'

      let stderrExplicitEmpty = ''
      const emptyCode = await runRecanonicalizeProductsCli(
        ['--plan', '--confirm-paid', `--input=${inputPath}`, `--out-dir=${outDir}`],
        {
          apiKey: '',
          stdout: () => {},
          stderr: (msg) => {
            stderrExplicitEmpty += msg
          },
        }
      )
      expect(emptyCode).toBe(1)
      expect(stderrExplicitEmpty).toContain('GEMINI_API_KEY')

      const mockCanon: CanonicalizationProvider = {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async canonicalizeBatch(req) {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            promptVersion: req.promptVersion,
            thinkingLevel: 'low',
            items: [
              {
                extractionItemId: UUID_1,
                brand: 'Bango',
                name: 'Kecap Manis',
                variant: null,
                sizeValue: 520,
                sizeUnit: 'ml',
                packCount: 1,
                sizeLabel: '520 ml',
                packLabel: 'Pouch',
                form: null,
                isMultiSizeBundle: false,
                suggestedSplitSkus: [],
                notes: null,
              },
            ],
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thinkingTokens: 10,
              cachedInputTokens: 0,
              totalTokens: 160,
              estimatedCostUsd: 0.001,
            },
            rawText: '{}',
          }
        },
      }

      const canonFactorySpy = vi
        .spyOn(aiRegistry, 'createCanonicalizationProvider')
        .mockReturnValue(mockCanon)

      let stderrOk = ''
      const okCode = await runRecanonicalizeProductsCli(
        ['--plan', '--confirm-paid', `--input=${inputPath}`, `--out-dir=${outDir}`],
        {
          stdout: () => {},
          stderr: (msg) => {
            stderrOk += msg
          },
        }
      )
      expect(okCode).toBe(0)
      expect(stderrOk).toBe('')
      expect(canonFactorySpy).toHaveBeenCalledWith({ apiKey: 'env-gemini-recanon-key' })
    } finally {
      vi.restoreAllMocks()
      if (prevKey === undefined) {
        delete process.env.GEMINI_API_KEY
      } else {
        process.env.GEMINI_API_KEY = prevKey
      }
    }
  })
})
