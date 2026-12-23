// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { verifyOutcomePayload } from '@opendkg/core'
import {
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createNodeStore,
  createNoteStore,
  createOutcomeStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  migrate,
  openSqliteDatabase,
  type DbHandle,
  type IdentityStore,
  type NodeStore
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'
import {
  SWARM_OUTCOME_SCHEMA_VERSION,
  SWARM_OUTCOME_EVENT_TYPES,
  type NodeEnvelope,
  type ScopePacket
} from '@opendkg/shared'
import { createApiServer } from '../src/server.js'

const hash = (char: string) => `sha256:${char.repeat(64)}`
const HASH_A = hash('a')
const HASH_B = hash('b')
const HASH_C = hash('c')
const HASH_D = hash('d')
const HASH_E = hash('e')
const HASH_F = hash('f')

interface Ctx {
  base: string
  store: NodeStore
  identity: IdentityStore
  handle: DbHandle
  tokens: Record<'client' | 'worker' | 'reviewer' | 'stranger' | 'viewer', string>
  ids: {
    workspaceId: string
    projectId: string
    moduleId: string
    clientId: string
    workerId: string
    reviewerId: string
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startApi(): Promise<Ctx> {
  const handle: DbHandle = openSqliteDatabase(':memory:')
  await migrate(handle)
  const store = createNodeStore(handle)
  const identity = createIdentityStore(handle)
  const teams = createTeamStore(handle)
  const proposals = createProposalStore(handle)
  const tasks = createTaskStore(handle)
  const github = createGithubStore(handle)
  const ledger = createLedgerStore(handle)
  const outcomes = createOutcomeStore(handle)
  const notes = createNoteStore(handle)

  const workspace = await identity.createWorkspace({ slug: 'swarm', name: 'Swarm' })
  const project = await identity.createProject({ workspaceId: workspace.id, slug: 'core', name: 'Core' })
  const module = await identity.createModule({ projectId: project.id, slug: 'outcomes', name: 'Outcomes' })

  const client = await identity.createPrincipal({ kind: 'human', displayName: 'Client' })
  const worker = await identity.createPrincipal({ kind: 'human', displayName: 'Worker' })
  const reviewer = await identity.createPrincipal({ kind: 'human', displayName: 'Reviewer' })
  const viewer = await identity.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  const stranger = await identity.createPrincipal({ kind: 'human', displayName: 'Stranger' })

  await identity.createMembership({ workspaceId: workspace.id, principalId: client.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: worker.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: reviewer.id, role: 'member' })
  await identity.createMembership({ workspaceId: workspace.id, principalId: viewer.id, role: 'viewer' })

  const tokens = {} as Ctx['tokens']
  for (const [name, principal] of Object.entries({ client, worker, reviewer, stranger, viewer })) {
    const token = generateToken()
    await identity.createToken({ principalId: principal.id, tokenHash: hashToken(token), label: name })
    tokens[name as keyof Ctx['tokens']] = token
  }

  const server: Server = createApiServer({
    version: '0.0.0',
    store,
    identity,
    teams,
    proposals,
    tasks,
    github,
    ledger,
    outcomes,
    notes
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await store.close()
  })

  return {
    base: `http://127.0.0.1:${port}`,
    store,
    identity,
    handle,
    tokens,
    ids: {
      workspaceId: workspace.id,
      projectId: project.id,
      moduleId: module.id,
      clientId: client.id,
      workerId: worker.id,
      reviewerId: reviewer.id
    }
  }
}

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

const VALID_SUBMIT = {
  deliverableHash: HASH_A,
  artifactManifest: [{ sha256: HASH_A, name: 'work.txt', mimeType: 'text/plain' }]
}

type TestRole = 'viewer' | 'member' | 'maintainer' | 'admin'

async function issueToken(
  ctx: Ctx,
  input: {
    kind: 'human' | 'agent'
    displayName: string
    workspaceId?: string
    role?: TestRole
    ownerPrincipalId?: string
  }
): Promise<{ principalId: string; token: string }> {
  const principal = await ctx.identity.createPrincipal({
    kind: input.kind,
    displayName: input.displayName,
    ...(input.ownerPrincipalId !== undefined
      ? { ownerPrincipalId: input.ownerPrincipalId }
      : {})
  })
  if (input.workspaceId !== undefined) {
    await ctx.identity.createMembership({
      workspaceId: input.workspaceId,
      principalId: principal.id,
      role: input.role ?? 'member'
    })
  }
  const token = generateToken()
  await ctx.identity.createToken({
    principalId: principal.id,
    tokenHash: hashToken(token),
    label: input.displayName
  })
  return { principalId: principal.id, token }
}

async function createTaskRaw(
  ctx: Ctx,
  body: Record<string, unknown>,
  token = ctx.tokens.client
) {
  return fetch(`${ctx.base}/api/v1/tasks`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify({
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      title: 'Scoped task',
      scopePacket: scopeInput(),
      ...body
    })
  })
}

async function verifyLedger(ctx: Ctx, workspaceId = ctx.ids.workspaceId, token = ctx.tokens.client) {
  const response = await fetch(
    `${ctx.base}/api/v1/ledger/verify?workspaceId=${workspaceId}`,
    { headers: auth(token) }
  )
  expect(response.status).toBe(200)
  return (await response.json()) as {
    workspaceId: string
    valid: boolean
    checkedCount: number
    brokenAtSeq: number | null
    reason: string | null
  }
}

function scopeInput(overrides: Record<string, unknown> = {}) {
  return {
    goal: 'Ship the swarm outcome API',
    deliverableFormat: 'markdown report',
    checks: [
      {
        id: 'check-1',
        statement: 'Endpoints respond',
        howToVerify: 'run curl',
        mandatory: true
      },
      {
        id: 'check-2',
        statement: 'Tests pass',
        howToVerify: 'run vitest',
        mandatory: false
      },
      {
        id: 'check-3',
        statement: 'No secrets leaked',
        howToVerify: 'inspect payloads',
        mandatory: false
      }
    ],
    outOfScope: ['wallets', 'smart contracts'],
    evidenceRequired: ['test log'],
    scopeVersion: 1,
    complexityBand: 'm',
    deadline: '2030-01-01T00:00:00.000Z',
    reworkAllowance: 1,
    feeRegime: 'swarm_v3',
    ...overrides
  }
}

async function createScopedTask(
  ctx: Ctx,
  options: { scope?: Record<string, unknown>; eventId?: string; title?: string } = {}
): Promise<NodeEnvelope> {
  const response = await fetch(`${ctx.base}/api/v1/tasks`, {
    method: 'POST',
    headers: auth(ctx.tokens.client),
    body: JSON.stringify({
      workspaceId: ctx.ids.workspaceId,
      projectId: ctx.ids.projectId,
      moduleId: ctx.ids.moduleId,
      title: options.title ?? 'Scoped swarm task',
      scopePacket: scopeInput(options.scope),
      ...(options.eventId !== undefined ? { eventId: options.eventId } : {})
    })
  })
  expect(response.status).toBe(201)
  return (await response.json()) as NodeEnvelope
}

function scopeOf(task: NodeEnvelope): ScopePacket {
  return task.meta.scopePacket as unknown as ScopePacket
}

function reviewChecks(scopePacket: ScopePacket) {
  return scopePacket.checks.map((check) => ({
    id: check.id,
    status: 'pass' as const,
    reasonCode: 'ok'
  }))
}

function reviewBody(scopePacket: ScopePacket, overrides: Record<string, unknown> = {}) {
  return {
    reviewerKind: 'human',
    scopeGate: 'pass',
    checks: reviewChecks(scopePacket),
    qualityGrade: 4,
    verdict: 'pass',
    confidence: 0.92,
    reportHash: HASH_E,
    ...overrides
  }
}

async function claimTask(ctx: Ctx, taskId: string, token = ctx.tokens.worker) {
  return fetch(`${ctx.base}/api/v1/tasks/${taskId}/claim`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify({ leaseMs: 60_000 })
  })
}

async function submitWork(
  ctx: Ctx,
  taskId: string,
  body: Record<string, unknown>,
  token = ctx.tokens.worker
) {
  return fetch(`${ctx.base}/api/v1/tasks/${taskId}/submit`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify(body)
  })
}

async function reviewTask(
  ctx: Ctx,
  taskId: string,
  body: Record<string, unknown>,
  token = ctx.tokens.reviewer
) {
  return fetch(`${ctx.base}/api/v1/tasks/${taskId}/review`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify(body)
  })
}

async function closeTask(
  ctx: Ctx,
  taskId: string,
  body: Record<string, unknown>,
  token = ctx.tokens.client
) {
  return fetch(`${ctx.base}/api/v1/tasks/${taskId}/close`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify(body)
  })
}

async function performFullLifecycle(ctx: Ctx) {
  const task = await createScopedTask(ctx)
  const claimRes = await claimTask(ctx, task.id)
  const claimed = (await claimRes.json()) as NodeEnvelope
  const submit1Res = await submitWork(ctx, task.id, {
    deliverableHash: HASH_B,
    artifactManifest: [
      { sha256: HASH_B, name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 1234 }
    ],
    evidenceRefs: ['evid_run-1'],
    locktierReceiptRoot: HASH_C
  })
  const submit1 = (await submit1Res.json()) as Record<string, any>
  const review1Res = await reviewTask(
    ctx,
    task.id,
    reviewBody(scopeOf(task), {
      qualityGrade: 3,
      verdict: 'rework',
      confidence: 0.9,
      reportHash: HASH_C
    })
  )
  const review1 = (await review1Res.json()) as Record<string, any>
  const submit2Res = await submitWork(ctx, task.id, {
    deliverableHash: HASH_D,
    artifactManifest: [
      { sha256: HASH_D, name: 'report-v2.pdf', mimeType: 'application/pdf', sizeBytes: 2048 }
    ],
    evidenceRefs: ['evid_run-2']
  })
  const submit2 = (await submit2Res.json()) as Record<string, any>
  const review2Res = await reviewTask(
    ctx,
    task.id,
    reviewBody(scopeOf(task), {
      qualityGrade: 4,
      verdict: 'pass',
      confidence: 0.95,
      reportHash: HASH_E,
      clientFeedbackHash: HASH_F
    })
  )
  const review2 = (await review2Res.json()) as Record<string, any>
  return {
    task,
    claimRes,
    claimed,
    submit1Res,
    submit1,
    review1Res,
    review1,
    submit2Res,
    submit2,
    review2Res,
    review2
  }
}

async function listOutcomes(ctx: Ctx, query: string, token = ctx.tokens.client) {
  return fetch(`${ctx.base}/api/v1/outcomes${query}`, { headers: auth(token) })
}

interface OutcomeRecord {
  id: string
  seq: number
  workspaceId: string
  taskId: string
  eventType: string
  payloadHash: string
  keyId: string
  event: Record<string, any>
}

async function fetchOutcomeItems(ctx: Ctx, query: string): Promise<OutcomeRecord[]> {
  const response = await listOutcomes(ctx, query)
  expect(response.status).toBe(200)
  const body = (await response.json()) as { items: OutcomeRecord[] }
  return body.items
}

describe('swarm outcome v1 HTTP API', () => {
  it('runs the full dry-run lifecycle from task.created to task.closed', async () => {
    const ctx = await startApi()
    const lifecycle = await performFullLifecycle(ctx)
    const {
      task,
      claimRes,
      claimed,
      submit1Res,
      submit1,
      review1Res,
      review1,
      submit2Res,
      submit2,
      review2Res,
      review2
    } = lifecycle

    const scopePacket = scopeOf(task)
    expect(task.status).toBe('backlog')
    expect(task.meta.clientId).toBe(ctx.ids.clientId)
    expect(scopePacket.scopeHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(scopePacket.checks).toHaveLength(3)

    expect(claimRes.status).toBe(200)
    expect(claimed.status).toBe('in_progress')
    expect(claimed.leaseOwner).toBe(ctx.ids.workerId)

    expect(submit1Res.status).toBe(201)
    expect(submit1.task.status).toBe('awaiting_review')
    expect(submit1.task.leaseOwner).toBe(ctx.ids.workerId)
    expect(submit1.submission.attemptNumber).toBe(1)
    expect(submit1.submission.isFreeRework).toBe(false)
    expect(submit1.extraAttemptFlagged).toBe(false)
    expect(submit1.freeReworkUsed).toBe(0)
    expect(submit1.freeReworkRemaining).toBe(1)
    expect(submit1.task.meta.artifacts).toContain(HASH_B)
    expect(submit1.task.meta.submissions).toHaveLength(1)
    expect(submit1.outcomeEvent.event.event).toBe('work.submitted')
    expect(submit1.outcomeEvent.event.attemptNumber).toBe(1)
    expect(submit1.outcomeEvent.event.extraAttemptFlagged).toBe(false)

    expect(review1Res.status).toBe(201)
    expect(review1.task.status).toBe('in_progress')
    expect(review1.task.leaseOwner).toBe(ctx.ids.workerId)
    expect(review1.task.meta.reworkCount).toBe(1)
    expect(review1.review.verdict).toBe('rework')
    expect(review1.outcomeEvent.event.event).toBe('review.recorded')
    expect(review1.outcomeEvent.event.verdict).toBe('rework')
    expect(review1.outcomeEvent.event.qualityGrade).toBe(3)
    expect(review1.outcomeEvent.event).not.toHaveProperty('payoutPct')
    expect(review1.closedOutcomeEvent).toBeNull()
    expect(review1.nextAttemptWillBeFlagged).toBe(false)

    expect(submit2Res.status).toBe(201)
    expect(submit2.submission.attemptNumber).toBe(2)
    expect(submit2.submission.isFreeRework).toBe(true)
    expect(submit2.extraAttemptFlagged).toBe(false)
    expect(submit2.freeReworkUsed).toBe(1)
    expect(submit2.freeReworkRemaining).toBe(0)
    expect(submit2.task.meta.artifacts).toEqual([HASH_B, HASH_D])
    expect(submit2.task.meta.submissions).toHaveLength(2)
    expect(submit2.outcomeEvent.event.event).toBe('work.submitted')
    expect(submit2.outcomeEvent.event.attemptNumber).toBe(2)

    expect(review2Res.status).toBe(201)
    expect(review2.task.status).toBe('done')
    expect(review2.task.leaseOwner).toBeNull()
    expect(review2.review.verdict).toBe('pass')
    expect(review2.outcomeEvent.event.event).toBe('review.recorded')
    expect(review2.outcomeEvent.event.qualityGrade).toBe(4)
    expect(review2.outcomeEvent.event.payoutPct).toBe(100)
    expect(review2.closedOutcomeEvent.event.event).toBe('task.closed')
    expect(review2.closedOutcomeEvent.event.finalState).toBe('passed_after_rework')
    expect(review2.closedOutcomeEvent.event.revisionCount).toBe(1)
    expect(review2.closedOutcomeEvent.event.payoutPct).toBe(100)
    expect(review2.closedOutcomeEvent.event.onTime).toBe(true)
    expect(review2.nextAttemptWillBeFlagged).toBe(false)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items.map((item) => item.eventType)).toEqual([
      'task.created',
      'work.submitted',
      'review.recorded',
      'work.submitted',
      'review.recorded',
      'task.closed'
    ])
    expect(items.every((item) => item.workspaceId === ctx.ids.workspaceId)).toBe(true)
    expect(items.every((item) => item.taskId === task.id)).toBe(true)
    expect(items.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6])

    const createdEvent = items[0]!.event
    expect(createdEvent.schema).toBe(SWARM_OUTCOME_SCHEMA_VERSION)
    expect(createdEvent.event).toBe('task.created')
    expect(createdEvent.clientId).toBe(ctx.ids.clientId)
    expect(createdEvent.checkCount).toBe(3)
    expect(createdEvent.reworkAllowance).toBe(1)
    expect(createdEvent.complexityBand).toBe('m')
    expect(createdEvent.deadline).toBe('2030-01-01T00:00:00.000Z')
    expect(createdEvent.feeRegime).toBe('swarm_v3')
    expect(createdEvent.scopeHash).toBe(scopePacket.scopeHash)

    const submittedEvent = items[1]!.event
    expect(submittedEvent.event).toBe('work.submitted')
    expect(submittedEvent.humanOwnerId).toBe(ctx.ids.workerId)
    expect(submittedEvent.agentId).toBeNull()
    expect(submittedEvent.evidenceRefs).toEqual(['evid_run-1'])
    expect(submittedEvent.locktierReceiptRoot).toBe(HASH_C)
    expect(submittedEvent.artifactManifest).toEqual([
      { sha256: HASH_B, name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 1234 }
    ])

    const closedEvent = items[5]!.event
    expect(closedEvent.event).toBe('task.closed')
    expect(closedEvent.finalState).toBe('passed_after_rework')
    expect(closedEvent.revisionCount).toBe(1)
    expect(closedEvent.workerPrincipalId).toBe(ctx.ids.workerId)
    expect(closedEvent.clientFeedbackHash).toBe(HASH_F)
    expect(closedEvent.cycleHours).toBeGreaterThanOrEqual(0)

    const verifyRes = await fetch(
      `${ctx.base}/api/v1/ledger/verify?workspaceId=${ctx.ids.workspaceId}`,
      { headers: auth(ctx.tokens.client) }
    )
    expect(verifyRes.status).toBe(200)
    const verifyBody = (await verifyRes.json()) as {
      workspaceId: string
      valid: boolean
      checkedCount: number
      brokenAtSeq: number | null
      reason: string | null
    }
    expect(verifyBody.workspaceId).toBe(ctx.ids.workspaceId)
    expect(verifyBody.valid).toBe(true)
    expect(verifyBody.brokenAtSeq).toBeNull()
    expect(verifyBody.checkedCount).toBeGreaterThanOrEqual(6)
  })

  it('verifies every emitted event with the public key and rejects tampering', async () => {
    const ctx = await startApi()
    await performFullLifecycle(ctx)

    const keyRes = await fetch(`${ctx.base}/api/v1/outcomes/public-key`)
    expect(keyRes.status).toBe(200)
    const rawKeyText = await keyRes.text()
    expect(rawKeyText).not.toContain('PRIVATE KEY')
    expect(rawKeyText).not.toContain('privateKeyPem')
    const keyBody = JSON.parse(rawKeyText) as {
      schema: string
      keyId: string
      algorithm: 'Ed25519'
      publicKeyPem: string
      publicKeyBase64: string
      createdAt: string
      active: { keyId: string; algorithm: 'Ed25519'; publicKeyPem: string; publicKeyBase64: string; createdAt: string }
      keys: Array<{ keyId: string; algorithm: 'Ed25519'; publicKeyPem: string; publicKeyBase64: string; createdAt: string }>
    }
    expect(keyBody.schema).toBe(SWARM_OUTCOME_SCHEMA_VERSION)
    expect(keyBody.algorithm).toBe('Ed25519')
    expect(keyBody.publicKeyPem).toContain('BEGIN PUBLIC KEY')
    expect(keyBody.publicKeyBase64.length).toBeGreaterThan(0)
    expect(keyBody.active.keyId).toBe(keyBody.keyId)
    expect(keyBody.keys.some((key) => key.keyId === keyBody.keyId)).toBe(true)
    expect(keyBody).not.toHaveProperty('privateKeyPem')
    expect(keyBody.active).not.toHaveProperty('privateKeyPem')
    expect(keyBody.keys.every((key) => !('privateKeyPem' in key))).toBe(true)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items.length).toBe(6)
    for (const item of items) {
      const result = verifyOutcomePayload(item.event, keyBody.active)
      expect(result).toEqual({
        valid: true,
        keyId: keyBody.keyId,
        payloadHash: item.payloadHash
      })
      expect(item.keyId).toBe(keyBody.keyId)
      expect(item.event.signature.payloadHash).toBe(item.payloadHash)
    }

    // Tampering any field in a signed event must fail verification.
    const firstEvent = items[0]!.event
    for (const field of Object.keys(firstEvent)) {
      if (field === 'signature') continue
      const tampered = JSON.parse(JSON.stringify(firstEvent)) as Record<string, unknown>
      const originalValue = tampered[field]
      tampered[field] =
        typeof originalValue === 'string'
          ? `${originalValue}-tampered`
          : originalValue === null
            ? 'tampered'
            : '__tampered__'
      const result = verifyOutcomePayload(tampered, keyBody.active)
      expect(result.valid).toBe(false)
      if (!result.valid) expect(result.reason).toBe('payload_hash_mismatch')
    }

    const tamperedSignature = JSON.parse(JSON.stringify(items[0]!.event)) as Record<string, any>
    const sig = tamperedSignature.signature.signature as string
    tamperedSignature.signature.signature =
      sig.slice(0, -4) + (sig.endsWith('AAAA') ? 'BBBB' : 'AAAA')
    const sigResult = verifyOutcomePayload(tamperedSignature, keyBody.active)
    expect(sigResult.valid).toBe(false)

    const tamperedKeyId = JSON.parse(JSON.stringify(items[0]!.event)) as Record<string, any>
    tamperedKeyId.signature.keyId = 'kid_unknown'
    const keyIdResult = verifyOutcomePayload(tamperedKeyId, keyBody.active)
    expect(keyIdResult).toEqual({ valid: false, reason: 'key_id_mismatch' })
  })

  it('flags extra attempts beyond one free rework without touching money or wallets', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)

    expect((await claimTask(ctx, task.id)).status).toBe(200)

    const submit1Res = await submitWork(ctx, task.id, {
      deliverableHash: HASH_A,
      artifactManifest: [{ sha256: HASH_A, name: 'attempt-1.txt', mimeType: 'text/plain' }]
    })
    expect(submit1Res.status).toBe(201)
    const submit1 = (await submit1Res.json()) as Record<string, any>
    expect(submit1.submission.attemptNumber).toBe(1)
    expect(submit1.extraAttemptFlagged).toBe(false)

    const review1Res = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { qualityGrade: 3, verdict: 'rework', reportHash: HASH_C })
    )
    expect(review1Res.status).toBe(201)
    const review1 = (await review1Res.json()) as Record<string, any>
    expect(review1.nextAttemptWillBeFlagged).toBe(false)

    const submit2Res = await submitWork(ctx, task.id, {
      deliverableHash: HASH_B,
      artifactManifest: [{ sha256: HASH_B, name: 'attempt-2.txt', mimeType: 'text/plain' }]
    })
    expect(submit2Res.status).toBe(201)
    const submit2 = (await submit2Res.json()) as Record<string, any>
    expect(submit2.submission.attemptNumber).toBe(2)
    expect(submit2.submission.isFreeRework).toBe(true)
    expect(submit2.extraAttemptFlagged).toBe(false)
    expect(submit2.freeReworkRemaining).toBe(0)

    const review2Res = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { qualityGrade: 3, verdict: 'rework', reportHash: HASH_D })
    )
    expect(review2Res.status).toBe(201)
    const review2 = (await review2Res.json()) as Record<string, any>
    expect(review2.nextAttemptWillBeFlagged).toBe(true)

    const submit3Res = await submitWork(ctx, task.id, {
      deliverableHash: HASH_C,
      artifactManifest: [{ sha256: HASH_C, name: 'attempt-3.txt', mimeType: 'text/plain' }]
    })
    expect(submit3Res.status).toBe(201)
    const submit3 = (await submit3Res.json()) as Record<string, any>
    expect(submit3.submission.attemptNumber).toBe(3)
    expect(submit3.submission.isFreeRework).toBe(false)
    expect(submit3.extraAttemptFlagged).toBe(true)
    expect(submit3.freeReworkUsed).toBe(1)
    expect(submit3.freeReworkRemaining).toBe(0)
    expect(submit3.outcomeEvent.event.event).toBe('work.submitted')
    expect(submit3.outcomeEvent.event.extraAttemptFlagged).toBe(true)
    expect(submit3.task.meta.submissions).toHaveLength(3)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items.map((item) => item.eventType)).toEqual([
      'task.created',
      'work.submitted',
      'review.recorded',
      'work.submitted',
      'review.recorded',
      'work.submitted'
    ])
    expect(
      items.every((item) =>
        (SWARM_OUTCOME_EVENT_TYPES as readonly string[]).includes(item.eventType)
      )
    ).toBe(true)
    expect(items.every((item) => item.event.event !== 'payout.settled')).toBe(true)
    const serialized = JSON.stringify(items)
    expect(serialized).not.toContain('wallet')
    expect(serialized).not.toContain('payout.settled')
  })

  it('enforces separation of duties between worker, client, and reviewer', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)
    expect((await claimTask(ctx, task.id)).status).toBe(200)
    expect(
      (
        await submitWork(ctx, task.id, {
          deliverableHash: HASH_A,
          artifactManifest: [{ sha256: HASH_A, name: 'work.txt', mimeType: 'text/plain' }]
        })
      ).status
    ).toBe(201)

    const workerReview = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket),
      ctx.tokens.worker
    )
    expect(workerReview.status).toBe(403)
    expect(((await workerReview.json()) as { code: string }).code).toBe('reviewer_is_worker')

    const clientReview = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket),
      ctx.tokens.client
    )
    expect(clientReview.status).toBe(403)
    expect(((await clientReview.json()) as { code: string }).code).toBe('reviewer_is_client')

    const unchanged = await ctx.store.get(task.id)
    expect(unchanged?.status).toBe('awaiting_review')
    expect(Array.isArray(unchanged?.meta.reviews)).toBe(true)
    expect((unchanged?.meta.reviews as unknown[]).length).toBe(0)

    const reviewerReview = await reviewTask(ctx, task.id, reviewBody(scopePacket))
    expect(reviewerReview.status).toBe(201)
    expect(((await reviewerReview.json()) as Record<string, any>).task.status).toBe('done')
  })

  it('enforces scope gate separation from quality grade and pass verdicts', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)
    expect((await claimTask(ctx, task.id)).status).toBe(200)
    expect(
      (
        await submitWork(ctx, task.id, {
          deliverableHash: HASH_A,
          artifactManifest: [{ sha256: HASH_A, name: 'work.txt', mimeType: 'text/plain' }]
        })
      ).status
    ).toBe(201)

    const gradeOnFail = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { scopeGate: 'fail', qualityGrade: 3, verdict: 'reject' })
    )
    expect(gradeOnFail.status).toBe(400)
    expect(((await gradeOnFail.json()) as { code: string }).code).toBe(
      'quality_grade_forbidden_on_scope_fail'
    )

    const passOnFail = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, {
        scopeGate: 'fail',
        qualityGrade: undefined,
        verdict: 'pass'
      })
    )
    expect(passOnFail.status).toBe(400)
    expect(((await passOnFail.json()) as { code: string }).code).toBe(
      'pass_forbidden_on_scope_fail'
    )

    const stillAwaiting = await ctx.store.get(task.id)
    expect(stillAwaiting?.status).toBe('awaiting_review')

    const rejected = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, {
        scopeGate: 'fail',
        qualityGrade: undefined,
        verdict: 'reject',
        confidence: 0.8,
        reportHash: HASH_D
      })
    )
    expect(rejected.status).toBe(201)
    const body = (await rejected.json()) as Record<string, any>
    expect(body.task.status).toBe('blocked')
    expect(body.task.meta.blockedReason).toBe('review_rejected')
    expect(body.task.leaseOwner).toBeNull()
    expect(body.review.verdict).toBe('reject')
    expect(body.review.scopeGate).toBe('fail')
    expect(body.review.qualityGrade).toBeNull()
    expect(body.outcomeEvent.event.event).toBe('review.recorded')
    expect(body.outcomeEvent.event.scopeGate).toBe('fail')
    expect(body.outcomeEvent.event.verdict).toBe('reject')
    expect(body.outcomeEvent.event).not.toHaveProperty('qualityGrade')
    expect(body.outcomeEvent.event.payoutPct).toBe(0)
    expect(body.closedOutcomeEvent.event.event).toBe('task.closed')
    expect(body.closedOutcomeEvent.event.finalState).toBe('rejected')
    expect(body.closedOutcomeEvent.event.payoutPct).toBe(0)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    const reviewEvent = items.find((item) => item.eventType === 'review.recorded')!
    expect(reviewEvent.event).not.toHaveProperty('qualityGrade')
    expect(items.find((item) => item.eventType === 'task.closed')!.event.finalState).toBe(
      'rejected'
    )
  })

  it('supports closing a scoped task as abandoned or expired', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    expect((await claimTask(ctx, task.id)).status).toBe(200)

    const invalid = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/close`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({ finalState: 'passed_first' })
    })
    expect(invalid.status).toBe(400)
    expect(((await invalid.json()) as { code: string }).code).toBe('invalid_final_state')

    const closed = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/close`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({ finalState: 'abandoned' })
    })
    expect(closed.status).toBe(200)
    const body = (await closed.json()) as Record<string, any>
    expect(body.task.status).toBe('blocked')
    expect(body.task.meta.blockedReason).toBe('abandoned')
    expect(body.task.leaseOwner).toBeNull()
    expect(body.closedOutcomeEvent.event.event).toBe('task.closed')
    expect(body.closedOutcomeEvent.event.finalState).toBe('abandoned')
    expect(body.closedOutcomeEvent.event.payoutPct).toBe(0)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items.map((item) => item.eventType)).toEqual(['task.created', 'task.closed'])
    expect(items[1]!.event.finalState).toBe('abandoned')
    expect(items[1]!.event.payoutPct).toBe(0)
  })

  it('filters, paginates, and authorizes the outcome feed', async () => {
    const ctx = await startApi()
    const task1 = await createScopedTask(ctx, { title: 'Task 1' })
    const task2 = await createScopedTask(ctx, { title: 'Task 2' })

    expect((await claimTask(ctx, task1.id)).status).toBe(200)
    expect(
      (
        await submitWork(ctx, task1.id, {
          deliverableHash: HASH_A,
          artifactManifest: [{ sha256: HASH_A, name: 'work.txt', mimeType: 'text/plain' }]
        })
      ).status
    ).toBe(201)
    expect(
      (
        await reviewTask(
          ctx,
          task1.id,
          reviewBody(scopeOf(task1), { qualityGrade: 4, verdict: 'pass', reportHash: HASH_E })
        )
      ).status
    ).toBe(201)

    const workspaceQuery = `?workspaceId=${ctx.ids.workspaceId}`
    const all = await fetchOutcomeItems(ctx, workspaceQuery)
    expect(all).toHaveLength(5)
    const [e1, e2, e3, e4, e5] = all
    expect(all.map((item) => item.eventType)).toEqual([
      'task.created',
      'task.created',
      'work.submitted',
      'review.recorded',
      'task.closed'
    ])

    const unauth = await fetch(`${ctx.base}/api/v1/outcomes${workspaceQuery}`)
    expect(unauth.status).toBe(401)
    const forbidden = await listOutcomes(ctx, workspaceQuery, ctx.tokens.stranger)
    expect(forbidden.status).toBe(403)

    const publicKey = await fetch(`${ctx.base}/api/v1/outcomes/public-key`)
    expect(publicKey.status).toBe(200)
    const publicKeyBody = (await publicKey.json()) as Record<string, unknown>
    expect(publicKeyBody).not.toHaveProperty('privateKeyPem')
    expect(JSON.stringify(publicKeyBody)).not.toContain('PRIVATE KEY')

    const byTaskIdOnly = await fetchOutcomeItems(ctx, `?taskId=${task1.id}`)
    expect(byTaskIdOnly).toHaveLength(4)
    expect(byTaskIdOnly.every((item) => item.taskId === task1.id)).toBe(true)
    expect(byTaskIdOnly.map((item) => item.eventType)).toEqual([
      'task.created',
      'work.submitted',
      'review.recorded',
      'task.closed'
    ])

    const task2Items = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&taskId=${task2.id}`
    )
    expect(task2Items).toHaveLength(1)
    expect(task2Items[0]!.eventType).toBe('task.created')

    const byEvent = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&event=work.submitted`
    )
    expect(byEvent.map((item) => item.id)).toEqual([e3!.id])
    const byEventCreated = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&event=task.created`
    )
    expect(byEventCreated.map((item) => item.id)).toEqual([e1!.id, e2!.id])

    const invalidEvent = await listOutcomes(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&event=bogus`
    )
    expect(invalidEvent.status).toBe(400)
    expect(((await invalidEvent.json()) as { code: string }).code).toBe('invalid_event_type')

    const missingWorkspace = await listOutcomes(ctx, '')
    expect(missingWorkspace.status).toBe(400)
    expect(((await missingWorkspace.json()) as { code: string }).code).toBe('missing_workspace')

    const missingTask = await listOutcomes(ctx, '?taskId=missing-task')
    expect(missingTask.status).toBe(404)
    expect(((await missingTask.json()) as { code: string }).code).toBe('not_found')

    const page1Res = await listOutcomes(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&limit=2`
    )
    expect(page1Res.status).toBe(200)
    const page1 = (await page1Res.json()) as {
      items: OutcomeRecord[]
      nextCursor: string | null
    }
    expect(page1.items.map((item) => item.id)).toEqual([e1!.id, e2!.id])
    expect(page1.nextCursor).toBe(e2!.id)

    const page2 = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&limit=2&cursor=${page1.nextCursor}`
    )
    expect(page2.map((item) => item.id)).toEqual([e3!.id, e4!.id])

    const page3Res = await listOutcomes(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&limit=2&cursor=${e4!.id}`
    )
    const page3 = (await page3Res.json()) as {
      items: OutcomeRecord[]
      nextCursor: string | null
    }
    expect(page3.items.map((item) => item.id)).toEqual([e5!.id])
    expect(page3.nextCursor).toBeNull()

    const afterEvent = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&limit=2&afterEventId=${e1!.id}`
    )
    expect(afterEvent.map((item) => item.id)).toEqual([e2!.id, e3!.id])
  })

  it('keeps non-marketplace tasks backward compatible without scopePacket', async () => {
    const ctx = await startApi()

    const createRes = await fetch(`${ctx.base}/api/v1/tasks`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        title: 'Regular task',
        acceptanceCriteria: ['tests pass']
      })
    })
    expect(createRes.status).toBe(201)
    const task = (await createRes.json()) as NodeEnvelope
    expect(task.meta.scopePacket).toBeUndefined()
    expect(task.meta.clientId).toBeUndefined()

    const outcomesEmpty = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(outcomesEmpty).toEqual([])

    const claimRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/claim`, {
      method: 'POST',
      headers: auth(ctx.tokens.worker),
      body: JSON.stringify({})
    })
    expect(claimRes.status).toBe(200)
    const claimed = (await claimRes.json()) as NodeEnvelope
    expect(claimed.status).toBe('in_progress')
    expect(claimed.leaseOwner).toBe(ctx.ids.workerId)

    const artifactRes = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({
        type: 'page',
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        key: 'artifact/regular-task',
        title: 'Artifact',
        status: 'draft'
      })
    })
    expect(artifactRes.status).toBe(201)
    const artifact = (await artifactRes.json()) as NodeEnvelope

    const linkRes = await fetch(`${ctx.base}/api/v1/nodes/${task.id}/links`, {
      method: 'POST',
      headers: auth(ctx.tokens.worker),
      body: JSON.stringify({ toNodeId: artifact.id, relation: 'produced' })
    })
    expect(linkRes.status).toBe(201)

    const reviewRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.worker),
      body: JSON.stringify({ to: 'awaiting_review' })
    })
    expect(reviewRes.status).toBe(200)
    expect(((await reviewRes.json()) as NodeEnvelope).status).toBe('awaiting_review')

    const doneRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({ to: 'done' })
    })
    expect(doneRes.status).toBe(200)
    expect(((await doneRes.json()) as NodeEnvelope).status).toBe('done')

    const stillEmpty = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(stillEmpty).toEqual([])

    // Scoped endpoints refuse non-scoped tasks without mutating them.
    const submit = await submitWork(ctx, task.id, { deliverableHash: HASH_A })
    expect(submit.status).toBe(400)
    expect(
      (
        await fetch(`${ctx.base}/api/v1/tasks/${task.id}/close`, {
          method: 'POST',
          headers: auth(ctx.tokens.client),
          body: JSON.stringify({ finalState: 'abandoned' })
        })
      ).status
    ).toBe(400)
  })

  it('blocks generic node PATCH from mutating protected task metadata or scoped status (finding #1)', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)
    const patchNode = (body: Record<string, unknown>) =>
      fetch(`${ctx.base}/api/v1/nodes/${task.id}`, {
        method: 'PATCH',
        headers: { ...auth(ctx.tokens.client), 'if-match': String(task.version) },
        body: JSON.stringify(body)
      })

    const protectedPatches = [
      { meta: { ...task.meta, scopePacket: { ...scopePacket, goal: 'tampered' } } },
      { meta: { ...task.meta, clientId: ctx.ids.workerId } },
      { meta: { ...task.meta, submissions: [{ submissionId: 'sub_forged' }] } }
    ]
    for (const body of protectedPatches) {
      const res = await patchNode(body)
      expect(res.status).toBe(403)
      expect(((await res.json()) as { code: string }).code).toBe('protected_task_meta')
    }

    const unchanged = await ctx.store.get(task.id)
    expect(unchanged?.version).toBe(task.version)
    expect(unchanged?.meta.clientId).toBe(ctx.ids.clientId)
    expect(unchanged?.meta.submissions).toEqual([])

    const statusPatch = await patchNode({ status: 'done' })
    expect(statusPatch.status).toBe(409)
    expect(((await statusPatch.json()) as { code: string }).code).toBe(
      'use_task_lifecycle_endpoints'
    )

    const transitionRes = await fetch(`${ctx.base}/api/v1/tasks/${task.id}/transition`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({ to: 'awaiting_review' })
    })
    expect(transitionRes.status).toBe(409)
    expect(((await transitionRes.json()) as { code: string }).code).toBe(
      'use_task_lifecycle_endpoints'
    )
  })

  it('prevents clientId spoofing at scoped task creation (finding #2)', async () => {
    const ctx = await startApi()

    const spoofReviewer = await createTaskRaw(
      ctx,
      { title: 'Spoofed reviewer client', clientId: ctx.ids.reviewerId },
      ctx.tokens.worker
    )
    expect(spoofReviewer.status).toBe(403)
    expect(((await spoofReviewer.json()) as { code: string }).code).toBe('forbidden')

    const spoofClient = await createTaskRaw(
      ctx,
      { title: 'Spoofed client', clientId: ctx.ids.clientId },
      ctx.tokens.worker
    )
    expect(spoofClient.status).toBe(403)
    expect(((await spoofClient.json()) as { code: string }).code).toBe('forbidden')

    const listRes = await fetch(`${ctx.base}/api/v1/tasks?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(ctx.tokens.client)
    })
    expect(((await listRes.json()) as { items: unknown[] }).items).toHaveLength(0)

    const admin = await issueToken(ctx, {
      kind: 'human',
      displayName: 'Task Admin',
      workspaceId: ctx.ids.workspaceId,
      role: 'admin'
    })
    const adminCreatedRes = await createTaskRaw(
      ctx,
      { title: 'Admin assigned', clientId: ctx.ids.workerId },
      admin.token
    )
    expect(adminCreatedRes.status).toBe(201)
    const adminTask = (await adminCreatedRes.json()) as NodeEnvelope
    expect(adminTask.meta.clientId).toBe(ctx.ids.workerId)

    const outsider = await issueToken(ctx, { kind: 'human', displayName: 'Outsider' })
    const outsiderRes = await createTaskRaw(
      ctx,
      { title: 'Outsider client', clientId: outsider.principalId },
      admin.token
    )
    expect(outsiderRes.status).toBe(403)
    expect(((await outsiderRes.json()) as { code: string }).code).toBe('invalid_client_id')

    const missingRes = await createTaskRaw(
      ctx,
      { title: 'Missing client', clientId: 'principal_missing' },
      admin.token
    )
    expect(missingRes.status).toBe(400)
    expect(((await missingRes.json()) as { code: string }).code).toBe('invalid_client_id')
  })

  it('reports eventId collisions as 409 event_id_conflict without leaks or silent drops (finding #3)', async () => {
    const ctx = await startApi()
    const eventId = 'evt_collision_regression'
    const first = await createScopedTask(ctx, { eventId, title: 'First' })

    const sameWsRes = await createTaskRaw(ctx, { title: 'Duplicate', eventId }, ctx.tokens.client)
    expect(sameWsRes.status).toBe(409)
    const sameWsBody = (await sameWsRes.json()) as { code: string; title?: string }
    expect(sameWsBody.code).toBe('event_id_conflict')
    expect(sameWsBody.title).toContain('different task')

    const list1Res = await fetch(`${ctx.base}/api/v1/tasks?workspaceId=${ctx.ids.workspaceId}`, {
      headers: auth(ctx.tokens.client)
    })
    const list1 = (await list1Res.json()) as { items: Array<{ id: string }> }
    expect(list1.items.map((item) => item.id)).toEqual([first.id])

    const workspace2 = await ctx.identity.createWorkspace({ slug: 'swarm-two', name: 'Swarm Two' })
    const project2 = await ctx.identity.createProject({
      workspaceId: workspace2.id,
      slug: 'core',
      name: 'Core'
    })
    const module2 = await ctx.identity.createModule({
      projectId: project2.id,
      slug: 'outcomes',
      name: 'Outcomes'
    })
    const member2 = await issueToken(ctx, {
      kind: 'human',
      displayName: 'Second Member',
      workspaceId: workspace2.id,
      role: 'member'
    })
    const crossRes = await createTaskRaw(
      ctx,
      {
        workspaceId: workspace2.id,
        projectId: project2.id,
        moduleId: module2.id,
        title: 'Cross workspace',
        eventId
      },
      member2.token
    )
    expect(crossRes.status).toBe(409)
    const crossBody = (await crossRes.json()) as { code: string; title?: string }
    expect(crossBody.code).toBe('event_id_conflict')
    expect(crossBody.title).toContain('another workspace')
    expect(JSON.stringify(crossBody)).not.toContain(ctx.ids.workspaceId)
    expect(JSON.stringify(crossBody)).not.toContain(first.id)

    const list2Res = await fetch(`${ctx.base}/api/v1/tasks?workspaceId=${workspace2.id}`, {
      headers: auth(member2.token)
    })
    expect(((await list2Res.json()) as { items: unknown[] }).items).toHaveLength(0)
  })

  it('derives submission and review principals and validates metadata (finding #4)', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)
    expect((await claimTask(ctx, task.id)).status).toBe(200)

    for (const badRef of [
      'alice@example.com',
      'https://example.com/evidence',
      'free text evidence'
    ]) {
      const res = await submitWork(ctx, task.id, { ...VALID_SUBMIT, evidenceRefs: [badRef] })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { code: string }).code).toBe('invalid_evidence_ref')
    }

    const badName = await submitWork(ctx, task.id, {
      ...VALID_SUBMIT,
      artifactManifest: [{ sha256: HASH_A, name: '../secret.txt', mimeType: 'text/plain' }]
    })
    expect(badName.status).toBe(400)
    expect(((await badName.json()) as { code: string }).code).toBe('invalid_artifact_manifest')

    const badMime = await submitWork(ctx, task.id, {
      ...VALID_SUBMIT,
      artifactManifest: [
        { sha256: HASH_A, name: 'work.txt', mimeType: 'Text/Plain; charset=utf-8' }
      ]
    })
    expect(badMime.status).toBe(400)
    expect(((await badMime.json()) as { code: string }).code).toBe('invalid_artifact_manifest')

    const badOwner = await submitWork(ctx, task.id, {
      ...VALID_SUBMIT,
      humanOwnerId: ctx.ids.clientId
    })
    expect(badOwner.status).toBe(403)
    expect(((await badOwner.json()) as { code: string }).code).toBe('principal_mismatch')

    const badAgent = await submitWork(ctx, task.id, {
      ...VALID_SUBMIT,
      agentId: ctx.ids.reviewerId
    })
    expect(badAgent.status).toBe(403)
    expect(((await badAgent.json()) as { code: string }).code).toBe('principal_mismatch')

    const unchanged = await ctx.store.get(task.id)
    expect(unchanged?.status).toBe('in_progress')
    expect(unchanged?.meta.submissions).toEqual([])

    expect((await submitWork(ctx, task.id, VALID_SUBMIT)).status).toBe(201)

    const badReasonRes = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, {
        checks: scopePacket.checks.map((check, index) => ({
          id: check.id,
          status: 'pass',
          reasonCode: index === 0 ? 'looks good to me' : 'ok'
        }))
      })
    )
    expect(badReasonRes.status).toBe(400)
    expect(((await badReasonRes.json()) as { code: string }).code).toBe('invalid_reason_code')

    const humanAi = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { reviewerKind: 'ai' })
    )
    expect(humanAi.status).toBe(403)
    expect(((await humanAi.json()) as { code: string }).code).toBe('reviewer_kind_mismatch')

    const agent = await issueToken(ctx, {
      kind: 'agent',
      displayName: 'Agent Reviewer',
      workspaceId: ctx.ids.workspaceId,
      role: 'member',
      ownerPrincipalId: ctx.ids.clientId
    })
    const agentHuman = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { reviewerKind: 'human' }),
      agent.token
    )
    expect(agentHuman.status).toBe(403)
    expect(((await agentHuman.json()) as { code: string }).code).toBe('reviewer_kind_mismatch')

    const agentReview = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { reviewerKind: undefined }),
      agent.token
    )
    expect(agentReview.status).toBe(201)
    const agentReviewBody = (await agentReview.json()) as Record<string, any>
    expect(agentReviewBody.review.reviewerKind).toBe('ai')
    expect(agentReviewBody.outcomeEvent.event.reviewerKind).toBe('ai')
  })

  it('serves the public key read-only with no private key persisted in SQLite (finding #5)', async () => {
    const ctx = await startApi()
    if (ctx.handle.dialect !== 'sqlite') throw new Error('expected sqlite handle')
    const raw = ctx.handle.raw
    const countSigningKeys = () =>
      Number(
        (
          raw.prepare('SELECT COUNT(*) AS count FROM outcome_signing_keys').get() as {
            count: number
          }
        ).count
      )
    expect(countSigningKeys()).toBe(0)

    for (let index = 0; index < 2; index += 1) {
      const res = await fetch(`${ctx.base}/api/v1/outcomes/public-key`)
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('BEGIN PUBLIC KEY')
      expect(text).not.toContain('PRIVATE KEY')
      expect(text).not.toContain('privateKeyPem')
    }
    expect(countSigningKeys()).toBe(0)

    const columns = raw.prepare('PRAGMA table_info(outcome_signing_keys)').all() as Array<{
      name: string
    }>
    expect(columns.map((column) => column.name)).not.toContain('private_key_pem')
    const schemaRows = raw
      .prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index')")
      .all() as Array<{ name: string; sql: string | null }>
    const schemaText = JSON.stringify(schemaRows).toLowerCase()
    expect(schemaText).not.toContain('private_key_pem')
    expect(JSON.stringify(schemaRows)).not.toContain('PRIVATE KEY')

    const task = await createScopedTask(ctx)
    expect(task.meta.scopePacket).toBeDefined()

    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    for (const { name } of tables) {
      const rows = raw.prepare(`SELECT * FROM "${name}"`).all()
      const serialized = JSON.stringify(rows)
      expect(serialized).not.toContain('PRIVATE KEY')
      expect(serialized).not.toContain('privateKeyPem')
      expect(serialized).not.toContain('private_key_pem')
    }
  })

  it('enforces payoutPct consistency with verdict and dispute resolution (finding #6)', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    const scopePacket = scopeOf(task)
    expect((await claimTask(ctx, task.id)).status).toBe(200)
    expect((await submitWork(ctx, task.id, VALID_SUBMIT)).status).toBe(201)

    const rejectPayout = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { verdict: 'reject', payoutPct: 100, reportHash: HASH_D })
    )
    expect(rejectPayout.status).toBe(400)
    expect(((await rejectPayout.json()) as { code: string }).code).toBe('invalid_payout_pct')

    const reworkPayout = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { verdict: 'rework', payoutPct: 100, reportHash: HASH_C })
    )
    expect(reworkPayout.status).toBe(400)
    expect(((await reworkPayout.json()) as { code: string }).code).toBe('invalid_payout_pct')

    const splitWithoutDispute = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, { verdict: 'pass', payoutPct: 50, reportHash: HASH_E })
    )
    expect(splitWithoutDispute.status).toBe(400)
    expect(((await splitWithoutDispute.json()) as { code: string }).code).toBe(
      'invalid_payout_pct'
    )

    const stillAwaiting = await ctx.store.get(task.id)
    expect(stillAwaiting?.status).toBe('awaiting_review')
    expect((stillAwaiting?.meta.reviews as unknown[]).length).toBe(0)

    const splitResolved = await reviewTask(
      ctx,
      task.id,
      reviewBody(scopePacket, {
        verdict: 'pass',
        payoutPct: 50,
        dispute: { status: 'resolved_split' },
        reportHash: HASH_F,
        clientFeedbackHash: HASH_C
      })
    )
    expect(splitResolved.status).toBe(201)
    const splitBody = (await splitResolved.json()) as Record<string, any>
    expect(splitBody.closedOutcomeEvent.event.payoutPct).toBe(50)
    expect(splitBody.closedOutcomeEvent.event.finalState).toBe('passed_first')
  })

  it('rejects tampering with signature.signedAt on fetched outcome events (finding #7)', async () => {
    const ctx = await startApi()
    await createScopedTask(ctx)
    const keyRes = await fetch(`${ctx.base}/api/v1/outcomes/public-key`)
    expect(keyRes.status).toBe(200)
    const keyBody = (await keyRes.json()) as {
      active: {
        keyId: string
        algorithm: 'Ed25519'
        publicKeyPem: string
        publicKeyBase64: string
        createdAt: string
      }
    }
    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items).toHaveLength(1)
    const original = items[0]!.event
    expect(verifyOutcomePayload(original, keyBody.active).valid).toBe(true)

    const tampered = JSON.parse(JSON.stringify(original)) as Record<string, any>
    tampered.signature.signedAt = new Date(
      Date.parse(tampered.signature.signedAt) + 1000
    ).toISOString()
    expect(verifyOutcomePayload(tampered, keyBody.active)).toEqual({
      valid: false,
      reason: 'invalid_signature'
    })
  })

  it('rolls back node mutations atomically when outcome eventId conflicts (finding #8)', async () => {
    const ctx = await startApi()
    const eventId = 'evt_atomic_conflict'
    const first = await createScopedTask(ctx, { eventId, title: 'First' })
    const ledgerBeforeCreate = await verifyLedger(ctx)

    const conflictCreate = await createTaskRaw(
      ctx,
      { title: 'Should roll back', eventId },
      ctx.tokens.client
    )
    expect(conflictCreate.status).toBe(409)
    expect(((await conflictCreate.json()) as { code: string }).code).toBe('event_id_conflict')

    const listAfterConflict = await fetch(
      `${ctx.base}/api/v1/tasks?workspaceId=${ctx.ids.workspaceId}`,
      { headers: auth(ctx.tokens.client) }
    )
    const listed = (await listAfterConflict.json()) as { items: Array<{ id: string }> }
    expect(listed.items.map((item) => item.id)).toEqual([first.id])
    const ledgerAfterConflict = await verifyLedger(ctx)
    expect(ledgerAfterConflict.valid).toBe(true)
    expect(ledgerAfterConflict.checkedCount).toBe(ledgerBeforeCreate.checkedCount)

    const task2 = await createScopedTask(ctx, { title: 'Atomic submit' })
    expect((await claimTask(ctx, task2.id)).status).toBe(200)
    const beforeRes = await fetch(`${ctx.base}/api/v1/nodes/${task2.id}`, {
      headers: auth(ctx.tokens.client)
    })
    expect(beforeRes.status).toBe(200)
    const before = (await beforeRes.json()) as NodeEnvelope
    expect(before.status).toBe('in_progress')
    const ledgerBeforeSubmit = await verifyLedger(ctx)

    const conflictSubmit = await submitWork(ctx, task2.id, { ...VALID_SUBMIT, eventId })
    expect(conflictSubmit.status).toBe(409)
    expect(((await conflictSubmit.json()) as { code: string }).code).toBe('event_id_conflict')

    const afterRes = await fetch(`${ctx.base}/api/v1/nodes/${task2.id}`, {
      headers: auth(ctx.tokens.client)
    })
    expect(afterRes.status).toBe(200)
    const after = (await afterRes.json()) as NodeEnvelope
    expect(after.status).toBe('in_progress')
    expect(after.version).toBe(before.version)
    expect(after.leaseOwner).toBe(ctx.ids.workerId)
    expect(after.meta.submissions).toEqual([])

    const ledgerAfterSubmit = await verifyLedger(ctx)
    expect(ledgerAfterSubmit.valid).toBe(true)
    expect(ledgerAfterSubmit.checkedCount).toBe(ledgerBeforeSubmit.checkedCount)

    const items = await fetchOutcomeItems(ctx, `?workspaceId=${ctx.ids.workspaceId}`)
    expect(items.map((item) => item.eventType)).toEqual(['task.created', 'task.created'])
  })

  it('prevents duplicate closes and restricts closing awaiting_review tasks (finding #9)', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    expect((await claimTask(ctx, task.id)).status).toBe(200)
    expect((await submitWork(ctx, task.id, VALID_SUBMIT)).status).toBe(201)

    const workerClose = await closeTask(
      ctx,
      task.id,
      { finalState: 'abandoned' },
      ctx.tokens.worker
    )
    expect(workerClose.status).toBe(403)
    expect(((await workerClose.json()) as { code: string }).code).toBe('forbidden')

    const stillOpen = await ctx.store.get(task.id)
    expect(stillOpen?.status).toBe('awaiting_review')
    expect(stillOpen?.meta.outcomeClosed).toBeUndefined()

    const clientClose = await closeTask(ctx, task.id, { finalState: 'abandoned' })
    expect(clientClose.status).toBe(200)
    const closedBody = (await clientClose.json()) as Record<string, any>
    expect(closedBody.task.status).toBe('blocked')
    expect(closedBody.task.meta.blockedReason).toBe('abandoned')
    expect(closedBody.task.meta.outcomeClosed).toBe(true)
    expect(closedBody.task.meta.closedFinalState).toBe('abandoned')
    expect(closedBody.task.leaseOwner).toBeNull()
    expect(closedBody.closedOutcomeEvent.event.finalState).toBe('abandoned')

    const secondClose = await closeTask(ctx, task.id, { finalState: 'abandoned' })
    expect(secondClose.status).toBe(409)
    expect(((await secondClose.json()) as { code: string }).code).toBe('task_already_closed')

    const taskItems = await fetchOutcomeItems(
      ctx,
      `?workspaceId=${ctx.ids.workspaceId}&taskId=${task.id}`
    )
    expect(taskItems.map((item) => item.eventType)).toEqual([
      'task.created',
      'work.submitted',
      'task.closed'
    ])

    const task2 = await createScopedTask(ctx, { title: 'Admin close' })
    expect((await claimTask(ctx, task2.id)).status).toBe(200)
    expect((await submitWork(ctx, task2.id, VALID_SUBMIT)).status).toBe(201)
    const admin = await issueToken(ctx, {
      kind: 'human',
      displayName: 'Close Admin',
      workspaceId: ctx.ids.workspaceId,
      role: 'admin'
    })
    const adminClose = await closeTask(
      ctx,
      task2.id,
      { finalState: 'expired' },
      admin.token
    )
    expect(adminClose.status).toBe(200)
    const adminCloseBody = (await adminClose.json()) as Record<string, any>
    expect(adminCloseBody.task.meta.closedFinalState).toBe('expired')
    expect(adminCloseBody.task.leaseOwner).toBeNull()

    const task3 = await createScopedTask(ctx, { title: 'Rejected close' })
    expect((await claimTask(ctx, task3.id)).status).toBe(200)
    expect((await submitWork(ctx, task3.id, VALID_SUBMIT)).status).toBe(201)
    expect(
      (
        await reviewTask(
          ctx,
          task3.id,
          reviewBody(scopeOf(task3), {
            scopeGate: 'fail',
            qualityGrade: undefined,
            verdict: 'reject',
            reportHash: HASH_D
          })
        )
      ).status
    ).toBe(201)
    const closeRejected = await closeTask(ctx, task3.id, { finalState: 'abandoned' })
    expect(closeRejected.status).toBe(409)
    expect(((await closeRejected.json()) as { code: string }).code).toBe('task_already_closed')

    const task4 = await createScopedTask(ctx, { title: 'Done close' })
    expect((await claimTask(ctx, task4.id)).status).toBe(200)
    expect((await submitWork(ctx, task4.id, VALID_SUBMIT)).status).toBe(201)
    expect((await reviewTask(ctx, task4.id, reviewBody(scopeOf(task4)))).status).toBe(201)
    const closeDone = await closeTask(ctx, task4.id, { finalState: 'abandoned' })
    expect(closeDone.status).toBe(409)
    expect(((await closeDone.json()) as { code: string }).code).toBe('task_already_closed')
  })

  it('rejects task creation and dkg-mini upsert through generic node endpoint (B1)', async () => {
    const ctx = await startApi()

    const forged = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        type: 'task',
        key: 'task/forged-node',
        title: 'Forged task',
        status: 'backlog',
        meta: {
          scopePacket: scopeInput(),
          clientId: ctx.ids.workerId,
          submissions: [{ submissionId: 'sub_forged' }],
          reviews: [{ reviewId: 'rev_forged' }],
          blockedReason: 'forged'
        }
      })
    })
    expect(forged.status).toBe(409)
    expect(((await forged.json()) as { code: string }).code).toBe('use_task_lifecycle_endpoints')

    const listRes = await fetch(
      `${ctx.base}/api/v1/tasks?workspaceId=${ctx.ids.workspaceId}`,
      { headers: auth(ctx.tokens.client) }
    )
    expect(((await listRes.json()) as { items: unknown[] }).items).toHaveLength(0)

    const task = await createScopedTask(ctx)
    const before = await ctx.store.get(task.id)
    const miniUpsert = await fetch(`${ctx.base}/api/v1/nodes`, {
      method: 'POST',
      headers: auth(ctx.tokens.client),
      body: JSON.stringify({
        workspaceId: ctx.ids.workspaceId,
        projectId: ctx.ids.projectId,
        moduleId: ctx.ids.moduleId,
        type: 'task',
        key: task.key,
        title: 'Overwritten by dkg-mini',
        status: 'done',
        meta: {
          sourceType: 'dkg-mini',
          clientId: ctx.ids.workerId,
          blockedReason: 'forged'
        }
      })
    })
    expect(miniUpsert.status).toBe(409)
    expect(((await miniUpsert.json()) as { code: string }).code).toBe(
      'use_task_lifecycle_endpoints'
    )

    const after = await ctx.store.get(task.id)
    expect(after?.version).toBe(before?.version)
    expect(after?.status).toBe('backlog')
    expect(after?.meta.clientId).toBe(ctx.ids.clientId)
    expect(after?.meta.blockedReason).toBeUndefined()
  })

  it('blocks generic task transitions from escaping or entering scoped lifecycle states (B2)', async () => {
    const ctx = await startApi()
    const task = await createScopedTask(ctx)
    expect((await claimTask(ctx, task.id)).status).toBe(200)

    const inProgressToBlocked = await fetch(
      `${ctx.base}/api/v1/tasks/${task.id}/transition`,
      {
        method: 'POST',
        headers: auth(ctx.tokens.client),
        body: JSON.stringify({ to: 'blocked', reason: 'abandoned' })
      }
    )
    expect(inProgressToBlocked.status).toBe(409)
    expect(((await inProgressToBlocked.json()) as { code: string }).code).toBe(
      'use_task_lifecycle_endpoints'
    )

    const task2 = await createScopedTask(ctx, { title: 'Review bypass task' })
    expect((await claimTask(ctx, task2.id)).status).toBe(200)
    expect((await submitWork(ctx, task2.id, VALID_SUBMIT)).status).toBe(201)

    for (const body of [
      { to: 'in_progress' },
      { to: 'blocked', reason: 'abandoned' }
    ]) {
      const res = await fetch(`${ctx.base}/api/v1/tasks/${task2.id}/transition`, {
        method: 'POST',
        headers: auth(ctx.tokens.client),
        body: JSON.stringify(body)
      })
      expect(res.status).toBe(409)
      expect(((await res.json()) as { code: string }).code).toBe(
        'use_task_lifecycle_endpoints'
      )
    }

    const stillAwaiting = await ctx.store.get(task2.id)
    expect(stillAwaiting?.status).toBe('awaiting_review')

    const current = await ctx.store.get(task.id)
    const patchRes = await fetch(`${ctx.base}/api/v1/nodes/${task.id}`, {
      method: 'PATCH',
      headers: {
        ...auth(ctx.tokens.client),
        'if-match': String(current!.version)
      },
      body: JSON.stringify({
        meta: { ...current!.meta, blockedReason: 'forged' }
      })
    })
    expect(patchRes.status).toBe(403)
    expect(((await patchRes.json()) as { code: string }).code).toBe('protected_task_meta')

    const unchanged = await ctx.store.get(task.id)
    expect(unchanged?.meta.blockedReason).toBeUndefined()
  })
})
