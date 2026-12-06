// The truth contract, in one sitting (R3): the four state machines of
// design §5.2 and the vocabularies of §2.2 and §5.1, as data. It imports
// `valibot` only. `vocabularies` and `machines` are what the mirror tests
// consume: every kernel vocabulary becomes a PostgreSQL enum and every
// machine a row set of app.state_transitions (R4a).
import { campaignRevisionStateSchema, campaignRevisionTransitions } from './campaigns'
import { dispositionSchema } from './dispositions'
import { offerVersionStateSchema, offerVersionTransitions } from './offers'
import { publicationStateSchema, publicationTransitions } from './publication'
import { priceBasisSchema, referenceBasisSchema } from './prices'
import { runStateSchema, runTransitions } from './runs'
import { sourceModeSchema } from './sources'

export {
  campaignRevisionStateSchema,
  campaignRevisionTransitions,
  type CampaignRevisionState,
} from './campaigns'
export { dispositionSchema, type Disposition } from './dispositions'
export {
  InvalidTransitionError,
  type TransitionTable,
  assertTransition,
  canTransition,
  nextStates,
} from './machine'
export { offerVersionStateSchema, offerVersionTransitions, type OfferVersionState } from './offers'
export {
  publicationStateSchema,
  publicationTransitions,
  type PublicationState,
} from './publication'
export {
  priceBasisSchema,
  type PriceBasis,
  type ReferenceBasis,
  referenceBasisSchema,
} from './prices'
export {
  commandKindSchema,
  runStateSchema,
  runTransitions,
  type CommandKind,
  type RunState,
} from './runs'
export { sourceModeSchema, type SourceMode } from './sources'
// The frozen internal wire contract (M4; the cut): the /internal/v1
// request/response bodies the pipeline consumes, with fixtures beside them.
export {
  MAX_EVIDENCE_PAGE_BYTES,
  advanceRunRequestSchema,
  advanceRunResponseSchema,
  appendRunEventRequestSchema,
  appendRunEventResponseSchema,
  capturePageHeadersSchema,
  capturePageOutcomeSchema,
  capturePageResponseSchema,
  confirmRevisionCapturedRequestSchema,
  discoveryEventTypeSchema,
  discoverySentinelCodeSchema,
  errorBodySchema,
  evidenceMimeTypeSchema,
  httpsUrlSchema,
  idempotencyKeySchema,
  ingestRunRequestSchema,
  ingestRunResponseSchema,
  internalSourceResponseSchema,
  isoDateSchema,
  markRevisionBlockedRequestSchema,
  registerCampaignRevisionRequestSchema,
  registerCampaignRevisionResponseSchema,
  revisionCoverageRequestSchema,
  revisionCoverageResponseSchema,
  sha256HexSchema,
  sourceCertificationStateSchema,
  sourceVisibilitySchema,
  storeCodeSchema,
  uuidSchema,
  validDuringSchema,
  type AdvanceRunRequest,
  type AdvanceRunResponse,
  type AppendRunEventRequest,
  type AppendRunEventResponse,
  type CapturePageHeaders,
  type CapturePageOutcome,
  type CapturePageResponse,
  type ConfirmRevisionCapturedRequest,
  type DiscoveryEventType,
  type DiscoverySentinelCode,
  type ErrorBody,
  type EvidenceMimeType,
  type IngestRunRequest,
  type IngestRunResponse,
  type InternalSourceCertificationState,
  type InternalSourceResponse,
  type InternalSourceVisibility,
  type IsoDate,
  type MarkRevisionBlockedRequest,
  type RegisterCampaignRevisionRequest,
  type RegisterCampaignRevisionResponse,
  type RevisionCoverageRequest,
  type RevisionCoverageResponse,
  type Sha256Hex,
  type StoreCode,
  type Uuid,
  type ValidDuring,
} from './wire'

// PostgreSQL enum name → kernel vocabulary. R4a asserts set equality with
// `pg_enum`, both directions, by iterating this record.
export const vocabularies = {
  run_state: runStateSchema,
  campaign_revision_state: campaignRevisionStateSchema,
  offer_version_state: offerVersionStateSchema,
  publication_state: publicationStateSchema,
  source_mode: sourceModeSchema,
  price_basis: priceBasisSchema,
  reference_basis: referenceBasisSchema,
  disposition: dispositionSchema,
}

// Machine name → transition table. R4a mirrors this into
// app.state_transitions (machine, from_state, to_state) and compares.
export const machines = {
  run: runTransitions,
  campaign_revision: campaignRevisionTransitions,
  offer_version: offerVersionTransitions,
  publication: publicationTransitions,
}
