// Atomic local spool & fail-closed quarantine for Phase 5 extract/reprocess runs.
// Layout:
//   <state-dir>/v2-spool/<runId>/
//     checkpoint.json
//     pages/page-NN.raw.json + pages/page-NN.sha256
//     enrichment/<key>.json + enrichment/<key>.sha256
// Corrupt artifacts are moved intact to:
//   <state-dir>/v2-quarantine/<runId>/<timestamp>-<filename>
// and reported to POST /internal/v1/runs/:runId/quarantine before exiting non-zero.

import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import * as v from 'valibot'
import {
  brandMatchStatusSchema,
  canonicalizedItemInputSchema,
  categoryInputModalitySchema,
  evidenceMimeTypeSchema,
  imageKindSchema,
  providerCallStatusSchema,
  providerCallTelemetrySchema,
  quarantineRunRequestSchema,
  rawExtractionParseStatusSchema,
  sha256HexSchema,
  storeCodeSchema,
  thinkingLevelSchema,
  uuidSchema,
  type QuarantineCorruptionKind,
} from '@rumaq/contract-v2'
import { printedPageValiditySchema } from '../../gold/schema.js'
import type { V2InternalClient } from '../discovery/v2-client.js'
import { writeFileAtomic } from '../util/io.js'

const positiveIntSchema = v.pipe(v.number(), v.integer(), v.minValue(1))
const nonNegativeIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0))
const nonEmptyStringSchema = v.pipe(v.string(), v.minLength(1))

export const spoolUsageSchema = v.strictObject({
  inputTokens: nonNegativeIntSchema,
  outputTokens: nonNegativeIntSchema,
  thinkingTokens: nonNegativeIntSchema,
  cachedInputTokens: nonNegativeIntSchema,
  totalTokens: nonNegativeIntSchema,
  estimatedCostUsd: v.nullable(v.pipe(v.number(), v.finite(), v.minValue(0))),
})

export const spooledPageRawSchema = v.strictObject({
  schemaVersion: v.literal(1),
  runId: uuidSchema,
  revisionId: uuidSchema,
  pageNo: positiveIntSchema,
  provider: nonEmptyStringSchema,
  model: nonEmptyStringSchema,
  promptVersion: nonEmptyStringSchema,
  thinkingLevel: v.picklist(['minimal', 'low', 'medium', 'high', 'xhigh']),
  rawText: v.string(),
  rawTextSha256Hex: sha256HexSchema,
  interactionId: v.nullable(v.string()),
  usage: spoolUsageSchema,
  latencyMs: nonNegativeIntSchema,
  parseStatus: rawExtractionParseStatusSchema,
  parseError: v.nullable(v.string()),
  recordedAtUtc: nonEmptyStringSchema,
})

export type SpooledPageRaw = v.InferOutput<typeof spooledPageRawSchema>

export const enrichmentTargetProductInputSchema = v.strictObject({
  name: nonEmptyStringSchema,
  brand: v.nullable(v.string()),
  sizeLabel: v.nullable(v.string()),
  packLabel: v.nullable(v.string()),
  variant: v.nullable(v.string()),
  form: v.optional(v.nullable(v.string())),
})

export type EnrichmentTargetProductInput = v.InferOutput<typeof enrichmentTargetProductInputSchema>

const box2dTupleSchema = v.tuple([v.number(), v.number(), v.number(), v.number()])

export const pendingEnrichmentTargetSchema = v.strictObject({
  key: nonEmptyStringSchema,
  spoolKey: v.pipe(v.string(), v.regex(/^[a-z0-9_-]+$/)),
  kind: v.picklist(['category', 'image']),
  targetType: v.picklist(['product', 'extraction_item']),
  targetId: uuidSchema,
  productInput: enrichmentTargetProductInputSchema,
  pageNo: v.optional(v.nullable(positiveIntSchema)),
  box2d: v.optional(v.nullable(box2dTupleSchema)),
  extractionItemId: v.optional(v.nullable(uuidSchema)),
})

export type PendingEnrichmentTarget = v.InferOutput<typeof pendingEnrichmentTargetSchema>

export const spooledCategoryRetryResultSchema = v.strictObject({
  provider: nonEmptyStringSchema,
  model: nonEmptyStringSchema,
  questionId: nonEmptyStringSchema,
  choice: nonEmptyStringSchema,
  confidence: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  probabilities: v.record(v.string(), v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  usage: spoolUsageSchema,
  latencyMs: nonNegativeIntSchema,
  recordedAtUtc: nonEmptyStringSchema,
})

export type SpooledCategoryRetryResult = v.InferOutput<typeof spooledCategoryRetryResultSchema>

export const spooledCategoryEnrichmentSchema = v.strictObject({
  schemaVersion: v.literal(1),
  kind: v.literal('category'),
  spoolKey: v.pipe(v.string(), v.regex(/^[a-z0-9_-]+$/)),
  runId: uuidSchema,
  targetType: v.picklist(['product', 'extraction_item']),
  targetId: uuidSchema,
  productInput: enrichmentTargetProductInputSchema,
  provider: nonEmptyStringSchema,
  model: nonEmptyStringSchema,
  questionId: nonEmptyStringSchema,
  choice: nonEmptyStringSchema,
  confidence: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  probabilities: v.record(v.string(), v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  usage: spoolUsageSchema,
  latencyMs: nonNegativeIntSchema,
  winningModality: v.optional(categoryInputModalitySchema),
  retryResult: v.optional(v.nullable(spooledCategoryRetryResultSchema)),
  recordedAtUtc: nonEmptyStringSchema,
})

export type SpooledCategoryEnrichment = v.InferOutput<typeof spooledCategoryEnrichmentSchema>

export const spooledCanonicalizationEnrichmentSchema = v.strictObject({
  schemaVersion: v.literal(1),
  kind: v.literal('canonicalization'),
  spoolKey: v.pipe(v.string(), v.regex(/^[a-z0-9_-]+$/)),
  runId: uuidSchema,
  revisionId: uuidSchema,
  batchKey: nonEmptyStringSchema,
  provider: nonEmptyStringSchema,
  model: nonEmptyStringSchema,
  promptVersion: nonEmptyStringSchema,
  thinkingLevel: v.picklist(['minimal', 'low', 'medium', 'high', 'xhigh']),
  status: providerCallStatusSchema,
  errorMessage: v.nullable(v.string()),
  rawText: v.string(),
  interactionId: v.nullable(v.string()),
  inputItemIds: v.array(uuidSchema),
  items: v.array(canonicalizedItemInputSchema),
  usage: spoolUsageSchema,
  latencyMs: nonNegativeIntSchema,
  recordedAtUtc: nonEmptyStringSchema,
})

export type SpooledCanonicalizationEnrichment = v.InferOutput<
  typeof spooledCanonicalizationEnrichmentSchema
>

export const spooledImageCandidateEntrySchema = v.strictObject({
  source: v.picklist(['open_food_facts', 'gemini_search_grounding']),
  sourceUrl: nonEmptyStringSchema,
  attribution: nonEmptyStringSchema,
  imageKind: imageKindSchema,
  brandMatchStatus: brandMatchStatusSchema,
  sourceBrand: v.nullable(v.string()),
  sha256Hex: sha256HexSchema,
  mimeType: evidenceMimeTypeSchema,
  sizeBytes: positiveIntSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
  bytesBase64: nonEmptyStringSchema,
})

export const spooledImageGroundingTelemetrySchema = v.strictObject({
  model: nonEmptyStringSchema,
  thinkingLevel: v.optional(thinkingLevelSchema),
  externalInteractionId: v.nullable(v.string()),
  providerCall: providerCallTelemetrySchema,
})

export const spooledRejectedCandidateSchema = v.strictObject({
  sourceUrl: nonEmptyStringSchema,
  reason: nonEmptyStringSchema,
})

export type SpooledRejectedCandidate = v.InferOutput<typeof spooledRejectedCandidateSchema>

export const spooledImageEnrichmentSchema = v.strictObject({
  schemaVersion: v.literal(1),
  kind: v.literal('image'),
  spoolKey: v.pipe(v.string(), v.regex(/^[a-z0-9_-]+$/)),
  runId: uuidSchema,
  targetType: v.picklist(['product', 'extraction_item']),
  targetId: uuidSchema,
  productInput: enrichmentTargetProductInputSchema,
  candidates: v.array(spooledImageCandidateEntrySchema),
  usedGroundingFallback: v.boolean(),
  groundingSkippedReason: v.nullable(
    v.picklist(['off_had_candidates', 'no_provider', 'max_grounding_calls_reached'])
  ),
  groundingTelemetry: v.nullable(spooledImageGroundingTelemetrySchema),
  rejectedCandidates: v.optional(v.array(spooledRejectedCandidateSchema)),
  recordedAtUtc: nonEmptyStringSchema,
})

export type SpooledImageEnrichment = v.InferOutput<typeof spooledImageEnrichmentSchema>

export const spooledEnrichmentSchema = v.variant('kind', [
  spooledCanonicalizationEnrichmentSchema,
  spooledCategoryEnrichmentSchema,
  spooledImageEnrichmentSchema,
])

export type SpooledEnrichment = v.InferOutput<typeof spooledEnrichmentSchema>

export const pendingCanonicalizationItemSchema = v.strictObject({
  extractionItemId: uuidSchema,
  pageNo: positiveIntSchema,
  tileNo: positiveIntSchema,
  rawName: nonEmptyStringSchema,
  rawBrand: v.nullable(v.string()),
  sizeRaw: v.nullable(v.string()),
  sizeValue: v.nullable(v.number()),
  sizeUnit: v.nullable(v.string()),
  pack: v.nullable(v.string()),
  form: v.nullable(v.string()),
  variant: v.nullable(v.string()),
  shelfPriceIdr: v.nullable(v.number()),
  memberPriceIdr: v.nullable(v.number()),
  promoLabels: v.array(v.string()),
  notes: v.nullable(v.string()),
})

export type PendingCanonicalizationItem = v.InferOutput<typeof pendingCanonicalizationItemSchema>

export const spoolCheckpointSchema = v.strictObject({
  schemaVersion: v.literal(1),
  runId: uuidSchema,
  revisionId: uuidSchema,
  commandKind: v.picklist(['extract', 'reprocess']),
  storeCode: storeCodeSchema,
  promptVersionId: uuidSchema,
  extractionModelReleaseId: uuidSchema,
  pipelineReleaseId: uuidSchema,
  canonicalizerPromptVersionId: v.optional(v.nullable(uuidSchema)),
  canonicalizerModelReleaseId: v.optional(v.nullable(uuidSchema)),
  decisionModelReleaseId: v.nullable(uuidSchema),
  groundingModelReleaseId: v.nullable(uuidSchema),
  ackedPageNos: v.array(positiveIntSchema),
  failedPageNos: v.array(positiveIntSchema),
  pageTileCounts: v.record(v.string(), nonNegativeIntSchema),
  pendingCanonicalizationItems: v.optional(v.array(pendingCanonicalizationItemSchema)),
  ackedCanonicalizationBatchKeys: v.optional(v.array(nonEmptyStringSchema)),
  ackedEnrichmentKeys: v.array(nonEmptyStringSchema),
  pendingEnrichmentTargets: v.array(pendingEnrichmentTargetSchema),
  inferredCoverValidity: v.optional(v.nullable(printedPageValiditySchema)),
  tilesDeclared: v.boolean(),
  updatedAtUtc: nonEmptyStringSchema,
})

export type SpoolCheckpoint = v.InferOutput<typeof spoolCheckpointSchema>

export class SpoolQuarantineError extends Error {
  readonly runId: string
  readonly quarantinedPath: string
  readonly kind: QuarantineCorruptionKind
  readonly pageRef: string
  readonly declaredSha256Hex: string | null
  readonly computedSha256Hex: string | null

  constructor(params: {
    message: string
    runId: string
    quarantinedPath: string
    kind: QuarantineCorruptionKind
    pageRef: string
    declaredSha256Hex?: string | null
    computedSha256Hex?: string | null
    cause?: unknown
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined)
    this.name = 'SpoolQuarantineError'
    this.runId = params.runId
    this.quarantinedPath = params.quarantinedPath
    this.kind = params.kind
    this.pageRef = params.pageRef
    this.declaredSha256Hex = params.declaredSha256Hex ?? null
    this.computedSha256Hex = params.computedSha256Hex ?? null
  }
}

export function sha256TextHex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sha256BufferHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function padPageNo(pageNo: number): string {
  return String(pageNo).padStart(2, '0')
}

export function spoolRunDir(stateDir: string, runId: string): string {
  v.parse(uuidSchema, runId)
  return path.join(stateDir, 'v2-spool', runId)
}

export function quarantineRunDir(stateDir: string, runId: string): string {
  v.parse(uuidSchema, runId)
  return path.join(stateDir, 'v2-quarantine', runId)
}

export function checkpointPath(stateDir: string, runId: string): string {
  return path.join(spoolRunDir(stateDir, runId), 'checkpoint.json')
}

export function pageRawSpoolPath(stateDir: string, runId: string, pageNo: number): string {
  return path.join(spoolRunDir(stateDir, runId), 'pages', `page-${padPageNo(pageNo)}.raw.json`)
}

export function pageShaSpoolPath(stateDir: string, runId: string, pageNo: number): string {
  return path.join(spoolRunDir(stateDir, runId), 'pages', `page-${padPageNo(pageNo)}.sha256`)
}

export function enrichmentJsonSpoolPath(stateDir: string, runId: string, spoolKey: string): string {
  return path.join(spoolRunDir(stateDir, runId), 'enrichment', `${spoolKey}.json`)
}

export function enrichmentShaSpoolPath(stateDir: string, runId: string, spoolKey: string): string {
  return path.join(spoolRunDir(stateDir, runId), 'enrichment', `${spoolKey}.sha256`)
}

function formatQuarantineTimestamp(now: Date): string {
  return now.toISOString().replaceAll(':', '-').replaceAll('.', '-')
}

async function moveFileIntact(sourcePath: string, targetPath: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  try {
    await rename(sourcePath, targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
      await copyFile(sourcePath, targetPath)
      await unlink(sourcePath)
      return
    }
    throw error
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Fail-closed quarantine helper:
 * 1. Moves the corrupt spool file intact to `<state-dir>/v2-quarantine/<runId>/<timestamp>-<filename>`.
 * 2. Calls `POST /internal/v1/runs/:runId/quarantine`.
 * 3. Throws `SpoolQuarantineError` so the run aborts non-zero.
 */
export async function quarantineCorruptSpoolFile(options: {
  stateDir: string
  runId: string
  corruptFilePath: string
  kind: QuarantineCorruptionKind
  pageRef: string
  revisionId?: string
  pageNo?: number
  declaredSha256Hex?: string | null
  computedSha256Hex?: string | null
  reason: string
  client?: V2InternalClient | null
  now?: () => Date
}): Promise<never> {
  const nowDate = (options.now ?? (() => new Date()))()
  const stamp = formatQuarantineTimestamp(nowDate)
  const fileName = path.basename(options.corruptFilePath)
  const destPath = path.join(
    quarantineRunDir(options.stateDir, options.runId),
    `${stamp}-${fileName}`
  )

  if (await pathExists(options.corruptFilePath)) {
    const st = await lstat(options.corruptFilePath)
    if (st.isFile() || st.isSymbolicLink()) {
      await moveFileIntact(options.corruptFilePath, destPath)
    }
  }

  if (options.client) {
    const body = v.parse(quarantineRunRequestSchema, {
      kind: options.kind,
      pageRef: options.pageRef,
      ...(options.declaredSha256Hex ? { declaredSha256Hex: options.declaredSha256Hex } : {}),
      ...(options.computedSha256Hex ? { computedSha256Hex: options.computedSha256Hex } : {}),
      ...(options.revisionId ? { revisionId: options.revisionId } : {}),
      ...(options.pageNo !== undefined ? { pageNo: options.pageNo } : {}),
      detail: {
        reason: options.reason,
        quarantinedPath: destPath,
      },
    })
    await options.client.quarantineRun(options.runId, body).catch(() => undefined)
  }

  throw new SpoolQuarantineError({
    message: `Quarantined corrupt spool file ${options.corruptFilePath} -> ${destPath}: ${options.reason}`,
    runId: options.runId,
    quarantinedPath: destPath,
    kind: options.kind,
    pageRef: options.pageRef,
    declaredSha256Hex: options.declaredSha256Hex ?? null,
    computedSha256Hex: options.computedSha256Hex ?? null,
  })
}

async function readVerifiedJsonWithSidecar<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
>(options: {
  stateDir: string
  runId: string
  revisionId?: string
  pageNo?: number
  jsonPath: string
  shaPath: string
  pageRef: string
  schema: TSchema
  client?: V2InternalClient | null
  now?: () => Date
}): Promise<v.InferOutput<TSchema>> {
  const { jsonPath, shaPath, stateDir, runId, pageRef, client, now } = options

  const jsonExists = await pathExists(jsonPath)
  const shaExists = await pathExists(shaPath)

  if (!jsonExists && shaExists) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: shaPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      reason: `Missing spool payload file for sidecar ${path.basename(shaPath)}`,
      client,
      now,
    })
  }

  if (jsonExists && !shaExists) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: jsonPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      reason: `Missing .sha256 sidecar for ${path.basename(jsonPath)}`,
      client,
      now,
    })
  }

  const shaStat = await lstat(shaPath)
  if (shaStat.isSymbolicLink() || !shaStat.isFile()) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: shaPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      reason: `Sidecar ${path.basename(shaPath)} is not a regular file`,
      client,
      now,
    })
  }

  const rawShaContent = await readFile(shaPath, 'utf8')
  const trimmedSha = rawShaContent.trim().split(/\s+/)[0] ?? ''
  const parsedSha = v.safeParse(sha256HexSchema, trimmedSha)
  if (!parsedSha.success) {
    throw await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: shaPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      reason: `Invalid SHA-256 format in ${path.basename(shaPath)}`,
      client,
      now,
    })
  }
  const declaredSha = parsedSha.output

  const jsonStat = await lstat(jsonPath)
  if (jsonStat.isSymbolicLink() || !jsonStat.isFile()) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: jsonPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      declaredSha256Hex: declaredSha,
      reason: `Spool file ${path.basename(jsonPath)} is not a regular file`,
      client,
      now,
    })
  }

  const jsonBytes = await readFile(jsonPath)
  const computedSha = sha256BufferHex(jsonBytes)
  if (computedSha !== declaredSha) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: jsonPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      declaredSha256Hex: declaredSha,
      computedSha256Hex: computedSha,
      reason: `SHA-256 mismatch for ${path.basename(jsonPath)}: expected ${declaredSha}, computed ${computedSha}`,
      client,
      now,
    })
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(jsonBytes.toString('utf8'))
  } catch (error) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: jsonPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      declaredSha256Hex: declaredSha,
      computedSha256Hex: computedSha,
      reason: `Invalid JSON in ${path.basename(jsonPath)}: ${error instanceof Error ? error.message : String(error)}`,
      client,
      now,
    })
  }

  const validated = v.safeParse(options.schema, decoded)
  if (!validated.success) {
    await quarantineCorruptSpoolFile({
      stateDir,
      runId,
      corruptFilePath: jsonPath,
      kind: 'spool_corrupted',
      pageRef,
      revisionId: options.revisionId,
      pageNo: options.pageNo,
      declaredSha256Hex: declaredSha,
      computedSha256Hex: computedSha,
      reason: `Schema validation failed for ${path.basename(jsonPath)}`,
      client,
      now,
    })
  }

  return validated.output
}

export interface LoadedRunSpool {
  checkpoint: SpoolCheckpoint | null
  pages: Map<number, SpooledPageRaw>
  enrichments: Map<string, SpooledEnrichment>
}

const PAGE_RAW_RE = /^page-(\d+)\.raw\.json$/
const PAGE_SHA_RE = /^page-(\d+)\.sha256$/
const ENRICH_JSON_RE = /^([a-z0-9_-]+)\.json$/
const ENRICH_SHA_RE = /^([a-z0-9_-]+)\.sha256$/

/**
 * Loads and cryptographically verifies all existing spool artifacts for `runId`.
 * Any corrupt JSON, schema mismatch, missing sidecar, or SHA-256 mismatch is
 * quarantined fail-closed before returning.
 */
export async function loadAndVerifyRunSpool(options: {
  stateDir: string
  runId: string
  revisionId: string
  commandKind?: 'extract' | 'reprocess'
  client?: V2InternalClient | null
  now?: () => Date
}): Promise<LoadedRunSpool> {
  const { stateDir, runId, revisionId, commandKind, client, now } = options
  const rootDir = spoolRunDir(stateDir, runId)
  const pages = new Map<number, SpooledPageRaw>()
  const enrichments = new Map<string, SpooledEnrichment>()

  if (!(await pathExists(rootDir))) {
    return { checkpoint: null, pages, enrichments }
  }

  let checkpoint: SpoolCheckpoint | null = null
  const cpPath = checkpointPath(stateDir, runId)
  if (await pathExists(cpPath)) {
    const st = await lstat(cpPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      await quarantineCorruptSpoolFile({
        stateDir,
        runId,
        corruptFilePath: cpPath,
        kind: 'spool_corrupted',
        pageRef: `run:${runId}:checkpoint`,
        revisionId,
        reason: 'checkpoint.json is not a regular file',
        client,
        now,
      })
    }
    const rawCp = await readFile(cpPath, 'utf8')
    let decodedCp: unknown
    try {
      decodedCp = JSON.parse(rawCp)
    } catch (error) {
      await quarantineCorruptSpoolFile({
        stateDir,
        runId,
        corruptFilePath: cpPath,
        kind: 'spool_corrupted',
        pageRef: `run:${runId}:checkpoint`,
        revisionId,
        reason: `Corrupt JSON in checkpoint.json: ${error instanceof Error ? error.message : String(error)}`,
        client,
        now,
      })
    }
    const parsedCp = v.safeParse(spoolCheckpointSchema, decodedCp)
    if (!parsedCp.success) {
      throw await quarantineCorruptSpoolFile({
        stateDir,
        runId,
        corruptFilePath: cpPath,
        kind: 'spool_corrupted',
        pageRef: `run:${runId}:checkpoint`,
        revisionId,
        reason: 'Schema validation failed for checkpoint.json',
        client,
        now,
      })
    }
    const validCp = parsedCp.output
    if (
      validCp.runId !== runId ||
      validCp.revisionId !== revisionId ||
      (commandKind !== undefined && validCp.commandKind !== commandKind)
    ) {
      await quarantineCorruptSpoolFile({
        stateDir,
        runId,
        corruptFilePath: cpPath,
        kind: 'spool_corrupted',
        pageRef: `run:${runId}:checkpoint`,
        revisionId,
        reason: `checkpoint.json identity mismatch (expected runId=${runId}, revisionId=${revisionId}${commandKind !== undefined ? `, commandKind=${commandKind}` : ''})`,
        client,
        now,
      })
    }
    checkpoint = validCp
  }

  const pagesDir = path.join(rootDir, 'pages')
  if (await pathExists(pagesDir)) {
    const pageNumbers = new Set<number>()
    const entries = (await readdir(pagesDir)).sort()
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const rawMatch = PAGE_RAW_RE.exec(entry)
      if (rawMatch) {
        pageNumbers.add(Number(rawMatch[1]))
        continue
      }
      const shaMatch = PAGE_SHA_RE.exec(entry)
      if (shaMatch) {
        pageNumbers.add(Number(shaMatch[1]))
        continue
      }
    }

    for (const pageNo of [...pageNumbers].sort((a, b) => a - b)) {
      const rawPath = pageRawSpoolPath(stateDir, runId, pageNo)
      const shaPath = pageShaSpoolPath(stateDir, runId, pageNo)
      const spooled = await readVerifiedJsonWithSidecar({
        stateDir,
        runId,
        revisionId,
        pageNo,
        jsonPath: rawPath,
        shaPath,
        pageRef: `revision:${revisionId}:page:${pageNo}`,
        schema: spooledPageRawSchema,
        client,
        now,
      })
      if (
        spooled.runId !== runId ||
        spooled.revisionId !== revisionId ||
        spooled.pageNo !== pageNo
      ) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: rawPath,
          kind: 'spool_corrupted',
          pageRef: `revision:${revisionId}:page:${pageNo}`,
          revisionId,
          pageNo,
          reason: `Spooled page metadata mismatch in ${path.basename(rawPath)}`,
          client,
          now,
        })
      }
      if (sha256TextHex(spooled.rawText) !== spooled.rawTextSha256Hex) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: rawPath,
          kind: 'spool_corrupted',
          pageRef: `revision:${revisionId}:page:${pageNo}`,
          revisionId,
          pageNo,
          declaredSha256Hex: spooled.rawTextSha256Hex,
          computedSha256Hex: sha256TextHex(spooled.rawText),
          reason: `rawTextSha256Hex mismatch inside ${path.basename(rawPath)}`,
          client,
          now,
        })
      }
      pages.set(pageNo, spooled)
    }
  }

  const enrichDir = path.join(rootDir, 'enrichment')
  if (await pathExists(enrichDir)) {
    const spoolKeys = new Set<string>()
    const entries = (await readdir(enrichDir)).sort()
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const jsonMatch = ENRICH_JSON_RE.exec(entry)
      if (jsonMatch) {
        spoolKeys.add(jsonMatch[1]!)
        continue
      }
      const shaMatch = ENRICH_SHA_RE.exec(entry)
      if (shaMatch) {
        spoolKeys.add(shaMatch[1]!)
        continue
      }
    }

    for (const spoolKey of [...spoolKeys].sort()) {
      const jsonPath = enrichmentJsonSpoolPath(stateDir, runId, spoolKey)
      const shaPath = enrichmentShaSpoolPath(stateDir, runId, spoolKey)
      const spooled = await readVerifiedJsonWithSidecar({
        stateDir,
        runId,
        revisionId,
        jsonPath,
        shaPath,
        pageRef: `enrichment:${spoolKey}`,
        schema: spooledEnrichmentSchema,
        client,
        now,
      })
      if (spooled.runId !== runId || spooled.spoolKey !== spoolKey) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: jsonPath,
          kind: 'spool_corrupted',
          pageRef: `enrichment:${spoolKey}`,
          revisionId,
          reason: `Spooled enrichment metadata mismatch in ${path.basename(jsonPath)}`,
          client,
          now,
        })
      }
      enrichments.set(spoolKey, spooled)
    }
  }

  // Verify every page recorded as acked in checkpoint actually has a valid spooled page
  // (unless it was already extracted on the server before this run, which is checked by caller
  // only when absent from checkpoint.ackedPageNos — any page in checkpoint.ackedPageNos
  // written by this run must be backed by a valid spool artifact if present, or wait:
  // if checkpoint lists pageNo and it wasn't on disk, don't silently trust missing spool).
  if (checkpoint) {
    for (const pageNo of checkpoint.ackedPageNos) {
      if (!pages.has(pageNo)) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: cpPath,
          kind: 'spool_corrupted',
          pageRef: `revision:${revisionId}:page:${pageNo}`,
          revisionId,
          pageNo,
          reason: `checkpoint.json marks page ${pageNo} acked, but pages/page-${padPageNo(pageNo)}.raw.json is missing`,
          client,
          now,
        })
      }
    }
    for (const ackedKey of checkpoint.ackedEnrichmentKeys) {
      if (!enrichments.has(ackedKey)) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: cpPath,
          kind: 'spool_corrupted',
          pageRef: `enrichment:${ackedKey}`,
          revisionId,
          reason: `checkpoint.json marks enrichment ${ackedKey} acked, but enrichment/${ackedKey}.json is missing`,
          client,
          now,
        })
      }
    }
    for (const batchKey of checkpoint.ackedCanonicalizationBatchKeys ?? []) {
      if (!enrichments.has(batchKey)) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: cpPath,
          kind: 'spool_corrupted',
          pageRef: `enrichment:${batchKey}`,
          revisionId,
          reason: `checkpoint.json marks canonicalization batch ${batchKey} acked, but enrichment/${batchKey}.json is missing`,
          client,
          now,
        })
      }
    }
  }

  return { checkpoint, pages, enrichments }
}

/** Atomically writes raw AI response JSON + `.sha256` sidecar via `writeFileAtomic`. */
export async function writeSpooledPageRaw(
  stateDir: string,
  entry: SpooledPageRaw
): Promise<{ rawPath: string; shaPath: string; fileSha256Hex: string }> {
  const validated = v.parse(spooledPageRawSchema, entry)
  const rawPath = pageRawSpoolPath(stateDir, validated.runId, validated.pageNo)
  const shaPath = pageShaSpoolPath(stateDir, validated.runId, validated.pageNo)
  await mkdir(path.dirname(rawPath), { recursive: true })
  const serialized = `${JSON.stringify(validated, null, 2)}\n`
  const fileSha256Hex = sha256TextHex(serialized)
  await writeFileAtomic(rawPath, serialized)
  await writeFileAtomic(shaPath, `${fileSha256Hex}\n`)
  return { rawPath, shaPath, fileSha256Hex }
}

/** Atomically writes enrichment JSON + `.sha256` sidecar via `writeFileAtomic`. */
export async function writeSpooledEnrichment(
  stateDir: string,
  entry: SpooledEnrichment
): Promise<{ jsonPath: string; shaPath: string; fileSha256Hex: string }> {
  const validated = v.parse(spooledEnrichmentSchema, entry)
  const jsonPath = enrichmentJsonSpoolPath(stateDir, validated.runId, validated.spoolKey)
  const shaPath = enrichmentShaSpoolPath(stateDir, validated.runId, validated.spoolKey)
  await mkdir(path.dirname(jsonPath), { recursive: true })
  const serialized = `${JSON.stringify(validated, null, 2)}\n`
  const fileSha256Hex = sha256TextHex(serialized)
  await writeFileAtomic(jsonPath, serialized)
  await writeFileAtomic(shaPath, `${fileSha256Hex}\n`)
  return { jsonPath, shaPath, fileSha256Hex }
}

/** Atomically writes `checkpoint.json` via `writeFileAtomic`. */
export async function saveSpoolCheckpoint(
  stateDir: string,
  checkpoint: SpoolCheckpoint
): Promise<string> {
  const validated = v.parse(spoolCheckpointSchema, checkpoint)
  const filePath = checkpointPath(stateDir, validated.runId)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`)
  return filePath
}
