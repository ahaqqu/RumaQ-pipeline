// Isolated v2 `publish` orchestrator:
// - Accepts ONLY --batch-id, --manifest-sha256, --idempotency-key, and --dry-run
// - Zero AI keys, zero OCR, zero matching, zero enrichment imported or required
// - Verifies preflight `approved` batch state + manifest SHA-256 match before commit

import * as v from 'valibot'
import {
  idempotencyKeySchema,
  sha256HexSchema,
  uuidSchema,
  type CommitPublicationBatchResponse,
  type InternalPublicationBatchResponse,
} from '@rumaq/contract-v2'
import {
  createV2InternalClient,
  DEFAULT_V2_INGEST_URL,
  type V2InternalClient,
} from '../discovery/v2-client.js'

export interface PublishOptions {
  batchId: string
  manifestSha256: string
  idempotencyKey: string
  dryRun?: boolean
  ingestUrl?: string
  ingestToken?: string
  internalClient?: V2InternalClient
  log?: (message: string) => void
}

export interface PublishResult {
  batchId: string
  manifestSha256: string
  dryRun: boolean
  batch: InternalPublicationBatchResponse
  committed: CommitPublicationBatchResponse | null
}

export class PublishPreflightError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PublishPreflightError'
  }
}

/**
 * Verifies publication batch preflight (`state === 'approved'` and exact
 * `manifestHashHex` parity), and commits atomically via `/internal/v1/publication-batches/:batchId/commit`.
 */
export async function runPublish(options: PublishOptions): Promise<PublishResult> {
  const batchId = v.parse(uuidSchema, options.batchId)
  const manifestSha256 = v.parse(sha256HexSchema, options.manifestSha256)
  const idempotencyKey = v.parse(idempotencyKeySchema, options.idempotencyKey)
  const dryRun = options.dryRun ?? false
  const log = options.log ?? (() => {})

  const client =
    options.internalClient ??
    createV2InternalClient({
      baseUrl: options.ingestUrl ?? process.env.RUMAQ_V2_INGEST_URL ?? DEFAULT_V2_INGEST_URL,
      token: options.ingestToken ?? process.env.RUMAQ_V2_INGEST_TOKEN ?? '',
    })

  const batch = await client.getPublicationBatch(batchId)

  if (batch.state !== 'approved') {
    throw new PublishPreflightError(
      `Publication batch ${batchId} is not approved (state=${batch.state}; expected approved)`
    )
  }

  if (batch.manifestHashHex !== manifestSha256) {
    throw new PublishPreflightError(
      `Publication batch ${batchId} manifest SHA-256 mismatch: server=${batch.manifestHashHex}, expected=${manifestSha256}`
    )
  }

  if (dryRun) {
    log(
      `[publish] dry-run ok batch=${batch.batchId} state=${batch.state} ` +
        `manifest=${batch.manifestHashHex} total=${batch.itemCounts.total} ` +
        `(publish=${batch.itemCounts.publish}, withdraw=${batch.itemCounts.withdraw})`
    )
    return {
      batchId,
      manifestSha256,
      dryRun: true,
      batch,
      committed: null,
    }
  }

  const committed = await client.commitPublicationBatch(batchId, idempotencyKey, {
    expectedManifestHashHex: manifestSha256,
  })

  log(
    `[publish] committed batch=${committed.batchId} published=${committed.published.length} ` +
      `withdrawn=${committed.withdrawn.length} alreadyPublished=${committed.alreadyPublished}`
  )

  return {
    batchId,
    manifestSha256,
    dryRun: false,
    batch,
    committed,
  }
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'publish'. */
export async function runPublishCli(
  options: PublishOptions,
  io: { stdout?: (msg: string) => void; stderr?: (msg: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))
  try {
    const result = await runPublish({
      ...options,
      log: (msg) => stdout(`${msg}\n`),
    })
    if (result.dryRun) {
      stdout(
        `[publish] dry-run ok batchId=${result.batchId} publish=${result.batch.itemCounts.publish} withdraw=${result.batch.itemCounts.withdraw}\n`
      )
    } else {
      stdout(
        `[publish] ok batchId=${result.batchId} published=${result.committed?.published.length ?? 0} withdrawn=${result.committed?.withdrawn.length ?? 0}\n`
      )
    }
    return 0
  } catch (error) {
    stderr(`[publish] failed: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
