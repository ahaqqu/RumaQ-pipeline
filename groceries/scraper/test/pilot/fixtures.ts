import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Decisions, GoogleGenAIInteraction } from '@google/genai'

import type {
  GoogleDecisionSdkClient,
  GoogleExtractionSdkClient,
} from '../../src/ai/google-ai-studio.js'
import type { ExtractedPagePayload } from '../../src/ai/ports.js'
import { createDecisionProvider, createExtractionProvider } from '../../src/ai/registry.js'
import { tempStateDir } from '../support/temp-dir.js'

export const TEST_SUBSET_PAGE_NUMBERS = [2, 3, 6, 8, 12, 13] as const

export interface PilotTestFixture {
  dir: string
  freezeDir: string
  outDir: string
  subsetPath: string
  manifestPath: string
  pageHashes: Map<number, string>
  imageBytesByPage: Map<number, Buffer>
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Creates an isolated off-repo synthetic 6-page freeze bundle & manifest fixture via `tempStateDir`. */
export async function createSyntheticPilotFixture(): Promise<PilotTestFixture> {
  const dir = await tempStateDir('pilot-fixture')
  const freezeDir = path.join(dir, 'freeze')
  const pagesDir = path.join(freezeDir, 'pages')
  const outDir = path.join(dir, 'out')
  mkdirSync(pagesDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })

  const pageHashes = new Map<number, string>()
  const imageBytesByPage = new Map<number, Buffer>()

  const katalogPages: Array<Record<string, unknown>> = []
  const promoKoranPages: Array<Record<string, unknown>> = []
  const subsetPages: Array<Record<string, unknown>> = []

  for (let p = 1; p <= 13; p += 1) {
    const hubSlug = p <= 11 ? 'katalog-super-hemat' : 'promo-koran'
    const hubPageNo = p <= 11 ? p : p - 11
    const sourceCampaignRef =
      hubSlug === 'katalog-super-hemat'
        ? 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-test'
        : 'superindo:jabodetabek-palembang:promo-koran:test-ssrk'
    const bytes = Buffer.from([
      0xff,
      0xd8,
      0xff,
      0xe0,
      ...Buffer.from(`synthetic-superindo-page-${p}`),
      0xff,
      0xd9,
    ])
    const hash = sha256(bytes)
    const width = p >= 12 ? 2300 : 800
    const height = p >= 12 ? 2600 : 1131

    const manifestPage = {
      pageNo: p,
      hubPageNo,
      sourceUrl: `https://www.superindo.co.id/promosi/${hubSlug}/`,
      imageUrl: `https://www.superindo.co.id/images/test-page-${p}.jpg`,
      attribution: 'Superindo Indonesia',
      sha256Hex: hash,
      sizeBytes: bytes.length,
      mimeType: 'image/jpeg',
      width,
      height,
      caption: p >= 12 ? `SSRK 7-10 des ${hubPageNo}` : null,
    }

    if (hubSlug === 'katalog-super-hemat') {
      katalogPages.push(manifestPage)
    } else {
      promoKoranPages.push(manifestPage)
    }

    if ((TEST_SUBSET_PAGE_NUMBERS as readonly number[]).includes(p)) {
      writeFileSync(path.join(pagesDir, `${hash}.jpg`), bytes)
      pageHashes.set(p, hash)
      imageBytesByPage.set(p, bytes)
      subsetPages.push({
        pageNo: p,
        hubPageNo,
        hubSlug,
        sourceCampaignRef,
        goldFile: `labels/page-${String(p).padStart(2, '0')}.gold.json`,
        sourceUrl: manifestPage.sourceUrl,
        imageUrl: manifestPage.imageUrl,
        attribution: 'Superindo Indonesia',
        sha256Hex: hash,
        sizeBytes: bytes.length,
        mimeType: 'image/jpeg',
        width,
        height,
        caption: manifestPage.caption,
      })
    }
  }

  const manifestObj = {
    schemaVersion: 1,
    storeCode: 'superindo-jabodetabek-palembang',
    retailerSlug: 'superindo',
    regionCode: 'jabodetabek-palembang',
    capturedAtUtc: '2026-12-08T11:45:31.303Z',
    capturedDateWib: '2026-12-08',
    pipelineReleaseRef: 'rumaq-pipeline@test',
    replayMode: false,
    coverageStatus: 'captured_pending_extraction',
    totalDiscoveredPages: 13,
    maxPagesBudget: 40,
    sentinels: [],
    hubs: [
      {
        hubSlug: 'katalog-super-hemat',
        hubUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-test',
        title: 'Katalog Super Hemat',
        validity: {
          status: 'missing',
          rawText: null,
          validFrom: null,
          validUntilInclusive: null,
          reason: 'printed on brochure pages',
        },
        pages: katalogPages,
      },
      {
        hubSlug: 'promo-koran',
        hubUrl: 'https://www.superindo.co.id/promosi/promo-koran/',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:promo-koran:test-ssrk',
        title: 'Promo Koran',
        validity: {
          status: 'parsed',
          rawText: 'SSRK 7-10 des 1',
          validFrom: '2026-12-07',
          validUntilInclusive: '2026-12-10',
          reason: null,
        },
        pages: promoKoranPages,
      },
    ],
  }

  const manifestPath = path.join(dir, 'manifest.json')
  const manifestText = `${JSON.stringify(manifestObj, null, 2)}\n`
  writeFileSync(manifestPath, manifestText, 'utf8')

  const subsetObj = {
    schemaVersion: 1,
    campaignIdRef: 'superindo-campaign-a-gold-subset-6',
    storeCode: 'superindo-jabodetabek-palembang',
    retailerSlug: 'superindo',
    regionCode: 'jabodetabek-palembang',
    manifestSha256Hex: sha256(manifestText),
    labelingGuideVersion: 'v1.1',
    provenance: 'ai_draft_human_verified',
    draftModel: 'gemini-4-hydrogen',
    draftThinkingLevel: 'high',
    totalPages: 6,
    pages: subsetPages,
  }

  const subsetPath = path.join(dir, 'gold-subset-6.json')
  writeFileSync(subsetPath, `${JSON.stringify(subsetObj, null, 2)}\n`, 'utf8')

  return {
    dir,
    freezeDir,
    outDir,
    subsetPath,
    manifestPath,
    pageHashes,
    imageBytesByPage,
  }
}

export function makeSamplePayload(pageNo: number, thinkingLevel: string): ExtractedPagePayload {
  const isMediumDiff = thinkingLevel === 'medium' && pageNo === 2
  const isQuarantinedPage = pageNo === 6
  return {
    printedPageValidity:
      pageNo <= 11
        ? {
            rawText: '7 - 13 Des 2026',
            validFrom: '2026-12-07',
            validUntilInclusive: '2026-12-13',
          }
        : null,
    pageType: pageNo >= 12 ? 'promo_koran' : 'product_grid',
    regions: {
      pricedTiles: [
        {
          name: `Bango Kecap Manis P${pageNo}`,
          brand: isMediumDiff ? null : 'Bango',
          size: { raw: '950gr', value: 950, unit: 'g' },
          pack: 'pch',
          form: 'refill',
          variant: null,
          priceRoles: [
            {
              basis: 'shelf',
              amountIdr: isMediumDiff ? 25900 : 24900,
              literalPriceText: isMediumDiff ? 'Rp 25.900' : 'Rp 24.900',
              perUnitBasis: null,
            },
            {
              basis: 'member',
              amountIdr: 22900,
              literalPriceText: 'Rp 22.900',
              perUnitBasis: null,
            },
          ],
          memberPrice: {
            amountIdr: 22900,
            literalPriceText: 'Rp 22.900',
            program: 'My Super Indo',
          },
          originalPrice: {
            amountIdr: 31900,
            literalPriceText: 'Rp 31.900',
            referenceBasis: 'printed_original',
          },
          promoConditions: {
            promoLabels: ['Harga Spesial'],
            multiBuy: null,
            paymentOrChannelCondition: null,
            regionalNote: null,
          },
          quantityLimit: {
            maxQty: 4,
            unit: 'pch',
            scope: 'per_transaction',
            literalText: 'maks. 4 pch/struk',
          },
          validDates: null,
          expectedDisposition: isQuarantinedPage ? 'quarantined' : 'accepted',
          expectedReasonCode: isQuarantinedPage ? 'harga_mulai_unresolved_variant' : null,
          notes: null,
        },
        ...(thinkingLevel === 'high' && pageNo === 3
          ? [
              {
                name: 'Ikan Bawal Hitam',
                brand: null,
                size: { raw: '100g', value: 100, unit: 'g' },
                pack: '100g',
                form: null,
                variant: null,
                priceRoles: [
                  {
                    basis: 'shelf' as const,
                    amountIdr: 8590,
                    literalPriceText: 'Rp 8.590 /100g',
                    perUnitBasis: '100g',
                  },
                ],
                memberPrice: null,
                originalPrice: null,
                promoConditions: {
                  promoLabels: [],
                  multiBuy: null,
                  paymentOrChannelCondition: null,
                  regionalNote: null,
                },
                quantityLimit: null,
                validDates: null,
                expectedDisposition: 'accepted' as const,
                expectedReasonCode: null,
                notes: null,
              },
            ]
          : []),
      ],
      noPriceRegions: [
        {
          category: 'validity_header',
          literalText: `Header Page ${pageNo}`,
        },
      ],
      deliberateOmissions: [],
    },
  }
}

export function createMockExtractionProvider(options?: {
  onCall?: (params: { thinkingLevel: string; prompt: string }) => void
  usage?: {
    total_input_tokens?: number
    total_output_tokens?: number
    total_thought_tokens?: number
    total_cached_tokens?: number
  }
}) {
  const calls: Array<{ thinkingLevel: string; prompt: string }> = []
  const client: GoogleExtractionSdkClient = {
    interactions: {
      async create(params) {
        const parts = Array.isArray(params.input) ? params.input : []
        const textPart = parts.find((p) => typeof p === 'object' && p !== null && p.type === 'text')
        const prompt = textPart && 'text' in textPart ? String(textPart.text) : ''
        const pageMatch = /- Page No:\s*(\d+)/.exec(prompt)
        const pageNo = pageMatch ? Number(pageMatch[1]) : 2
        const thinkingLevel = String(params.generation_config?.thinking_level ?? 'high')
        calls.push({ thinkingLevel, prompt })
        options?.onCall?.({ thinkingLevel, prompt })

        const payload = makeSamplePayload(pageNo, thinkingLevel)
        return {
          id: `mock-int-${pageNo}-${thinkingLevel}`,
          status: 'completed',
          output_text: JSON.stringify(payload),
          steps: [],
          usage: {
            total_input_tokens: options?.usage?.total_input_tokens ?? 10_000,
            total_output_tokens: options?.usage?.total_output_tokens ?? 1_000,
            total_thought_tokens: options?.usage?.total_thought_tokens ?? 500,
            total_cached_tokens: options?.usage?.total_cached_tokens ?? 2_000,
            total_tokens: 11_500,
          },
        } satisfies Pick<
          GoogleGenAIInteraction,
          'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'
        >
      },
    },
  }

  return {
    calls,
    provider: createExtractionProvider({
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      client,
    }),
  }
}

export function createMockDecisionProvider(options?: {
  answerResolver?: (
    input: string,
    index: number
  ) => {
    choice: string
    confidence: number
  }
}) {
  let index = 0
  const calls: string[] = []
  const client: GoogleDecisionSdkClient = {
    decisions: {
      async create(params) {
        const input = String(params.input)
        calls.push(input)
        const resolved = options?.answerResolver
          ? options.answerResolver(input, index)
          : { choice: Object.keys(params.questions.kategori?.criteria ?? {})[0]!, confidence: 0.96 }
        index += 1

        return {
          answers: {
            kategori: {
              type: 'choice',
              choice: resolved.choice,
              confidence: resolved.confidence,
              probabilities: {
                [resolved.choice]: resolved.confidence,
              },
            },
          },
          usage: {
            total_input_tokens: 1_500,
            total_output_tokens: 0,
            total_thought_tokens: 0,
            total_cached_tokens: 0,
            total_tokens: 1_500,
          },
        } as unknown as Decisions.CreateDecisionResponse
      },
    },
  }

  return {
    calls,
    provider: createDecisionProvider({
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      client,
    }),
  }
}
