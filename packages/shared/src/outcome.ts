// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Swarm outcome event model (`swarm.outcome.v1`).
 *
 * These types and runtime validators are browser-safe: they do not import any
 * `node:*` module so `@opendkg/web` can bundle `@opendkg/shared`. The event
 * envelope is strictly allow-listed and never carries raw deliverables, PII,
 * wallet material, or funds.
 */

export const SWARM_OUTCOME_SCHEMA_VERSION = 'swarm.outcome.v1' as const

export const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/

export const EVIDENCE_REF_RE =
  /^(?:sha256:[0-9a-f]{64}|urn:[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9._:/-]{1,128}|[a-z][a-z0-9_-]{1,23}_[A-Za-z0-9_-]{4,64})$/

export const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const MIME_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/

export const REASON_CODE_RE = /^[a-z][a-z0-9_]{1,63}$/

export const MAX_EVIDENCE_REFS = 32

export const OUTCOME_EVENT_TYPES = [
  'task.created',
  'work.submitted',
  'review.recorded',
  'task.closed',
  'payout.settled'
] as const

export type OutcomeEventType = (typeof OUTCOME_EVENT_TYPES)[number]

export const SWARM_OUTCOME_EVENT_TYPES = [
  'task.created',
  'work.submitted',
  'review.recorded',
  'task.closed'
] as const

export type SwarmOutcomeEventType = (typeof SWARM_OUTCOME_EVENT_TYPES)[number]

export const PAYOUT_PCT_VALUES = [0, 50, 100] as const

export type PayoutPct = (typeof PAYOUT_PCT_VALUES)[number]

export const FEE_REGIMES = ['swarm_v3', 'ot_rfc27'] as const

export type FeeRegime = (typeof FEE_REGIMES)[number]

export const REVIEWER_KINDS = ['ai', 'human', 'mixed'] as const

export type ReviewerKind = (typeof REVIEWER_KINDS)[number]

export const REVIEW_VERDICTS = ['pass', 'rework', 'reject'] as const

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export const SCOPE_GATE_RESULTS = ['pass', 'fail'] as const

export type ScopeGateResult = (typeof SCOPE_GATE_RESULTS)[number]

export const TASK_CLOSED_FINAL_STATES = [
  'passed_first',
  'passed_after_rework',
  'rejected',
  'abandoned',
  'expired'
] as const

export type TaskClosedFinalState = (typeof TASK_CLOSED_FINAL_STATES)[number]

export const COMPLEXITY_BANDS = ['xs', 's', 'm', 'l', 'xl'] as const

export type ComplexityBand = (typeof COMPLEXITY_BANDS)[number]

export const DISPUTE_STATUSES = [
  'none',
  'open',
  'panel_review',
  'resolved_client',
  'resolved_worker',
  'resolved_split'
] as const

export type DisputeStatus = (typeof DISPUTE_STATUSES)[number]

export interface DisputeMetadata {
  disputeId?: string
  status: DisputeStatus
  openedAt?: string
  resolvedAt?: string
  appealReasonCode?: string
  appealReasonHash?: string
  panelDecisionHash?: string
}

export interface ScopeCheck {
  id: string
  statement: string
  example?: string
  howToVerify: string
  mandatory: boolean
}

export interface ScopePacketInput {
  goal: string
  deliverableFormat: string
  checks: ScopeCheck[]
  outOfScope?: string[]
  evidenceRequired?: string[]
  scopeVersion?: number
  complexityBand?: ComplexityBand
  deadline?: string | null
  reworkAllowance?: number
  feeRegime?: FeeRegime
}

export interface ScopePacket {
  goal: string
  deliverableFormat: string
  checks: ScopeCheck[]
  outOfScope: string[]
  evidenceRequired: string[]
  scopeVersion: number
  scopeHash: string
  complexityBand?: ComplexityBand
  deadline?: string | null
  reworkAllowance: number
  feeRegime?: FeeRegime
}

export interface ArtifactManifestEntry {
  sha256: string
  pathHash?: string
  name?: string
  mimeType?: string
  sizeBytes?: number
}

export interface ReviewCheckResult {
  id: string
  status: 'pass' | 'fail'
  reasonCode: string
  reasonHash?: string
}

export interface OutcomeSignature {
  algorithm: 'Ed25519'
  keyId: string
  payloadHash: string
  signature: string
  signedAt: string
}

export interface OutcomePublicKeyInfo {
  keyId: string
  algorithm: 'Ed25519'
  publicKeyPem: string
  publicKeyBase64: string
  createdAt: string
}

export interface OutcomeEventBase {
  schema: typeof SWARM_OUTCOME_SCHEMA_VERSION
  eventId: string
  taskId: string
  workspaceId: string
  occurredAt: string
  feeRegime?: FeeRegime
  payoutPct?: PayoutPct
  dispute?: DisputeMetadata
}

export interface TaskCreatedOutcomeEvent extends OutcomeEventBase {
  event: 'task.created'
  clientId: string
  scopeVersion: number
  scopeHash: string
  checkCount: number
  complexityBand?: ComplexityBand
  deadline?: string | null
  reworkAllowance: number
}

export interface WorkSubmittedOutcomeEvent extends OutcomeEventBase {
  event: 'work.submitted'
  submissionId: string
  scopeVersion: number
  scopeHash: string
  workerPrincipalId: string
  humanOwnerId?: string | null
  agentId?: string | null
  attemptNumber: number
  extraAttemptFlagged?: boolean
  deliverableHash: string
  artifactManifest: ArtifactManifestEntry[]
  evidenceRefs?: string[]
  locktierReceiptRoot?: string | null
}

export interface ReviewRecordedOutcomeEvent extends OutcomeEventBase {
  event: 'review.recorded'
  submissionId: string
  scopeVersion: number
  scopeHash: string
  deliverableHash: string
  reviewerId: string
  reviewerKind: ReviewerKind
  verdict: ReviewVerdict
  scopeGate: ScopeGateResult
  checks: ReviewCheckResult[]
  qualityGrade?: number | null
  confidence: number
  reportHash: string
}

export interface TaskClosedOutcomeEvent extends OutcomeEventBase {
  event: 'task.closed'
  scopeVersion: number
  scopeHash: string
  finalState: TaskClosedFinalState
  revisionCount: number
  cycleHours: number
  onTime: boolean
  workerPrincipalId?: string | null
  clientFeedbackHash?: string | null
  workerFeedbackHash?: string | null
}

export interface PayoutSettledOutcomeEvent extends OutcomeEventBase {
  event: 'payout.settled'
  settlementId: string
  workerPrincipalId: string
  amountBand: string
  settledAt: string
  holdDays: number
  refundFlag: boolean
  disputeFlag: boolean
  payoutPct: PayoutPct
  feeRegime: FeeRegime
  txRefHash?: string | null
}

export type SwarmOutcomeEvent =
  | TaskCreatedOutcomeEvent
  | WorkSubmittedOutcomeEvent
  | ReviewRecordedOutcomeEvent
  | TaskClosedOutcomeEvent

export type OutcomeEvent = SwarmOutcomeEvent | PayoutSettledOutcomeEvent

export type SignedOutcomeEvent<T extends OutcomeEvent = OutcomeEvent> = T & {
  signature: OutcomeSignature
}

export function isSha256Hash(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HASH_RE.test(value)
}

export function isValidEvidenceRef(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && EVIDENCE_REF_RE.test(value)
}

export function isValidArtifactName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    !value.includes('..') &&
    ARTIFACT_NAME_RE.test(value)
  )
}

export function isValidMimeType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 127 && MIME_TYPE_RE.test(value)
}

export function isValidReasonCode(value: unknown): value is string {
  return typeof value === 'string' && REASON_CODE_RE.test(value)
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isIntegerAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum
}

function isOneOf<T extends readonly string[]>(value: unknown, values: T): value is T[number] {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}

function isPayoutPctValue(value: unknown): value is PayoutPct {
  return typeof value === 'number' && (PAYOUT_PCT_VALUES as readonly number[]).includes(value)
}

const BASE_KEYS = [
  'schema',
  'event',
  'eventId',
  'taskId',
  'workspaceId',
  'occurredAt',
  'feeRegime',
  'payoutPct',
  'dispute'
] as const

const EVENT_KEYS: Record<OutcomeEventType, readonly string[]> = {
  'task.created': [
    ...BASE_KEYS,
    'clientId',
    'scopeVersion',
    'scopeHash',
    'checkCount',
    'complexityBand',
    'deadline',
    'reworkAllowance'
  ],
  'work.submitted': [
    ...BASE_KEYS,
    'submissionId',
    'scopeVersion',
    'scopeHash',
    'workerPrincipalId',
    'humanOwnerId',
    'agentId',
    'attemptNumber',
    'extraAttemptFlagged',
    'deliverableHash',
    'artifactManifest',
    'evidenceRefs',
    'locktierReceiptRoot'
  ],
  'review.recorded': [
    ...BASE_KEYS,
    'submissionId',
    'scopeVersion',
    'scopeHash',
    'deliverableHash',
    'reviewerId',
    'reviewerKind',
    'verdict',
    'scopeGate',
    'checks',
    'qualityGrade',
    'confidence',
    'reportHash'
  ],
  'task.closed': [
    ...BASE_KEYS,
    'scopeVersion',
    'scopeHash',
    'finalState',
    'revisionCount',
    'cycleHours',
    'onTime',
    'workerPrincipalId',
    'clientFeedbackHash',
    'workerFeedbackHash'
  ],
  'payout.settled': [
    ...BASE_KEYS,
    'settlementId',
    'workerPrincipalId',
    'amountBand',
    'settledAt',
    'holdDays',
    'refundFlag',
    'disputeFlag',
    'payoutPct',
    'feeRegime',
    'txRefHash'
  ]
}

const DISPUTE_KEYS = [
  'disputeId',
  'status',
  'openedAt',
  'resolvedAt',
  'appealReasonCode',
  'appealReasonHash',
  'panelDecisionHash'
] as const

const ARTIFACT_MANIFEST_ENTRY_KEYS = [
  'sha256',
  'pathHash',
  'name',
  'mimeType',
  'sizeBytes'
] as const

const REVIEW_CHECK_KEYS = ['id', 'status', 'reasonCode', 'reasonHash'] as const

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  errors: string[],
  prefix: string
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      errors.push(`${prefix}${key}: unexpected property`)
    }
  }
}

function validateDispute(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('dispute: must be an object')
    return
  }
  checkAllowedKeys(value, DISPUTE_KEYS, errors, 'dispute.')
  if (!isOneOf(value.status, DISPUTE_STATUSES)) {
    errors.push(`dispute.status: must be one of ${DISPUTE_STATUSES.join(', ')}`)
  }
  if (value.disputeId !== undefined && !isNonEmptyString(value.disputeId)) {
    errors.push('dispute.disputeId: must be a non-empty string')
  }
  if (value.openedAt !== undefined && !isIsoTimestamp(value.openedAt)) {
    errors.push('dispute.openedAt: must be an ISO timestamp')
  }
  if (value.resolvedAt !== undefined && !isIsoTimestamp(value.resolvedAt)) {
    errors.push('dispute.resolvedAt: must be an ISO timestamp')
  }
  if (value.appealReasonCode !== undefined && !isValidReasonCode(value.appealReasonCode)) {
    errors.push('dispute.appealReasonCode: must be a snake_case code matching ^[a-z][a-z0-9_]{1,63}$')
  }
  if (value.appealReasonHash !== undefined && !isSha256Hash(value.appealReasonHash)) {
    errors.push('dispute.appealReasonHash: must be a sha256:<64 hex> hash')
  }
  if (value.panelDecisionHash !== undefined && !isSha256Hash(value.panelDecisionHash)) {
    errors.push('dispute.panelDecisionHash: must be a sha256:<64 hex> hash')
  }
}

function validateBase(obj: Record<string, unknown>, errors: string[]): OutcomeEventType | null {
  if (obj.schema !== SWARM_OUTCOME_SCHEMA_VERSION) {
    errors.push(`schema: must equal ${SWARM_OUTCOME_SCHEMA_VERSION}`)
  }
  if (!isNonEmptyString(obj.eventId)) errors.push('eventId: must be a non-empty string')
  if (!isNonEmptyString(obj.taskId)) errors.push('taskId: must be a non-empty string')
  if (!isNonEmptyString(obj.workspaceId)) errors.push('workspaceId: must be a non-empty string')
  if (!isIsoTimestamp(obj.occurredAt)) errors.push('occurredAt: must be an ISO timestamp')

  if (obj.feeRegime !== undefined && !isOneOf(obj.feeRegime, FEE_REGIMES)) {
    errors.push(`feeRegime: must be one of ${FEE_REGIMES.join(', ')}`)
  }
  if (obj.payoutPct !== undefined && !isPayoutPctValue(obj.payoutPct)) {
    errors.push('payoutPct: must be one of 0, 50, 100')
  }
  if (obj.dispute !== undefined) {
    validateDispute(obj.dispute, errors)
  }

  if (!isOneOf(obj.event, OUTCOME_EVENT_TYPES)) {
    errors.push(`event: must be one of ${OUTCOME_EVENT_TYPES.join(', ')}`)
    return null
  }
  return obj.event
}

function validateTaskCreated(obj: Record<string, unknown>, errors: string[]): void {
  if (!isNonEmptyString(obj.clientId)) errors.push('clientId: must be a non-empty string')
  if (!isIntegerAtLeast(obj.scopeVersion, 1)) {
    errors.push('scopeVersion: must be an integer >= 1')
  }
  if (!isSha256Hash(obj.scopeHash)) errors.push('scopeHash: must be a sha256:<64 hex> hash')
  if (!isIntegerAtLeast(obj.checkCount, 3) || obj.checkCount > 6) {
    errors.push('checkCount: must be an integer between 3 and 6')
  }
  if (obj.complexityBand !== undefined && !isOneOf(obj.complexityBand, COMPLEXITY_BANDS)) {
    errors.push(`complexityBand: must be one of ${COMPLEXITY_BANDS.join(', ')}`)
  }
  if (obj.deadline !== undefined && obj.deadline !== null && !isIsoTimestamp(obj.deadline)) {
    errors.push('deadline: must be null or an ISO timestamp')
  }
  if (!isIntegerAtLeast(obj.reworkAllowance, 0)) {
    errors.push('reworkAllowance: must be an integer >= 0')
  }
}

function validateArtifactManifestEntry(
  entry: unknown,
  index: number,
  errors: string[]
): void {
  const prefix = `artifactManifest[${index}].`
  if (!isRecord(entry)) {
    errors.push(`artifactManifest[${index}]: must be an object`)
    return
  }
  checkAllowedKeys(entry, ARTIFACT_MANIFEST_ENTRY_KEYS, errors, prefix)
  if (!isSha256Hash(entry.sha256)) {
    errors.push(`${prefix}sha256: must be a sha256:<64 hex> hash`)
  }
  if (entry.pathHash !== undefined && !isSha256Hash(entry.pathHash)) {
    errors.push(`${prefix}pathHash: must be a sha256:<64 hex> hash`)
  }
  if (entry.name !== undefined && !isValidArtifactName(entry.name)) {
    errors.push(
      `${prefix}name: must be a safe file name matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ without ".."`
    )
  }
  if (entry.mimeType !== undefined && !isValidMimeType(entry.mimeType)) {
    errors.push(`${prefix}mimeType: must be a valid lowercase MIME type`)
  }
  if (entry.sizeBytes !== undefined && !isIntegerAtLeast(entry.sizeBytes, 0)) {
    errors.push(`${prefix}sizeBytes: must be an integer >= 0`)
  }
}

function validateWorkSubmitted(obj: Record<string, unknown>, errors: string[]): void {
  if (!isNonEmptyString(obj.submissionId)) {
    errors.push('submissionId: must be a non-empty string')
  }
  if (!isIntegerAtLeast(obj.scopeVersion, 1)) {
    errors.push('scopeVersion: must be an integer >= 1')
  }
  if (!isSha256Hash(obj.scopeHash)) errors.push('scopeHash: must be a sha256:<64 hex> hash')
  if (!isNonEmptyString(obj.workerPrincipalId)) {
    errors.push('workerPrincipalId: must be a non-empty string')
  }
  if (
    obj.humanOwnerId !== undefined &&
    obj.humanOwnerId !== null &&
    !isNonEmptyString(obj.humanOwnerId)
  ) {
    errors.push('humanOwnerId: must be null or a non-empty string')
  }
  if (obj.agentId !== undefined && obj.agentId !== null && !isNonEmptyString(obj.agentId)) {
    errors.push('agentId: must be null or a non-empty string')
  }
  if (!isIntegerAtLeast(obj.attemptNumber, 1)) {
    errors.push('attemptNumber: must be an integer >= 1')
  }
  if (obj.extraAttemptFlagged !== undefined && typeof obj.extraAttemptFlagged !== 'boolean') {
    errors.push('extraAttemptFlagged: must be a boolean')
  }
  if (!isSha256Hash(obj.deliverableHash)) {
    errors.push('deliverableHash: must be a sha256:<64 hex> hash')
  }
  if (!Array.isArray(obj.artifactManifest) || obj.artifactManifest.length === 0) {
    errors.push('artifactManifest: must be a non-empty array')
  } else {
    for (let index = 0; index < obj.artifactManifest.length; index += 1) {
      validateArtifactManifestEntry(obj.artifactManifest[index], index, errors)
    }
  }
  if (obj.evidenceRefs !== undefined) {
    if (!Array.isArray(obj.evidenceRefs)) {
      errors.push('evidenceRefs: must be an array of strings')
    } else {
      if (obj.evidenceRefs.length > MAX_EVIDENCE_REFS) {
        errors.push(`evidenceRefs: must contain at most ${MAX_EVIDENCE_REFS} items`)
      }
      for (let index = 0; index < obj.evidenceRefs.length; index += 1) {
        if (!isValidEvidenceRef(obj.evidenceRefs[index])) {
          errors.push(
            `evidenceRefs[${index}]: must be a sha256 digest, urn, or opaque evidence id`
          )
        }
      }
    }
  }
  if (
    obj.locktierReceiptRoot !== undefined &&
    obj.locktierReceiptRoot !== null &&
    !isSha256Hash(obj.locktierReceiptRoot)
  ) {
    errors.push('locktierReceiptRoot: must be null or a sha256:<64 hex> hash')
  }
}

function validateReviewCheckResult(check: unknown, index: number, errors: string[]): void {
  const prefix = `checks[${index}].`
  if (!isRecord(check)) {
    errors.push(`checks[${index}]: must be an object`)
    return
  }
  checkAllowedKeys(check, REVIEW_CHECK_KEYS, errors, prefix)
  if (!isNonEmptyString(check.id)) errors.push(`${prefix}id: must be a non-empty string`)
  if (check.status !== 'pass' && check.status !== 'fail') {
    errors.push(`${prefix}status: must be "pass" or "fail"`)
  }
  if (!isValidReasonCode(check.reasonCode)) {
    errors.push(`${prefix}reasonCode: must be a snake_case code matching ^[a-z][a-z0-9_]{1,63}$`)
  }
  if (check.reasonHash !== undefined && !isSha256Hash(check.reasonHash)) {
    errors.push(`${prefix}reasonHash: must be a sha256:<64 hex> hash`)
  }
}

function validateReviewRecorded(obj: Record<string, unknown>, errors: string[]): void {
  if (!isNonEmptyString(obj.submissionId)) {
    errors.push('submissionId: must be a non-empty string')
  }
  if (!isIntegerAtLeast(obj.scopeVersion, 1)) {
    errors.push('scopeVersion: must be an integer >= 1')
  }
  if (!isSha256Hash(obj.scopeHash)) errors.push('scopeHash: must be a sha256:<64 hex> hash')
  if (!isSha256Hash(obj.deliverableHash)) {
    errors.push('deliverableHash: must be a sha256:<64 hex> hash')
  }
  if (!isNonEmptyString(obj.reviewerId)) errors.push('reviewerId: must be a non-empty string')
  if (!isOneOf(obj.reviewerKind, REVIEWER_KINDS)) {
    errors.push(`reviewerKind: must be one of ${REVIEWER_KINDS.join(', ')}`)
  }
  if (!isOneOf(obj.verdict, REVIEW_VERDICTS)) {
    errors.push(`verdict: must be one of ${REVIEW_VERDICTS.join(', ')}`)
  }
  if (!isOneOf(obj.scopeGate, SCOPE_GATE_RESULTS)) {
    errors.push(`scopeGate: must be one of ${SCOPE_GATE_RESULTS.join(', ')}`)
  }
  if (!Array.isArray(obj.checks) || obj.checks.length === 0) {
    errors.push('checks: must be a non-empty array')
  } else {
    for (let index = 0; index < obj.checks.length; index += 1) {
      validateReviewCheckResult(obj.checks[index], index, errors)
    }
  }
  if (!isFiniteNumber(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    errors.push('confidence: must be a finite number between 0 and 1')
  }
  if (!isSha256Hash(obj.reportHash)) errors.push('reportHash: must be a sha256:<64 hex> hash')

  const qualityGrade = obj.qualityGrade
  if (obj.scopeGate === 'fail') {
    if (qualityGrade !== undefined && qualityGrade !== null) {
      errors.push('qualityGrade: must be absent or null when scopeGate is "fail"')
    }
    if (obj.verdict === 'pass') {
      errors.push('verdict: must not be "pass" when scopeGate is "fail"')
    }
  } else if (obj.scopeGate === 'pass') {
    if (!isFiniteNumber(qualityGrade) || qualityGrade < 0 || qualityGrade > 5) {
      errors.push('qualityGrade: must be a finite number between 0 and 5 when scopeGate is "pass"')
    }
  }

  const payoutPct = obj.payoutPct
  const disputeStatus = isRecord(obj.dispute) ? obj.dispute.status : undefined
  if (payoutPct !== undefined && isPayoutPctValue(payoutPct)) {
    if (obj.scopeGate === 'fail' || obj.verdict === 'rework' || obj.verdict === 'reject') {
      if (payoutPct !== 0) {
        errors.push(
          'payoutPct: must be 0 when scopeGate is "fail" or verdict is "rework" or "reject"'
        )
      }
    } else if (obj.verdict === 'pass' && payoutPct === 0) {
      errors.push(
        'payoutPct: must be 100 (or 50 when dispute.status is "resolved_split") when verdict is "pass"'
      )
    }
    if (payoutPct === 50 && disputeStatus !== 'resolved_split') {
      errors.push('payoutPct: 50 is only allowed when dispute.status is "resolved_split"')
    }
  }
}

function validateTaskClosed(obj: Record<string, unknown>, errors: string[]): void {
  if (!isIntegerAtLeast(obj.scopeVersion, 1)) {
    errors.push('scopeVersion: must be an integer >= 1')
  }
  if (!isSha256Hash(obj.scopeHash)) errors.push('scopeHash: must be a sha256:<64 hex> hash')
  if (!isOneOf(obj.finalState, TASK_CLOSED_FINAL_STATES)) {
    errors.push(`finalState: must be one of ${TASK_CLOSED_FINAL_STATES.join(', ')}`)
  }
  if (!isIntegerAtLeast(obj.revisionCount, 0)) {
    errors.push('revisionCount: must be an integer >= 0')
  }
  if (!isFiniteNumber(obj.cycleHours) || obj.cycleHours < 0) {
    errors.push('cycleHours: must be a finite number >= 0')
  }
  if (typeof obj.onTime !== 'boolean') errors.push('onTime: must be a boolean')
  if (
    obj.workerPrincipalId !== undefined &&
    obj.workerPrincipalId !== null &&
    !isNonEmptyString(obj.workerPrincipalId)
  ) {
    errors.push('workerPrincipalId: must be null or a non-empty string')
  }
  if (
    obj.clientFeedbackHash !== undefined &&
    obj.clientFeedbackHash !== null &&
    !isSha256Hash(obj.clientFeedbackHash)
  ) {
    errors.push('clientFeedbackHash: must be null or a sha256:<64 hex> hash')
  }
  if (
    obj.workerFeedbackHash !== undefined &&
    obj.workerFeedbackHash !== null &&
    !isSha256Hash(obj.workerFeedbackHash)
  ) {
    errors.push('workerFeedbackHash: must be null or a sha256:<64 hex> hash')
  }

  const payoutPct = obj.payoutPct
  const disputeStatus = isRecord(obj.dispute) ? obj.dispute.status : undefined
  if (payoutPct !== undefined) {
    if (
      obj.finalState === 'rejected' ||
      obj.finalState === 'abandoned' ||
      obj.finalState === 'expired'
    ) {
      if (typeof payoutPct === 'number' && payoutPct > 0) {
        errors.push(
          'payoutPct: must be 0 or omitted when finalState is rejected, abandoned, or expired'
        )
      }
    }
    if (obj.finalState === 'passed_first' || obj.finalState === 'passed_after_rework') {
      if (payoutPct === 0) {
        errors.push(
          'payoutPct: cannot be 0 when finalState is passed_first or passed_after_rework'
        )
      }
    }
    if (payoutPct === 50 && disputeStatus !== 'resolved_split') {
      errors.push('payoutPct: 50 is only allowed when dispute.status is "resolved_split"')
    }
  }
}

function validatePayoutSettled(obj: Record<string, unknown>, errors: string[]): void {
  if (!isNonEmptyString(obj.settlementId)) {
    errors.push('settlementId: must be a non-empty string')
  }
  if (!isNonEmptyString(obj.workerPrincipalId)) {
    errors.push('workerPrincipalId: must be a non-empty string')
  }
  if (!isNonEmptyString(obj.amountBand)) errors.push('amountBand: must be a non-empty string')
  if (!isIsoTimestamp(obj.settledAt)) errors.push('settledAt: must be an ISO timestamp')
  if (!isFiniteNumber(obj.holdDays) || obj.holdDays < 0) {
    errors.push('holdDays: must be a finite number >= 0')
  }
  if (typeof obj.refundFlag !== 'boolean') errors.push('refundFlag: must be a boolean')
  if (typeof obj.disputeFlag !== 'boolean') errors.push('disputeFlag: must be a boolean')
  if (!isPayoutPctValue(obj.payoutPct)) errors.push('payoutPct: must be one of 0, 50, 100')
  if (!isOneOf(obj.feeRegime, FEE_REGIMES)) {
    errors.push(`feeRegime: must be one of ${FEE_REGIMES.join(', ')}`)
  }
  if (
    obj.txRefHash !== undefined &&
    obj.txRefHash !== null &&
    !isSha256Hash(obj.txRefHash)
  ) {
    errors.push('txRefHash: must be null or a sha256:<64 hex> hash')
  }
}

export type OutcomeValidationResult =
  | { ok: true; value: OutcomeEvent }
  | { ok: false; errors: string[] }

export function validateOutcomeEvent(input: unknown): OutcomeValidationResult {
  if (!isRecord(input)) {
    return { ok: false, errors: ['event: must be a JSON object'] }
  }

  const errors: string[] = []
  const eventType = validateBase(input, errors)

  if (eventType !== null) {
    checkAllowedKeys(input, EVENT_KEYS[eventType], errors, '')
    switch (eventType) {
      case 'task.created':
        validateTaskCreated(input, errors)
        break
      case 'work.submitted':
        validateWorkSubmitted(input, errors)
        break
      case 'review.recorded':
        validateReviewRecorded(input, errors)
        break
      case 'task.closed':
        validateTaskClosed(input, errors)
        break
      case 'payout.settled':
        validatePayoutSettled(input, errors)
        break
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as OutcomeEvent }
}

const SIGNATURE_KEYS = ['algorithm', 'keyId', 'payloadHash', 'signature', 'signedAt'] as const

export type SignedOutcomeValidationResult =
  | { ok: true; value: SignedOutcomeEvent }
  | { ok: false; errors: string[] }

export function validateSignedOutcomeEvent(input: unknown): SignedOutcomeValidationResult {
  if (!isRecord(input)) {
    return { ok: false, errors: ['event: must be a JSON object'] }
  }

  const errors: string[] = []
  const signature = input.signature

  if (!isRecord(signature)) {
    errors.push('signature: must be an object')
  } else {
    checkAllowedKeys(signature, SIGNATURE_KEYS, errors, 'signature.')
    if (signature.algorithm !== 'Ed25519') {
      errors.push('signature.algorithm: must equal Ed25519')
    }
    if (!isNonEmptyString(signature.keyId)) {
      errors.push('signature.keyId: must be a non-empty string')
    }
    if (!isSha256Hash(signature.payloadHash)) {
      errors.push('signature.payloadHash: must be a sha256:<64 hex> hash')
    }
    if (!isNonEmptyString(signature.signature)) {
      errors.push('signature.signature: must be a non-empty string')
    }
    if (!isIsoTimestamp(signature.signedAt)) {
      errors.push('signature.signedAt: must be an ISO timestamp')
    }
  }

  const unsigned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'signature') continue
    unsigned[key] = value
  }
  const eventResult = validateOutcomeEvent(unsigned)
  if (!eventResult.ok) {
    errors.push(...eventResult.errors)
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as SignedOutcomeEvent }
}
