// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Task lifecycle, handoff and outcome lifecycle validation rules from
 * 05-AGENT_COLLABORATION_ARCHITECTURE and the swarm outcome v1 design.
 * Pure functions: the API supplies the node, the actor and the evidence.
 */
import { computeScopeHash } from '@opendkg/core'
import {
  COMPLEXITY_BANDS,
  FEE_REGIMES,
  MAX_EVIDENCE_REFS,
  PAYOUT_PCT_VALUES,
  REVIEWER_KINDS,
  REVIEW_VERDICTS,
  SCOPE_GATE_RESULTS,
  isIsoTimestamp,
  isSha256Hash,
  isValidArtifactName,
  isValidEvidenceRef,
  isValidMimeType,
  isValidReasonCode,
  type ArtifactManifestEntry,
  type ComplexityBand,
  type DisputeMetadata,
  type FeeRegime,
  type PayoutPct,
  type ReviewCheckResult,
  type ReviewerKind,
  type ReviewVerdict,
  type ScopeCheck,
  type ScopeGateResult,
  type ScopePacket,
  type ScopePacketInput
} from '@opendkg/shared'

export const TASK_STATUSES = [
  'backlog',
  'assigned',
  'in_progress',
  'needs_assistance',
  'awaiting_review',
  'done',
  'blocked'
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  backlog: ['assigned', 'blocked'],
  assigned: ['in_progress', 'blocked', 'backlog'],
  in_progress: ['needs_assistance', 'awaiting_review', 'blocked'],
  needs_assistance: ['in_progress', 'blocked'],
  awaiting_review: ['done', 'in_progress', 'blocked'],
  blocked: ['in_progress', 'backlog'],
  done: []
}

export interface TransitionInput {
  /** Current status of the task node. */
  from: TaskStatus
  to: TaskStatus
  actorId: string
  /** Effective lease holder, if any. */
  leaseOwner: string | null
  meta: Readonly<Record<string, unknown>>
  /** Whether the task already has at least one linked artifact. */
  hasArtifacts: boolean
  /** Free-text reason, used by the blocked transition. */
  reason?: string | null
}

export type TransitionError =
  | 'illegal_transition'
  | 'assignee_required'
  | 'lease_required'
  | 'artifact_required'
  | 'reviewer_must_differ'
  | 'reviewer_is_client'
  | 'reason_required'

/** Returns the reason a transition is refused, or null when it is allowed. */
export function guardTransition(input: TransitionInput): TransitionError | null {
  const allowed = TRANSITIONS[input.from]
  if (!allowed || !allowed.includes(input.to)) return 'illegal_transition'

  const assignee = typeof input.meta.assignee === 'string' ? input.meta.assignee : null

  if (input.to === 'assigned' && !assignee) return 'assignee_required'
  if (input.to === 'in_progress' && input.leaseOwner !== input.actorId) return 'lease_required'

  if (input.to === 'awaiting_review') {
    const declared = Array.isArray(input.meta.artifacts) ? input.meta.artifacts.length : 0
    if (!input.hasArtifacts && declared === 0) return 'artifact_required'
  }

  if (input.to === 'done') {
    if (assignee && assignee === input.actorId) return 'reviewer_must_differ'
    if (typeof input.meta.clientId === 'string' && input.meta.clientId === input.actorId) {
      return 'reviewer_is_client'
    }
  }

  if (input.to === 'blocked' && !(input.reason && input.reason.trim().length > 0)) {
    return 'reason_required'
  }

  return null
}

export interface HandoffInput {
  toPrincipalId?: string | null
  summary?: string | null
  blockers?: readonly string[]
  nextSteps?: readonly string[]
}

/**
 * A handoff must transfer work: a receiver, a summary, and at least one
 * blocker or next step. Anything else is a notification, not a handoff.
 */
export function validateHandoff(input: HandoffInput): string | null {
  if (!input.toPrincipalId) return 'receiver_required'
  if (!input.summary || input.summary.trim().length === 0) return 'summary_required'
  const blockers = input.blockers?.filter((item) => item.trim().length > 0) ?? []
  const nextSteps = input.nextSteps?.filter((item) => item.trim().length > 0) ?? []
  if (blockers.length === 0 && nextSteps.length === 0) return 'work_required'
  return null
}

/** Handoff status machine: sent -> acknowledged -> closed, with pickup optional. */
export function canAcknowledge(status: string): boolean {
  return status === 'sent' || status === 'picked_up'
}

export function canClose(status: string): boolean {
  return status === 'sent' || status === 'picked_up' || status === 'acknowledged'
}


// ---------------------------------------------------------------------------
// Swarm outcome v1 lifecycle validation (pure, no money or custody logic)
// ---------------------------------------------------------------------------

export interface ValidationFailure {
  ok: false
  code: string
  errors: string[]
}

export type ScopePacketValidationResult =
  | { ok: true; value: ScopePacket }
  | ValidationFailure

type FailureCode = string

interface ErrorCollector {
  errors: string[]
  code: FailureCode | null
  fail: (code: FailureCode, message: string) => void
}

function createCollector(): ErrorCollector {
  const errors: string[] = []
  let code: FailureCode | null = null
  return {
    errors,
    get code() {
      return code
    },
    fail(nextCode: FailureCode, message: string) {
      if (code === null) code = nextCode
      errors.push(message)
    }
  } as ErrorCollector & { code: FailureCode | null }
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

function validateStringArray(
  value: unknown,
  field: string,
  collector: ErrorCollector
): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    collector.fail('invalid_scope_packet', `${field}: must be an array of strings`)
    return []
  }
  const result: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      collector.fail('invalid_scope_packet', `${field}[${index}]: must be a string`)
      continue
    }
    result.push(item)
  }
  return result
}

/**
 * Validates and normalizes a scope packet, including its deterministic
 * content-addressed `scopeHash`.
 */
export function validateScopePacket(input: unknown): ScopePacketValidationResult {
  const collector = createCollector()
  const { fail, errors } = collector

  if (!isRecord(input)) {
    return { ok: false, code: 'invalid_scope_packet', errors: ['scopePacket: must be an object'] }
  }

  const raw = input as unknown as Partial<ScopePacketInput> & { scopeHash?: unknown }

  if (!isNonEmptyString(raw.goal)) {
    fail('invalid_scope_packet', 'goal: must be a non-empty string')
  }
  if (!isNonEmptyString(raw.deliverableFormat)) {
    fail('invalid_scope_packet', 'deliverableFormat: must be a non-empty string')
  }

  const normalizedChecks: ScopeCheck[] = []
  const rawChecks = raw.checks
  if (!Array.isArray(rawChecks)) {
    fail('invalid_scope_checks', 'checks: must be an array of 3 to 6 checks')
  } else if (rawChecks.length < 3 || rawChecks.length > 6) {
    fail('invalid_scope_checks', 'checks: must contain between 3 and 6 checks')
  } else {
    const seenIds = new Set<string>()
    for (const [index, item] of rawChecks.entries()) {
      if (!isRecord(item)) {
        fail('invalid_scope_checks', `checks[${index}]: must be an object`)
        continue
      }
      const id = item.id
      const statement = item.statement
      const howToVerify = item.howToVerify
      const mandatory = item.mandatory
      const example = item.example

      let itemValid = true
      if (!isNonEmptyString(id)) {
        fail('invalid_scope_checks', `checks[${index}].id: must be a non-empty string`)
        itemValid = false
      } else if (seenIds.has(id)) {
        fail('invalid_scope_checks', `checks[${index}].id: duplicate check id "${id}"`)
        itemValid = false
      } else {
        seenIds.add(id)
      }
      if (!isNonEmptyString(statement)) {
        fail('invalid_scope_checks', `checks[${index}].statement: must be a non-empty string`)
        itemValid = false
      }
      if (!isNonEmptyString(howToVerify)) {
        fail('invalid_scope_checks', `checks[${index}].howToVerify: must be a non-empty string`)
        itemValid = false
      }
      if (typeof mandatory !== 'boolean') {
        fail('invalid_scope_checks', `checks[${index}].mandatory: must be a boolean`)
        itemValid = false
      }
      if (example !== undefined && !isNonEmptyString(example)) {
        fail('invalid_scope_checks', `checks[${index}].example: must be a non-empty string`)
        itemValid = false
      }
      if (itemValid) {
        normalizedChecks.push({
          id: id as string,
          statement: statement as string,
          ...(example !== undefined ? { example: example as string } : {}),
          howToVerify: howToVerify as string,
          mandatory: mandatory as boolean
        })
      }
    }
    if (
      normalizedChecks.length === rawChecks.length &&
      !normalizedChecks.some((check) => check.mandatory)
    ) {
      fail('invalid_scope_checks', 'checks: at least one check must be mandatory')
    }
  }

  const outOfScope = validateStringArray(raw.outOfScope, 'outOfScope', collector)
  const evidenceRequired = validateStringArray(raw.evidenceRequired, 'evidenceRequired', collector)

  let scopeVersion = 1
  if (raw.scopeVersion !== undefined) {
    if (!isIntegerAtLeast(raw.scopeVersion, 1)) {
      fail('invalid_scope_packet', 'scopeVersion: must be an integer >= 1')
    } else {
      scopeVersion = raw.scopeVersion
    }
  }

  let reworkAllowance = 1
  if (raw.reworkAllowance !== undefined) {
    if (!isIntegerAtLeast(raw.reworkAllowance, 0)) {
      fail('invalid_scope_packet', 'reworkAllowance: must be an integer >= 0')
    } else {
      reworkAllowance = raw.reworkAllowance
    }
  }

  let complexityBand: ComplexityBand | undefined
  if (raw.complexityBand !== undefined) {
    if (!isOneOf(raw.complexityBand, COMPLEXITY_BANDS)) {
      fail('invalid_scope_packet', `complexityBand: must be one of ${COMPLEXITY_BANDS.join(', ')}`)
    } else {
      complexityBand = raw.complexityBand
    }
  }

  let deadline: string | null = null
  if (raw.deadline !== undefined && raw.deadline !== null) {
    if (!isIsoTimestamp(raw.deadline)) {
      fail('invalid_scope_packet', 'deadline: must be null or an ISO timestamp')
    } else {
      deadline = raw.deadline
    }
  }

  let feeRegime: FeeRegime | undefined
  if (raw.feeRegime !== undefined) {
    if (!isOneOf(raw.feeRegime, FEE_REGIMES)) {
      fail('invalid_scope_packet', `feeRegime: must be one of ${FEE_REGIMES.join(', ')}`)
    } else {
      feeRegime = raw.feeRegime
    }
  }

  if (errors.length > 0) {
    return { ok: false, code: collector.code ?? 'invalid_scope_packet', errors }
  }

  const computedHash = computeScopeHash({
    goal: raw.goal as string,
    deliverableFormat: raw.deliverableFormat as string,
    checks: normalizedChecks,
    outOfScope,
    evidenceRequired,
    scopeVersion,
    ...(complexityBand !== undefined ? { complexityBand } : {}),
    deadline,
    reworkAllowance,
    ...(feeRegime !== undefined ? { feeRegime } : {})
  })

  if (raw.scopeHash !== undefined && raw.scopeHash !== computedHash) {
    return {
      ok: false,
      code: 'scope_hash_mismatch',
      errors: ['scopeHash: does not match the deterministic scope packet hash']
    }
  }

  const value: ScopePacket = {
    goal: raw.goal as string,
    deliverableFormat: raw.deliverableFormat as string,
    checks: normalizedChecks,
    outOfScope,
    evidenceRequired,
    scopeVersion,
    scopeHash: computedHash,
    deadline,
    reworkAllowance,
    ...(complexityBand !== undefined ? { complexityBand } : {}),
    ...(feeRegime !== undefined ? { feeRegime } : {})
  }

  return { ok: true, value }
}

/**
 * Re-validates a scope packet and verifies its stored `scopeHash` matches the
 * deterministic content address. Used by submission and review validation so
 * a stored packet can never be trusted after tampering.
 */
function verifyScopePacket(
  value: unknown
): { ok: true; value: ScopePacket } | { ok: false; errors: string[] } {
  if (!isRecord(value) || !isSha256Hash(value.scopeHash)) {
    return {
      ok: false,
      errors: ['scopePacket.scopeHash: must be a sha256:<64 hex> hash']
    }
  }
  const result = validateScopePacket(value)
  if (!result.ok) {
    return { ok: false, errors: result.errors }
  }
  if (
    result.value.scopeHash !== value.scopeHash ||
    computeScopeHash(result.value) !== value.scopeHash
  ) {
    return {
      ok: false,
      errors: ['scopePacket.scopeHash: does not match the deterministic scope packet hash']
    }
  }
  return { ok: true, value: result.value }
}

export interface WorkSubmissionInput {
  scopePacket: ScopePacket
  workerPrincipalId: string
  humanOwnerId?: string | null
  agentId?: string | null
  attemptNumber?: number
  previousAttemptsForScopeHash: number
  deliverableHash: string
  artifactManifest: ArtifactManifestEntry[]
  evidenceRefs?: string[]
  locktierReceiptRoot?: string | null
  scopeHash?: string
  scopeVersion?: number
}

export interface ValidatedWorkSubmission {
  scopeVersion: number
  scopeHash: string
  workerPrincipalId: string
  humanOwnerId: string | null
  agentId: string | null
  attemptNumber: number
  isFreeRework: boolean
  extraAttemptFlagged: boolean
  freeReworkUsed: number
  freeReworkRemaining: number
  deliverableHash: string
  artifactManifest: ArtifactManifestEntry[]
  evidenceRefs: string[]
  locktierReceiptRoot: string | null
}

export type WorkSubmissionValidationResult =
  | { ok: true; value: ValidatedWorkSubmission }
  | ValidationFailure

/**
 * Validates a work submission against its scope packet and tracks the
 * per-scope-hash attempt / free rework accounting. No funds are moved or
 * computed here: extra attempts are only flagged for downstream policy.
 */
export function validateWorkSubmission(input: unknown): WorkSubmissionValidationResult {
  const collector = createCollector()
  const { fail, errors } = collector

  if (!isRecord(input)) {
    return {
      ok: false,
      code: 'invalid_work_submission',
      errors: ['workSubmission: must be an object']
    }
  }

  const raw = input as unknown as Partial<WorkSubmissionInput>
  const verifiedScopePacket = verifyScopePacket(raw.scopePacket)
  if (!verifiedScopePacket.ok) {
    return {
      ok: false,
      code: 'scope_packet_tampered',
      errors: verifiedScopePacket.errors
    }
  }
  const scopePacket = verifiedScopePacket.value

  if (raw.scopeHash !== undefined && raw.scopeHash !== scopePacket.scopeHash) {
    fail('scope_hash_mismatch', 'scopeHash: does not match scopePacket.scopeHash')
  }
  if (raw.scopeVersion !== undefined && raw.scopeVersion !== scopePacket.scopeVersion) {
    fail('scope_version_mismatch', 'scopeVersion: does not match scopePacket.scopeVersion')
  }
  if (!isNonEmptyString(raw.workerPrincipalId)) {
    fail('invalid_work_submission', 'workerPrincipalId: must be a non-empty string')
  }

  let humanOwnerId: string | null = null
  if (raw.humanOwnerId !== undefined && raw.humanOwnerId !== null) {
    if (!isNonEmptyString(raw.humanOwnerId)) {
      fail('invalid_work_submission', 'humanOwnerId: must be null or a non-empty string')
    } else {
      humanOwnerId = raw.humanOwnerId
    }
  }

  let agentId: string | null = null
  if (raw.agentId !== undefined && raw.agentId !== null) {
    if (!isNonEmptyString(raw.agentId)) {
      fail('invalid_work_submission', 'agentId: must be null or a non-empty string')
    } else {
      agentId = raw.agentId
    }
  }

  const previousAttempts = raw.previousAttemptsForScopeHash
  let expectedAttempt: number | null = null
  if (!isIntegerAtLeast(previousAttempts, 0)) {
    fail('invalid_attempt_number', 'previousAttemptsForScopeHash: must be an integer >= 0')
  } else {
    expectedAttempt = previousAttempts + 1
  }

  let attemptNumber: number | null = null
  if (raw.attemptNumber !== undefined) {
    if (
      !isIntegerAtLeast(raw.attemptNumber, 1) ||
      (expectedAttempt !== null && raw.attemptNumber !== expectedAttempt)
    ) {
      fail(
        'invalid_attempt_number',
        expectedAttempt === null
          ? 'attemptNumber: must be a positive integer'
          : `attemptNumber: must equal ${expectedAttempt}`
      )
    } else {
      attemptNumber = raw.attemptNumber
    }
  } else if (expectedAttempt !== null) {
    attemptNumber = expectedAttempt
  }

  if (!isSha256Hash(raw.deliverableHash)) {
    fail('invalid_work_submission', 'deliverableHash: must be a sha256:<64 hex> hash')
  }

  const normalizedManifest: ArtifactManifestEntry[] = []
  if (!Array.isArray(raw.artifactManifest) || raw.artifactManifest.length === 0) {
    fail('invalid_artifact_manifest', 'artifactManifest: must be a non-empty array')
  } else {
    for (const [index, item] of raw.artifactManifest.entries()) {
      if (!isRecord(item)) {
        fail('invalid_artifact_manifest', `artifactManifest[${index}]: must be an object`)
        continue
      }
      let entryValid = true
      if (!isSha256Hash(item.sha256)) {
        fail('invalid_artifact_manifest', `artifactManifest[${index}].sha256: must be a sha256:<64 hex> hash`)
        entryValid = false
      }
      if (item.pathHash !== undefined && !isSha256Hash(item.pathHash)) {
        fail('invalid_artifact_manifest', `artifactManifest[${index}].pathHash: must be a sha256:<64 hex> hash`)
        entryValid = false
      }
      if (item.name !== undefined && !isValidArtifactName(item.name)) {
        fail(
          'invalid_artifact_manifest',
          `artifactManifest[${index}].name: must be a safe file name matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ without ".."`
        )
        entryValid = false
      }
      if (item.mimeType !== undefined && !isValidMimeType(item.mimeType)) {
        fail('invalid_artifact_manifest', `artifactManifest[${index}].mimeType: must be a valid lowercase MIME type`)
        entryValid = false
      }
      if (item.sizeBytes !== undefined && !isIntegerAtLeast(item.sizeBytes, 0)) {
        fail('invalid_artifact_manifest', `artifactManifest[${index}].sizeBytes: must be an integer >= 0`)
        entryValid = false
      }
      if (entryValid) {
        const entry: ArtifactManifestEntry = { sha256: item.sha256 as string }
        if (item.pathHash !== undefined) entry.pathHash = item.pathHash as string
        if (item.name !== undefined) entry.name = item.name as string
        if (item.mimeType !== undefined) entry.mimeType = item.mimeType as string
        if (item.sizeBytes !== undefined) entry.sizeBytes = item.sizeBytes as number
        normalizedManifest.push(entry)
      }
    }
  }

  let evidenceRefs: string[] = []
  if (raw.evidenceRefs !== undefined) {
    if (!Array.isArray(raw.evidenceRefs)) {
      fail('invalid_work_submission', 'evidenceRefs: must be an array of evidence references')
    } else {
      if (raw.evidenceRefs.length > MAX_EVIDENCE_REFS) {
        fail(
          'invalid_evidence_ref',
          `evidenceRefs: must contain at most ${MAX_EVIDENCE_REFS} items`
        )
      }
      for (const [index, ref] of raw.evidenceRefs.entries()) {
        if (!isValidEvidenceRef(ref)) {
          fail(
            'invalid_evidence_ref',
            `evidenceRefs[${index}]: must be a sha256 digest, urn, or opaque evidence id`
          )
        } else {
          evidenceRefs.push(ref)
        }
      }
    }
  }

  let locktierReceiptRoot: string | null = null
  if (raw.locktierReceiptRoot !== undefined && raw.locktierReceiptRoot !== null) {
    if (!isSha256Hash(raw.locktierReceiptRoot)) {
      fail('invalid_locktier_receipt_root', 'locktierReceiptRoot: must be null or a sha256:<64 hex> hash')
    } else {
      locktierReceiptRoot = raw.locktierReceiptRoot
    }
  }

  if (errors.length > 0 || attemptNumber === null) {
    return {
      ok: false,
      code: collector.code ?? 'invalid_work_submission',
      errors: errors.length > 0 ? errors : ['attemptNumber: could not be computed']
    }
  }

  const reworkAllowance = scopePacket.reworkAllowance
  const freeAttemptsAllowed = 1 + reworkAllowance
  const isFreeRework = attemptNumber > 1 && attemptNumber <= freeAttemptsAllowed
  const extraAttemptFlagged = attemptNumber > freeAttemptsAllowed
  const freeReworkUsed = Math.min(reworkAllowance, Math.max(0, attemptNumber - 1))
  const freeReworkRemaining = Math.max(0, reworkAllowance - freeReworkUsed)

  return {
    ok: true,
    value: {
      scopeVersion: scopePacket.scopeVersion,
      scopeHash: scopePacket.scopeHash,
      workerPrincipalId: raw.workerPrincipalId as string,
      humanOwnerId,
      agentId,
      attemptNumber,
      isFreeRework,
      extraAttemptFlagged,
      freeReworkUsed,
      freeReworkRemaining,
      deliverableHash: raw.deliverableHash as string,
      artifactManifest: normalizedManifest,
      evidenceRefs,
      locktierReceiptRoot
    }
  }
}

export interface StructuredReviewInput {
  scopePacket: ScopePacket
  workerPrincipalId: string
  clientId: string
  reviewerId: string
  reviewerKind: ReviewerKind
  scopeGate: ScopeGateResult
  checks: ReviewCheckResult[]
  qualityGrade?: number | null
  verdict: ReviewVerdict
  confidence: number
  reportHash: string
  attemptNumber: number
  payoutPct?: PayoutPct
  dispute?: DisputeMetadata
}

export interface ValidatedStructuredReview {
  reviewerId: string
  reviewerKind: ReviewerKind
  scopeGate: ScopeGateResult
  checks: ReviewCheckResult[]
  qualityGrade: number | null
  verdict: ReviewVerdict
  confidence: number
  reportHash: string
  payoutPct?: PayoutPct
  dispute?: DisputeMetadata
  nextAttemptWillBeFlagged: boolean
}

export type StructuredReviewValidationResult =
  | { ok: true; value: ValidatedStructuredReview }
  | ValidationFailure

/**
 * Validates a structured review: separation of duties, scope gate vs quality
 * grade/verdict consistency, mandatory scope checks, and payout percentage.
 */
export function validateStructuredReview(input: unknown): StructuredReviewValidationResult {
  const collector = createCollector()
  const { fail, errors } = collector

  if (!isRecord(input)) {
    return {
      ok: false,
      code: 'invalid_structured_review',
      errors: ['structuredReview: must be an object']
    }
  }

  const raw = input as unknown as Partial<StructuredReviewInput>

  if (!isNonEmptyString(raw.reviewerId)) {
    fail('invalid_structured_review', 'reviewerId: must be a non-empty string')
  }
  if (!isNonEmptyString(raw.workerPrincipalId)) {
    fail('invalid_structured_review', 'workerPrincipalId: must be a non-empty string')
  }
  if (!isNonEmptyString(raw.clientId)) {
    fail('invalid_structured_review', 'clientId: must be a non-empty string')
  }

  if (
    typeof raw.reviewerId === 'string' &&
    typeof raw.workerPrincipalId === 'string' &&
    raw.reviewerId === raw.workerPrincipalId
  ) {
    fail('reviewer_is_worker', 'reviewerId: reviewer must differ from the worker principal')
  } else if (
    typeof raw.reviewerId === 'string' &&
    typeof raw.clientId === 'string' &&
    raw.reviewerId === raw.clientId
  ) {
    fail('reviewer_is_client', 'reviewerId: reviewer must differ from the client')
  }

  if (!isOneOf(raw.reviewerKind, REVIEWER_KINDS)) {
    fail('invalid_structured_review', `reviewerKind: must be one of ${REVIEWER_KINDS.join(', ')}`)
  }
  if (!isOneOf(raw.scopeGate, SCOPE_GATE_RESULTS)) {
    fail('invalid_structured_review', `scopeGate: must be one of ${SCOPE_GATE_RESULTS.join(', ')}`)
  }
  if (!isOneOf(raw.verdict, REVIEW_VERDICTS)) {
    fail('invalid_structured_review', `verdict: must be one of ${REVIEW_VERDICTS.join(', ')}`)
  }
  if (!isFiniteNumber(raw.confidence) || raw.confidence < 0 || raw.confidence > 1) {
    fail('invalid_structured_review', 'confidence: must be a finite number in [0, 1]')
  }
  if (!isSha256Hash(raw.reportHash)) {
    fail('invalid_structured_review', 'reportHash: must be a sha256:<64 hex> hash')
  }

  const verifiedScopePacket = verifyScopePacket(raw.scopePacket)
  if (!verifiedScopePacket.ok) {
    return {
      ok: false,
      code: 'scope_packet_tampered',
      errors: verifiedScopePacket.errors
    }
  }
  const scopePacket = verifiedScopePacket.value
  const scopeChecksById = new Map<string, ScopeCheck>()
  for (const check of scopePacket.checks) {
    scopeChecksById.set(check.id, check)
  }

  const normalizedChecks: ReviewCheckResult[] = []
  const reviewCheckIds = new Set<string>()
  if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
    fail('invalid_review_checks', 'checks: must be a non-empty array')
  } else {
    for (const [index, item] of raw.checks.entries()) {
      if (!isRecord(item)) {
        fail('invalid_review_checks', `checks[${index}]: must be an object`)
        continue
      }
      let itemValid = true
      const id = item.id
      if (!isNonEmptyString(id)) {
        fail('invalid_review_checks', `checks[${index}].id: must be a non-empty string`)
        itemValid = false
      } else if (reviewCheckIds.has(id)) {
        fail('invalid_review_checks', `checks[${index}].id: duplicate check id "${id}"`)
        itemValid = false
      } else {
        reviewCheckIds.add(id)
      }
      if (item.status !== 'pass' && item.status !== 'fail') {
        fail('invalid_review_checks', `checks[${index}].status: must be "pass" or "fail"`)
        itemValid = false
      }
      if (!isValidReasonCode(item.reasonCode)) {
        fail(
          'invalid_reason_code',
          `checks[${index}].reasonCode: must be a snake_case code matching ^[a-z][a-z0-9_]{1,63}$`
        )
        itemValid = false
      }
      if (item.reasonHash !== undefined && !isSha256Hash(item.reasonHash)) {
        fail('invalid_review_checks', `checks[${index}].reasonHash: must be a sha256:<64 hex> hash`)
        itemValid = false
      }
      if (itemValid) {
        if (!scopeChecksById.has(id as string)) {
          fail('unknown_scope_check', `checks[${index}].id: "${id as string}" is not in the scope packet`)
          continue
        }
        const normalized: ReviewCheckResult = {
          id: id as string,
          status: item.status as 'pass' | 'fail',
          reasonCode: item.reasonCode as string,
          ...(item.reasonHash !== undefined ? { reasonHash: item.reasonHash as string } : {})
        }
        normalizedChecks.push(normalized)
      }
    }
  }

  for (const scopeCheck of scopeChecksById.values()) {
    if (scopeCheck.mandatory && !reviewCheckIds.has(scopeCheck.id)) {
      fail(
        'missing_mandatory_check',
        `checks: mandatory scope check "${scopeCheck.id}" is missing from the review`
      )
    }
  }

  if (raw.scopeGate === 'pass') {
    const mandatoryFailed = normalizedChecks.some((check) => {
      const scopeCheck = scopeChecksById.get(check.id)
      return scopeCheck?.mandatory === true && check.status === 'fail'
    })
    if (mandatoryFailed) {
      fail(
        'scope_gate_mismatch',
        'scopeGate: cannot be "pass" when a mandatory scope check failed'
      )
    }
  }

  const qualityGrade = raw.qualityGrade
  if (raw.scopeGate === 'fail') {
    if (qualityGrade !== undefined && qualityGrade !== null) {
      fail(
        'quality_grade_forbidden_on_scope_fail',
        'qualityGrade: must be absent or null when scopeGate is "fail"'
      )
    }
    if (raw.verdict === 'pass') {
      fail('pass_forbidden_on_scope_fail', 'verdict: must not be "pass" when scopeGate is "fail"')
    }
  } else if (raw.scopeGate === 'pass') {
    if (!isFiniteNumber(qualityGrade) || qualityGrade < 0 || qualityGrade > 5) {
      fail(
        'quality_grade_required',
        'qualityGrade: must be a finite number in [0, 5] when scopeGate is "pass"'
      )
    }
  }

  if (raw.dispute !== undefined && isRecord(raw.dispute)) {
    const appealReasonCode = raw.dispute.appealReasonCode
    if (appealReasonCode !== undefined && !isValidReasonCode(appealReasonCode)) {
      fail(
        'invalid_reason_code',
        'dispute.appealReasonCode: must be a snake_case code matching ^[a-z][a-z0-9_]{1,63}$'
      )
    }
  }

  if (raw.payoutPct !== undefined) {
    if (!isPayoutPctValue(raw.payoutPct)) {
      fail('invalid_payout_pct', 'payoutPct: must be one of 0, 50, 100')
    } else {
      const payoutPct = raw.payoutPct
      if (
        (raw.scopeGate === 'fail' || raw.verdict === 'rework' || raw.verdict === 'reject') &&
        payoutPct > 0
      ) {
        fail(
          'invalid_payout_pct',
          'payoutPct must be 0 or omitted when scopeGate is fail or verdict is rework/reject'
        )
      }
      const isResolvedSplit = isRecord(raw.dispute) && raw.dispute.status === 'resolved_split'
      if (payoutPct === 50 && !isResolvedSplit) {
        fail(
          'invalid_payout_pct',
          'payoutPct of 50 is only allowed for resolved_split dispute resolution'
        )
      }
      if (raw.verdict === 'pass' && payoutPct === 0) {
        fail('invalid_payout_pct', 'payoutPct cannot be 0 when verdict is pass')
      }
    }
  }

  const attemptNumber = raw.attemptNumber
  if (!isIntegerAtLeast(attemptNumber, 1)) {
    fail('invalid_attempt_number', 'attemptNumber: must be a positive integer')
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: collector.code ?? 'invalid_structured_review',
      errors
    }
  }

  const validAttemptNumber = attemptNumber as number
  const reworkAllowance = scopePacket.reworkAllowance
  const nextAttemptWillBeFlagged =
    raw.verdict === 'rework' && validAttemptNumber + 1 > 1 + reworkAllowance

  const value: ValidatedStructuredReview = {
    reviewerId: raw.reviewerId as string,
    reviewerKind: raw.reviewerKind as ReviewerKind,
    scopeGate: raw.scopeGate as ScopeGateResult,
    checks: normalizedChecks,
    qualityGrade:
      qualityGrade === undefined || qualityGrade === null ? null : (qualityGrade as number),
    verdict: raw.verdict as ReviewVerdict,
    confidence: raw.confidence as number,
    reportHash: raw.reportHash as string,
    ...(raw.payoutPct !== undefined ? { payoutPct: raw.payoutPct as PayoutPct } : {}),
    ...(raw.dispute !== undefined ? { dispute: raw.dispute as DisputeMetadata } : {}),
    nextAttemptWillBeFlagged
  }

  return { ok: true, value }
}
