// SPDX-License-Identifier: GPL-3.0-or-later
import { prefixedId } from '@opendkg/core'
import { OutcomeEventIdConflictError } from '@opendkg/db'
import { authorize } from '@opendkg/identity'
import { validateStructuredReview, validateWorkSubmission } from '@opendkg/agents'
import {
  isSha256Hash,
  SWARM_OUTCOME_SCHEMA_VERSION,
  SWARM_OUTCOME_EVENT_TYPES,
  type ArtifactManifestEntry,
  type DisputeMetadata,
  type NodeEnvelope,
  type PayoutPct,
  type ReviewCheckResult,
  type ReviewerKind,
  type ReviewVerdict,
  type ScopeGateResult,
  type ScopePacket,
  type SwarmOutcomeEvent,
  type SwarmOutcomeEventType,
  type TaskClosedFinalState
} from '@opendkg/shared'
import {
  asRecord,
  optionalString,
  readJsonBody,
  sendJson,
  sendProblem,
  type RouteContext
} from '../http.js'
import { parseLimitQuery } from '../validation.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractScopePacket(meta: Record<string, unknown>): ScopePacket | null {
  const raw = meta.scopePacket
  if (!isRecord(raw)) return null
  if (typeof raw.scopeHash !== 'string' || !Array.isArray(raw.checks)) return null
  return raw as unknown as ScopePacket
}

function readMaybeNullableString(
  body: Record<string, unknown>,
  key: string
): string | null | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') return value
  return undefined
}

/**
 * Handles:
 * - `GET /api/v1/outcomes/public-key`
 * - `GET /api/v1/outcomes`
 * - `POST /api/v1/tasks/:id/submit`
 * - `POST /api/v1/tasks/:id/review`
 * - `POST /api/v1/tasks/:id/close`
 */
export async function handleOutcomeRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1) return false

  if (
    request.method === 'GET' &&
    segments.length === 4 &&
    segments[2] === 'outcomes' &&
    segments[3] === 'public-key'
  ) {
    if (!options.outcomes) {
      sendProblem(response, 503, 'outcomes_unavailable', 'Outcome signing is not configured')
      return true
    }
    const active = await options.outcomes.getActivePublicKey()
    const keys = await options.outcomes.listPublicKeys()
    sendJson(response, 200, {
      schema: SWARM_OUTCOME_SCHEMA_VERSION,
      keyId: active.keyId,
      algorithm: active.algorithm,
      publicKeyPem: active.publicKeyPem,
      publicKeyBase64: active.publicKeyBase64,
      createdAt: active.createdAt,
      active,
      keys
    })
    return true
  }

  if (request.method === 'GET' && segments.length === 3 && segments[2] === 'outcomes') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (!options.outcomes) {
      sendProblem(response, 503, 'outcomes_unavailable', 'Outcome signing is not configured')
      return true
    }

    const workspaceIdParam = url.searchParams.get('workspaceId')
    const taskId = url.searchParams.get('taskId') ?? undefined
    const eventRaw = url.searchParams.get('event')
    let event: SwarmOutcomeEventType | undefined
    if (eventRaw !== null) {
      if (!(SWARM_OUTCOME_EVENT_TYPES as readonly string[]).includes(eventRaw)) {
        sendProblem(response, 400, 'invalid_event_type', 'event is not a valid outcome event type')
        return true
      }
      event = eventRaw as SwarmOutcomeEventType
    }
    const afterEventId = url.searchParams.get('afterEventId') ?? undefined
    const cursor = url.searchParams.get('cursor') ?? undefined
    const limit = parseLimitQuery(url.searchParams.get('limit'), 50, 200)

    let effectiveWorkspaceId = workspaceIdParam
    if (!effectiveWorkspaceId) {
      if (taskId === undefined) {
        sendProblem(response, 400, 'missing_workspace', 'workspaceId or taskId is required')
        return true
      }
      const task = await options.store.get(taskId)
      if (!task) {
        sendProblem(response, 404, 'not_found', 'Task not found')
        return true
      }
      effectiveWorkspaceId = task.workspaceId
    }
    if (await denied('read', effectiveWorkspaceId)) return true

    const page = await options.outcomes.listOutcomes({
      workspaceId: effectiveWorkspaceId,
      taskId,
      event,
      afterEventId,
      cursor,
      limit
    })
    const publicKey = await options.outcomes.getActivePublicKey()
    sendJson(response, 200, {
      schema: SWARM_OUTCOME_SCHEMA_VERSION,
      items: page.items,
      nextCursor: page.nextCursor,
      publicKey
    })
    return true
  }

  if (
    request.method === 'POST' &&
    segments.length === 5 &&
    segments[2] === 'tasks' &&
    segments[3] &&
    segments[4] === 'submit'
  ) {
    const taskId = segments[3]!
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const task = await options.store.get(taskId)
    if (!task || task.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (task.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot submit work on a deleted task')
      return true
    }
    if (await denied('write', task.workspaceId, task.moduleId)) return true

    const scopePacket = extractScopePacket(task.meta)
    if (!scopePacket) {
      sendProblem(response, 400, 'scope_packet_required', 'Task has no scope packet')
      return true
    }
    if (task.status !== 'in_progress') {
      sendProblem(response, 409, 'invalid_task_state', 'Task must be in progress to submit work')
      return true
    }
    if (task.leaseOwner !== principal.id) {
      sendProblem(response, 409, 'lease_required', 'Caller must hold the active lease on this task')
      return true
    }
    if (task.leaseExpiresAt !== null && Date.parse(task.leaseExpiresAt) <= Date.now()) {
      sendProblem(response, 409, 'lease_expired', 'Task lease has expired; reclaim before submitting')
      return true
    }

    const body = asRecord(await readJsonBody(request))
    const existingSubmissions = Array.isArray(task.meta.submissions)
      ? (task.meta.submissions as Array<Record<string, unknown>>)
      : []
    const previousAttemptsForScopeHash = existingSubmissions.filter(
      (submission) => submission.scopeHash === scopePacket.scopeHash
    ).length
    const workerPrincipalId = principal.id
    if (body.workerPrincipalId !== undefined && body.workerPrincipalId !== workerPrincipalId) {
      sendProblem(
        response,
        403,
        'principal_mismatch',
        'workerPrincipalId must match authenticated principal'
      )
      return true
    }
    let humanOwnerId: string | null
    let agentId: string | null
    if (principal.kind === 'agent') {
      agentId = principal.id
      humanOwnerId = principal.ownerPrincipalId ?? null
      if (body.agentId !== undefined && body.agentId !== agentId) {
        sendProblem(
          response,
          403,
          'principal_mismatch',
          'agentId must match authenticated agent principal'
        )
        return true
      }
      if (body.humanOwnerId !== undefined && body.humanOwnerId !== humanOwnerId) {
        sendProblem(
          response,
          403,
          'principal_mismatch',
          'humanOwnerId must match authenticated agent ownerPrincipalId'
        )
        return true
      }
    } else if (principal.kind === 'human') {
      humanOwnerId = principal.id
      if (body.humanOwnerId !== undefined && body.humanOwnerId !== humanOwnerId) {
        sendProblem(
          response,
          403,
          'principal_mismatch',
          'humanOwnerId must match authenticated human principal'
        )
        return true
      }
      if (body.agentId !== undefined && body.agentId !== null) {
        if (typeof body.agentId !== 'string' || body.agentId.length === 0) {
          sendProblem(
            response,
            403,
            'principal_mismatch',
            'agentId must reference an active agent owned by the authenticated principal'
          )
          return true
        }
        const agentPrincipal = await options.identity.getPrincipal(body.agentId)
        if (
          !agentPrincipal ||
          agentPrincipal.kind !== 'agent' ||
          agentPrincipal.status !== 'active' ||
          agentPrincipal.ownerPrincipalId !== principal.id
        ) {
          sendProblem(
            response,
            403,
            'principal_mismatch',
            'agentId must reference an active agent owned by the authenticated principal'
          )
          return true
        }
        agentId = body.agentId
      } else {
        agentId = null
      }
    } else {
      humanOwnerId = null
      agentId = null
      if (body.humanOwnerId !== undefined && body.humanOwnerId !== null) {
        sendProblem(
          response,
          403,
          'principal_mismatch',
          'humanOwnerId must be null for system principals'
        )
        return true
      }
      if (body.agentId !== undefined && body.agentId !== null) {
        sendProblem(
          response,
          403,
          'principal_mismatch',
          'agentId must be null for system principals'
        )
        return true
      }
    }

    const validated = validateWorkSubmission({
      scopePacket,
      workerPrincipalId,
      humanOwnerId,
      agentId,
      attemptNumber: body.attemptNumber as number | undefined,
      previousAttemptsForScopeHash,
      deliverableHash: body.deliverableHash as string,
      artifactManifest: body.artifactManifest as ArtifactManifestEntry[],
      evidenceRefs: body.evidenceRefs as string[] | undefined,
      locktierReceiptRoot: body.locktierReceiptRoot as string | null | undefined,
      scopeHash: optionalString(body, 'scopeHash'),
      scopeVersion: typeof body.scopeVersion === 'number' ? body.scopeVersion : undefined
    })
    if (!validated.ok) {
      sendProblem(
        response,
        400,
        validated.code,
        'Invalid work submission',
        validated.errors.join('; ')
      )
      return true
    }
    const v = validated.value

    const submissionId = prefixedId('sub')
    const eventId =
      optionalString(body, 'eventId') ??
      optionalString(body, 'idempotencyKey') ??
      prefixedId('evt')
    const occurredAt = new Date().toISOString()
    const submissionRecord: Record<string, unknown> = {
      submissionId,
      scopeVersion: v.scopeVersion,
      scopeHash: v.scopeHash,
      workerPrincipalId: v.workerPrincipalId,
      humanOwnerId: v.humanOwnerId,
      agentId: v.agentId,
      attemptNumber: v.attemptNumber,
      isFreeRework: v.isFreeRework,
      extraAttemptFlagged: v.extraAttemptFlagged,
      deliverableHash: v.deliverableHash,
      artifactManifest: v.artifactManifest,
      evidenceRefs: v.evidenceRefs,
      locktierReceiptRoot: v.locktierReceiptRoot,
      submittedAt: occurredAt
    }
    const existingArtifacts = Array.isArray(task.meta.artifacts)
      ? (task.meta.artifacts as unknown[])
      : []
    const nextArtifacts = existingArtifacts.includes(v.deliverableHash)
      ? existingArtifacts
      : [...existingArtifacts, v.deliverableHash]

    const nextMeta = {
      ...task.meta,
      assignee: principal.id,
      artifacts: nextArtifacts,
      submissions: [...existingSubmissions, submissionRecord],
      latestSubmissionId: submissionId,
      attemptCount: existingSubmissions.length + 1
    }

    let updatedTask: NodeEnvelope
    let outcomeEvent = null
    if (options.outcomes) {
      const event: SwarmOutcomeEvent = {
        schema: SWARM_OUTCOME_SCHEMA_VERSION,
        event: 'work.submitted',
        eventId,
        taskId: task.id,
        workspaceId: task.workspaceId,
        occurredAt,
        ...(scopePacket.feeRegime !== undefined ? { feeRegime: scopePacket.feeRegime } : {}),
        submissionId,
        scopeVersion: v.scopeVersion,
        scopeHash: v.scopeHash,
        workerPrincipalId: v.workerPrincipalId,
        humanOwnerId: v.humanOwnerId,
        agentId: v.agentId,
        attemptNumber: v.attemptNumber,
        extraAttemptFlagged: v.extraAttemptFlagged,
        deliverableHash: v.deliverableHash,
        artifactManifest: v.artifactManifest,
        ...(v.evidenceRefs.length > 0 ? { evidenceRefs: v.evidenceRefs } : {}),
        ...(v.locktierReceiptRoot !== null
          ? { locktierReceiptRoot: v.locktierReceiptRoot }
          : {})
      }
      try {
        const result = await options.outcomes.updateTaskWithOutcomes({
          update: {
            id: task.id,
            expectedVersion: task.version,
            authorPrincipalId: principal.id,
            patch: { status: 'awaiting_review', meta: nextMeta }
          },
          outcomeEvents: [event]
        })
        updatedTask = result.task
        outcomeEvent = result.outcomeEvents[0] ?? null
      } catch (error) {
        if (error instanceof OutcomeEventIdConflictError) {
          sendProblem(response, 409, 'event_id_conflict', error.message)
          return true
        }
        throw error
      }
    } else {
      updatedTask = await options.store.update({
        id: task.id,
        expectedVersion: task.version,
        authorPrincipalId: principal.id,
        patch: { status: 'awaiting_review', meta: nextMeta }
      })
    }

    await publishLatest(task.workspaceId)
    sendJson(response, 201, {
      task: updatedTask,
      submission: submissionRecord,
      outcomeEvent,
      extraAttemptFlagged: v.extraAttemptFlagged,
      freeReworkUsed: v.freeReworkUsed,
      freeReworkRemaining: v.freeReworkRemaining
    })
    return true
  }

  if (
    request.method === 'POST' &&
    segments.length === 5 &&
    segments[2] === 'tasks' &&
    segments[3] &&
    segments[4] === 'review'
  ) {
    const taskId = segments[3]!
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const task = await options.store.get(taskId)
    if (!task || task.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (task.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot review a deleted task')
      return true
    }
    if (await denied('write', task.workspaceId, task.moduleId)) return true
    if (task.status !== 'awaiting_review') {
      sendProblem(response, 409, 'invalid_task_state', 'Task must be awaiting review')
      return true
    }

    const scopePacket = extractScopePacket(task.meta)
    if (!scopePacket) {
      sendProblem(response, 400, 'scope_packet_required', 'Task has no scope packet')
      return true
    }
    const submissions = Array.isArray(task.meta.submissions)
      ? (task.meta.submissions as Array<Record<string, unknown>>)
      : []
    if (submissions.length === 0) {
      sendProblem(response, 400, 'submission_not_found', 'Task has no submission to review')
      return true
    }

    const body = asRecord(await readJsonBody(request))
    const requestedSubmissionId = optionalString(body, 'submissionId')
    const latestSubmissionId =
      typeof task.meta.latestSubmissionId === 'string' ? task.meta.latestSubmissionId : undefined
    const lastSubmission = submissions[submissions.length - 1]!
    const fallbackSubmissionId =
      latestSubmissionId ??
      (typeof lastSubmission.submissionId === 'string' ? lastSubmission.submissionId : undefined)
    const targetSubmissionId = requestedSubmissionId ?? fallbackSubmissionId
    const submission =
      targetSubmissionId === undefined
        ? undefined
        : submissions.find((item) => item.submissionId === targetSubmissionId)
    if (!submission || targetSubmissionId === undefined) {
      sendProblem(response, 400, 'submission_not_found', 'Submission not found')
      return true
    }

    const workerPrincipalId = String(submission.workerPrincipalId)
    const clientId =
      typeof task.meta.clientId === 'string' ? task.meta.clientId : task.createdBy
    const attemptNumber = Number(submission.attemptNumber)
    const requestedReviewerKind = optionalString(body, 'reviewerKind')
    let derivedReviewerKind: ReviewerKind
    if (principal.kind === 'agent') {
      if (requestedReviewerKind && requestedReviewerKind !== 'ai') {
        sendProblem(
          response,
          403,
          'reviewer_kind_mismatch',
          'Agent reviewers must use reviewerKind "ai"'
        )
        return true
      }
      derivedReviewerKind = 'ai'
    } else if (principal.kind === 'human') {
      if (
        requestedReviewerKind &&
        requestedReviewerKind !== 'human' &&
        requestedReviewerKind !== 'mixed'
      ) {
        sendProblem(
          response,
          403,
          'reviewer_kind_mismatch',
          'Human reviewers must use reviewerKind "human" or "mixed"'
        )
        return true
      }
      derivedReviewerKind = requestedReviewerKind === 'mixed' ? 'mixed' : 'human'
    } else {
      if (requestedReviewerKind && requestedReviewerKind !== 'ai') {
        sendProblem(
          response,
          403,
          'reviewer_kind_mismatch',
          'System reviewers must use reviewerKind "ai"'
        )
        return true
      }
      derivedReviewerKind = 'ai'
    }
    const validated = validateStructuredReview({
      scopePacket,
      workerPrincipalId,
      clientId,
      reviewerId: principal.id,
      reviewerKind: derivedReviewerKind,
      scopeGate: body.scopeGate as ScopeGateResult,
      checks: body.checks as ReviewCheckResult[],
      qualityGrade: body.qualityGrade as number | null | undefined,
      verdict: body.verdict as ReviewVerdict,
      confidence: body.confidence as number,
      reportHash: body.reportHash as string,
      attemptNumber,
      payoutPct: body.payoutPct as PayoutPct | undefined,
      dispute: body.dispute as DisputeMetadata | undefined
    })
    if (!validated.ok) {
      const status =
        validated.code === 'reviewer_is_worker' || validated.code === 'reviewer_is_client'
          ? 403
          : 400
      sendProblem(
        response,
        status,
        validated.code,
        status === 403 ? 'Reviewer separation of duties violated' : 'Invalid structured review',
        validated.errors.join('; ')
      )
      return true
    }
    const v = validated.value
    const clientFeedbackHash = readMaybeNullableString(body, 'clientFeedbackHash')
    const workerFeedbackHash = readMaybeNullableString(body, 'workerFeedbackHash')
    if (clientFeedbackHash !== undefined && clientFeedbackHash !== null && !isSha256Hash(clientFeedbackHash)) {
      sendProblem(response, 400, 'invalid_feedback_hash', 'clientFeedbackHash must be a sha256:<64-hex> digest')
      return true
    }
    if (workerFeedbackHash !== undefined && workerFeedbackHash !== null && !isSha256Hash(workerFeedbackHash)) {
      sendProblem(response, 400, 'invalid_feedback_hash', 'workerFeedbackHash must be a sha256:<64-hex> digest')
      return true
    }
    const occurredAt = new Date().toISOString()
    const reviewEventId =
      optionalString(body, 'eventId') ??
      optionalString(body, 'idempotencyKey') ??
      prefixedId('evt')
    const reviewId = prefixedId('rev')
    const payoutPct =
      v.payoutPct ?? (v.verdict === 'pass' ? 100 : v.verdict === 'reject' ? 0 : undefined)

    const reviewRecord: Record<string, unknown> = {
      reviewId,
      eventId: reviewEventId,
      submissionId: targetSubmissionId,
      reviewerId: principal.id,
      reviewerKind: v.reviewerKind,
      verdict: v.verdict,
      scopeGate: v.scopeGate,
      checks: v.checks,
      qualityGrade: v.qualityGrade,
      confidence: v.confidence,
      reportHash: v.reportHash,
      ...(payoutPct !== undefined ? { payoutPct } : {}),
      ...(v.dispute !== undefined ? { dispute: v.dispute } : {}),
      reviewedAt: occurredAt
    }
    const existingReviews = Array.isArray(task.meta.reviews)
      ? (task.meta.reviews as unknown[])
      : []
    const reworkCount = typeof task.meta.reworkCount === 'number' ? task.meta.reworkCount : 0
    const nextStatus = v.verdict === 'pass' ? 'done' : v.verdict === 'rework' ? 'in_progress' : 'blocked'
    const finalState: TaskClosedFinalState | undefined =
      v.verdict === 'pass'
        ? attemptNumber === 1
          ? 'passed_first'
          : 'passed_after_rework'
        : v.verdict === 'reject'
          ? 'rejected'
          : undefined
    const nextMeta: Record<string, unknown> = {
      ...task.meta,
      reviews: [...existingReviews, reviewRecord],
      ...(v.verdict === 'rework' ? { reworkCount: reworkCount + 1 } : {}),
      ...(v.verdict === 'reject' ? { blockedReason: 'review_rejected' } : {}),
      ...(finalState !== undefined
        ? { outcomeClosed: true, closedAt: occurredAt, closedFinalState: finalState }
        : {})
    }

    let updatedTask: NodeEnvelope
    let outcomeEvent = null
    let closedOutcomeEvent = null
    if (options.outcomes) {
      const reviewOutcome: SwarmOutcomeEvent = {
        schema: SWARM_OUTCOME_SCHEMA_VERSION,
        event: 'review.recorded',
        eventId: reviewEventId,
        taskId: task.id,
        workspaceId: task.workspaceId,
        occurredAt,
        ...(scopePacket.feeRegime !== undefined ? { feeRegime: scopePacket.feeRegime } : {}),
        ...(payoutPct !== undefined ? { payoutPct } : {}),
        ...(v.dispute !== undefined ? { dispute: v.dispute } : {}),
        submissionId: targetSubmissionId,
        scopeVersion: scopePacket.scopeVersion,
        scopeHash: scopePacket.scopeHash,
        deliverableHash: String(submission.deliverableHash),
        reviewerId: principal.id,
        reviewerKind: v.reviewerKind,
        verdict: v.verdict,
        scopeGate: v.scopeGate,
        checks: v.checks,
        ...(v.scopeGate === 'pass' ? { qualityGrade: v.qualityGrade } : {}),
        confidence: v.confidence,
        reportHash: v.reportHash
      }
      const outcomeEvents: SwarmOutcomeEvent[] = [reviewOutcome]
      if (finalState !== undefined) {
        const closedOutcome: SwarmOutcomeEvent = {
          schema: SWARM_OUTCOME_SCHEMA_VERSION,
          event: 'task.closed',
          eventId: prefixedId('evt'),
          taskId: task.id,
          workspaceId: task.workspaceId,
          occurredAt,
          ...(scopePacket.feeRegime !== undefined ? { feeRegime: scopePacket.feeRegime } : {}),
          ...(payoutPct !== undefined ? { payoutPct } : {}),
          ...(v.dispute !== undefined ? { dispute: v.dispute } : {}),
          scopeVersion: scopePacket.scopeVersion,
          scopeHash: scopePacket.scopeHash,
          finalState,
          revisionCount: Math.max(0, attemptNumber - 1),
          cycleHours: Math.max(
            0,
            Number(((Date.now() - Date.parse(task.createdAt)) / 3_600_000).toFixed(4))
          ),
          onTime: scopePacket.deadline
            ? Date.parse(occurredAt) <= Date.parse(scopePacket.deadline)
            : true,
          workerPrincipalId,
          ...(clientFeedbackHash !== undefined ? { clientFeedbackHash } : {}),
          ...(workerFeedbackHash !== undefined ? { workerFeedbackHash } : {})
        }
        outcomeEvents.push(closedOutcome)
      }
      try {
        const result = await options.outcomes.updateTaskWithOutcomes({
          update: {
            id: task.id,
            expectedVersion: task.version,
            authorPrincipalId: principal.id,
            patch: { status: nextStatus, meta: nextMeta }
          },
          releaseLeaseForPrincipalId: v.verdict !== 'rework' ? workerPrincipalId : null,
          outcomeEvents
        })
        updatedTask = result.task
        outcomeEvent = result.outcomeEvents[0] ?? null
        closedOutcomeEvent =
          finalState !== undefined ? (result.outcomeEvents[1] ?? null) : null
      } catch (error) {
        if (error instanceof OutcomeEventIdConflictError) {
          sendProblem(response, 409, 'event_id_conflict', error.message)
          return true
        }
        throw error
      }
    } else {
      if (v.verdict !== 'rework') {
        await options.tasks.releaseLease({ taskId: task.id, principalId: workerPrincipalId })
      }
      updatedTask = await options.store.update({
        id: task.id,
        expectedVersion: task.version,
        authorPrincipalId: principal.id,
        patch: { status: nextStatus, meta: nextMeta }
      })
    }

    await publishLatest(task.workspaceId)
    sendJson(response, 201, {
      task: updatedTask,
      review: reviewRecord,
      outcomeEvent,
      closedOutcomeEvent,
      nextAttemptWillBeFlagged: v.nextAttemptWillBeFlagged
    })
    return true
  }

  if (
    request.method === 'POST' &&
    segments.length === 5 &&
    segments[2] === 'tasks' &&
    segments[3] &&
    segments[4] === 'close'
  ) {
    const taskId = segments[3]!
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const task = await options.store.get(taskId)
    if (!task || task.type !== 'task') {
      sendProblem(response, 404, 'not_found', 'Task not found')
      return true
    }
    if (task.deletedAt) {
      sendProblem(response, 409, 'node_deleted', 'Cannot close a deleted task')
      return true
    }
    if (await denied('write', task.workspaceId, task.moduleId)) return true

    const scopePacket = extractScopePacket(task.meta)
    if (!scopePacket) {
      sendProblem(response, 400, 'scope_packet_required', 'Task has no scope packet')
      return true
    }
    const alreadyClosed =
      task.meta.outcomeClosed === true ||
      task.status === 'done' ||
      (task.status === 'blocked' &&
        (task.meta.blockedReason === 'review_rejected' ||
          task.meta.blockedReason === 'abandoned' ||
          task.meta.blockedReason === 'expired'))
    if (alreadyClosed) {
      sendProblem(response, 409, 'task_already_closed', 'Task is already closed')
      return true
    }
    if (task.status === 'awaiting_review') {
      const clientId = typeof task.meta.clientId === 'string' ? task.meta.clientId : task.createdBy
      const isAdmin = await authorize(options.identity, principal.id, 'admin', {
        workspaceId: task.workspaceId
      })
      if (principal.id !== clientId && !isAdmin) {
        sendProblem(
          response,
          403,
          'forbidden',
          'Only the task client or a workspace admin can close a task awaiting review'
        )
        return true
      }
    }

    const body = asRecord(await readJsonBody(request))
    const rawFinalState = body.finalState
    if (rawFinalState !== 'abandoned' && rawFinalState !== 'expired') {
      sendProblem(
        response,
        400,
        'invalid_final_state',
        'finalState must be "abandoned" or "expired"'
      )
      return true
    }
    const finalState: TaskClosedFinalState = rawFinalState
    const occurredAt = new Date().toISOString()
    const nextMeta: Record<string, unknown> = {
      ...task.meta,
      blockedReason: finalState,
      outcomeClosed: true,
      closedAt: occurredAt,
      closedFinalState: finalState
    }

    let updatedTask: NodeEnvelope
    let closedOutcomeEvent = null
    if (options.outcomes) {
      const submissions = Array.isArray(task.meta.submissions)
        ? (task.meta.submissions as Array<Record<string, unknown>>)
        : []
      const lastSubmission = submissions[submissions.length - 1]
      const workerPrincipalId =
        typeof lastSubmission?.workerPrincipalId === 'string'
          ? lastSubmission.workerPrincipalId
          : task.leaseOwner
      const closedOutcome: SwarmOutcomeEvent = {
        schema: SWARM_OUTCOME_SCHEMA_VERSION,
        event: 'task.closed',
        eventId:
          optionalString(body, 'eventId') ??
          optionalString(body, 'idempotencyKey') ??
          prefixedId('evt'),
        taskId: task.id,
        workspaceId: task.workspaceId,
        occurredAt,
        ...(scopePacket.feeRegime !== undefined ? { feeRegime: scopePacket.feeRegime } : {}),
        payoutPct: 0,
        scopeVersion: scopePacket.scopeVersion,
        scopeHash: scopePacket.scopeHash,
        finalState,
        revisionCount: Math.max(0, submissions.length - 1),
        cycleHours: Math.max(
          0,
          Number(((Date.now() - Date.parse(task.createdAt)) / 3_600_000).toFixed(4))
        ),
        onTime: scopePacket.deadline
          ? Date.parse(occurredAt) <= Date.parse(scopePacket.deadline)
          : true,
        ...(workerPrincipalId ? { workerPrincipalId } : {})
      }
      try {
        const result = await options.outcomes.updateTaskWithOutcomes({
          update: {
            id: task.id,
            expectedVersion: task.version,
            authorPrincipalId: principal.id,
            patch: { status: 'blocked', meta: nextMeta }
          },
          releaseLeaseForPrincipalId: task.leaseOwner,
          outcomeEvents: [closedOutcome]
        })
        updatedTask = result.task
        closedOutcomeEvent = result.outcomeEvents[0] ?? null
      } catch (error) {
        if (error instanceof OutcomeEventIdConflictError) {
          sendProblem(response, 409, 'event_id_conflict', error.message)
          return true
        }
        throw error
      }
    } else {
      if (task.leaseOwner) {
        await options.tasks.releaseLease({ taskId: task.id, principalId: task.leaseOwner })
      }
      updatedTask = await options.store.update({
        id: task.id,
        expectedVersion: task.version,
        authorPrincipalId: principal.id,
        patch: {
          status: 'blocked',
          meta: nextMeta
        }
      })
    }

    await publishLatest(task.workspaceId)
    sendJson(response, 200, { task: updatedTask, closedOutcomeEvent })
    return true
  }

  return false
}
