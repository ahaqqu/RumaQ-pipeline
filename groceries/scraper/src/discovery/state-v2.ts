// Isolated v2 discovery SHA-256 novelty state:
// Stored at <state-dir>/v2-discovery/<storeCode>/state.json (never MD5, never pHash).
// Written atomically strictly AFTER verified ingest + confirm_captured for both hubs.

import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import * as v from 'valibot'
import { sha256HexSchema, storeCodeSchema, uuidSchema } from '@rumaq/contract-v2'
import { writeFileAtomic } from '../util/io.js'

export const MAX_DISCOVERY_HASHES = 50_000

const hubNoveltyRecordSchema = v.strictObject({
  lastSourceCampaignRef: v.pipe(v.string(), v.minLength(1)),
  lastRevisionId: v.nullable(uuidSchema),
  lastManifestSha256Hex: sha256HexSchema,
  pageSha256Hexes: v.array(sha256HexSchema),
  updatedAtUtc: v.pipe(v.string(), v.minLength(1)),
})

const discoveryStateV2Schema = v.strictObject({
  schemaVersion: v.literal(1),
  storeCode: storeCodeSchema,
  lastRunAtUtc: v.nullable(v.pipe(v.string(), v.minLength(1))),
  lastRunId: v.nullable(uuidSchema),
  processedSha256: v.array(sha256HexSchema),
  hubs: v.record(v.string(), hubNoveltyRecordSchema),
})

export type HubNoveltyRecord = v.InferOutput<typeof hubNoveltyRecordSchema>
export type DiscoveryStateV2 = v.InferOutput<typeof discoveryStateV2Schema>

export class DiscoveryStateError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'DiscoveryStateError'
  }
}

export function discoveryStatePath(stateDir: string, storeCode: string): string {
  v.parse(storeCodeSchema, storeCode)
  return path.join(stateDir, 'v2-discovery', storeCode, 'state.json')
}

export function emptyDiscoveryStateV2(storeCode: string): DiscoveryStateV2 {
  v.parse(storeCodeSchema, storeCode)
  return {
    schemaVersion: 1,
    storeCode,
    lastRunAtUtc: null,
    lastRunId: null,
    processedSha256: [],
    hubs: {},
  }
}

export async function loadDiscoveryStateV2(
  stateDir: string,
  storeCode: string
): Promise<DiscoveryStateV2> {
  const filePath = discoveryStatePath(stateDir, storeCode)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return emptyDiscoveryStateV2(storeCode)
    }
    throw new DiscoveryStateError(`Failed reading v2 state ${filePath}: ${String(error)}`, error)
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    throw new DiscoveryStateError(`Corrupt JSON in v2 state ${filePath}: ${String(error)}`, error)
  }

  const validated = v.safeParse(discoveryStateV2Schema, parsedJson)
  if (!validated.success) {
    throw new DiscoveryStateError(`Invalid schema in v2 state ${filePath}`)
  }
  if (validated.output.storeCode !== storeCode) {
    throw new DiscoveryStateError(
      `Store code mismatch in ${filePath}: expected ${storeCode}, got ${validated.output.storeCode}`
    )
  }
  return validated.output
}

export function advanceDiscoveryStateV2(
  current: DiscoveryStateV2,
  update: {
    runId: string
    updatedAtUtc: string
    hubs: Array<{
      hubSlug: string
      sourceCampaignRef: string
      revisionId: string
      manifestSha256Hex: string
      pageSha256Hexes: string[]
    }>
  }
): DiscoveryStateV2 {
  const seen = new Set(current.processedSha256)
  const nextProcessed = [...current.processedSha256]
  const nextHubs: Record<string, HubNoveltyRecord> = { ...current.hubs }

  for (const hub of update.hubs) {
    for (const hash of hub.pageSha256Hexes) {
      if (!seen.has(hash)) {
        seen.add(hash)
        nextProcessed.push(hash)
      }
    }
    nextHubs[hub.hubSlug] = {
      lastSourceCampaignRef: hub.sourceCampaignRef,
      lastRevisionId: hub.revisionId,
      lastManifestSha256Hex: hub.manifestSha256Hex,
      pageSha256Hexes: [...hub.pageSha256Hexes],
      updatedAtUtc: update.updatedAtUtc,
    }
  }

  if (nextProcessed.length > MAX_DISCOVERY_HASHES) {
    nextProcessed.splice(0, nextProcessed.length - MAX_DISCOVERY_HASHES)
  }

  return v.parse(discoveryStateV2Schema, {
    schemaVersion: 1,
    storeCode: current.storeCode,
    lastRunAtUtc: update.updatedAtUtc,
    lastRunId: update.runId,
    processedSha256: nextProcessed,
    hubs: nextHubs,
  })
}

export async function saveDiscoveryStateV2(
  stateDir: string,
  state: DiscoveryStateV2
): Promise<string> {
  const validated = v.parse(discoveryStateV2Schema, state)
  const filePath = discoveryStatePath(stateDir, validated.storeCode)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`)
  return filePath
}
