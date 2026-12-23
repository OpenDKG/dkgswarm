// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  generateOutcomeSigningKeyPair,
  prefixedId,
  verifyOutcomePayload
} from '@opendkg/core'
import {
  SWARM_OUTCOME_SCHEMA_VERSION,
  type SwarmOutcomeEvent,
  type TaskCreatedOutcomeEvent
} from '@opendkg/shared'
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORT_TABLES,
  OutcomeEventIdConflictError,
  createLedgerStore,
  createOutcomeStore,
  createTaskStore,
  dumpDatabase,
  migrate,
  normalizeRowForDialect,
  openSqliteDatabase,
  restoreDatabase,
  type LedgerStore,
  type NodeStore,
  type OutcomeEventRecord,
  type OutcomeStore,
  type TaskStore
} from '../src/index.js'
import { sqliteFixture, type Fixture } from './fixtures.js'

const HASH_A = `sha256:${'a'.repeat(64)}`
const HASH_B = `sha256:${'b'.repeat(64)}`
const HASH_C = `sha256:${'c'.repeat(64)}`
const OCCURRED_AT = '2026-01-15T10:00:00.000Z'

function base(workspaceId: string, taskId: string, eventId: string) {
  return {
    schema: SWARM_OUTCOME_SCHEMA_VERSION,
    eventId,
    taskId,
    workspaceId,
    occurredAt: OCCURRED_AT,
    feeRegime: 'swarm_v3' as const,
    payoutPct: 100 as const
  }
}

function taskCreated(
  workspaceId: string,
  taskId = 'task_0001',
  eventId = prefixedId('evt_created')
): TaskCreatedOutcomeEvent {
  return {
    ...base(workspaceId, taskId, eventId),
    event: 'task.created',
    clientId: 'principal_client_0001',
    scopeVersion: 1,
    scopeHash: HASH_A,
    checkCount: 4,
    reworkAllowance: 1
  } as unknown as TaskCreatedOutcomeEvent
}

function workSubmitted(
  workspaceId: string,
  taskId = 'task_0001',
  eventId = prefixedId('evt_submitted')
): SwarmOutcomeEvent {
  return {
    ...base(workspaceId, taskId, eventId),
    event: 'work.submitted',
    submissionId: 'sub_0001',
    scopeVersion: 1,
    scopeHash: HASH_A,
    workerPrincipalId: 'principal_worker_0001',
    attemptNumber: 1,
    deliverableHash: HASH_B,
    artifactManifest: [
      {
        sha256: HASH_B,
        name: 'report.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1234
      }
    ]
  } as unknown as SwarmOutcomeEvent
}

function reviewRecorded(
  workspaceId: string,
  taskId = 'task_0001',
  eventId = prefixedId('evt_reviewed')
): SwarmOutcomeEvent {
  return {
    ...base(workspaceId, taskId, eventId),
    event: 'review.recorded',
    submissionId: 'sub_0001',
    scopeVersion: 1,
    scopeHash: HASH_A,
    deliverableHash: HASH_B,
    reviewerId: 'principal_reviewer_0001',
    reviewerKind: 'human',
    verdict: 'pass',
    scopeGate: 'pass',
    checks: [{ id: 'check_1', status: 'pass', reasonCode: 'ok' }],
    qualityGrade: 4.5,
    confidence: 0.92,
    reportHash: HASH_C
  } as unknown as SwarmOutcomeEvent
}

function taskClosed(
  workspaceId: string,
  taskId = 'task_0001',
  eventId = prefixedId('evt_closed')
): SwarmOutcomeEvent {
  return {
    ...base(workspaceId, taskId, eventId),
    event: 'task.closed',
    scopeVersion: 1,
    scopeHash: HASH_A,
    finalState: 'passed_first',
    revisionCount: 0,
    cycleHours: 2.5,
    onTime: true
  } as unknown as SwarmOutcomeEvent
}

function signedPayload(record: OutcomeEventRecord): Record<string, unknown> {
  return record.event as unknown as Record<string, unknown>
}

describe('transactional signed swarm.outcome.v1 store', () => {
  let fixture: Fixture
  let outcomes: OutcomeStore
  let ledger: LedgerStore
  let tasks: TaskStore
  let nodeStore: NodeStore

  beforeAll(async () => {
    fixture = await sqliteFixture()
    outcomes = createOutcomeStore(fixture.handle)
    ledger = createLedgerStore(fixture.handle)
    tasks = createTaskStore(fixture.handle)
    nodeStore = fixture.store
  })

  afterAll(async () => {
    await fixture.close()
  })

  beforeEach(async () => {
    await fixture.reset()
  })

  it('records all four events transactionally with the chained ledger and verifies signatures', async () => {
    const scope = fixture.scope()
    const events = [
      taskCreated(scope.workspaceId),
      workSubmitted(scope.workspaceId),
      reviewRecorded(scope.workspaceId),
      taskClosed(scope.workspaceId)
    ]

    const records: OutcomeEventRecord[] = []
    for (const event of events) {
      records.push(
        await outcomes.recordOutcomeEvent({
          workspaceId: scope.workspaceId,
          principalId: scope.principalId,
          event
        })
      )
    }

    expect(records.map((record) => record.seq)).toEqual([1, 2, 3, 4])
    expect(records.map((record) => record.eventType)).toEqual([
      'task.created',
      'work.submitted',
      'review.recorded',
      'task.closed'
    ])
    expect(records.map((record) => record.id)).toEqual(events.map((event) => event.eventId))
    expect(records.map((record) => record.schemaVersion)).toEqual([
      SWARM_OUTCOME_SCHEMA_VERSION,
      SWARM_OUTCOME_SCHEMA_VERSION,
      SWARM_OUTCOME_SCHEMA_VERSION,
      SWARM_OUTCOME_SCHEMA_VERSION
    ])

    const activeKey = await outcomes.getActivePublicKey()
    expect(activeKey).not.toHaveProperty('privateKeyPem')
    for (const record of records) {
      expect(record.keyId).toBe(activeKey.keyId)
      expect(verifyOutcomePayload(signedPayload(record), activeKey)).toEqual({
        valid: true,
        keyId: activeKey.keyId,
        payloadHash: record.payloadHash
      })
      expect(record.event.signature.payloadHash).toBe(record.payloadHash)
      expect(record.event.signature.signature).toBe(record.signature)
    }

    const chain = await ledger.verifyChain(scope.workspaceId)
    expect(chain).toEqual({
      valid: true,
      checkedCount: 4,
      brokenAtSeq: null,
      reason: null
    })

    const ledgerEvents = (
      await ledger.events({ workspaceId: scope.workspaceId, limit: 10 })
    ).reverse()
    expect(ledgerEvents.map((event) => event.id)).toEqual(
      records.map((record) => record.ledgerEventId)
    )
    expect(ledgerEvents.map((event) => event.hash)).toEqual(
      records.map((record) => record.ledgerEventHash)
    )
    expect(ledgerEvents.map((event) => event.type)).toEqual(
      records.map((record) => record.eventType)
    )
    for (const [index, ledgerEvent] of ledgerEvents.entries()) {
      const record = records[index]!
      expect(ledgerEvent.payload).toEqual({
        schema: SWARM_OUTCOME_SCHEMA_VERSION,
        eventId: record.id,
        taskId: record.taskId,
        payloadHash: record.payloadHash,
        keyId: record.keyId
      })
    }

    const outbox = await nodeStore.outbox(scope.workspaceId)
    expect(outbox).toHaveLength(4)
    expect(outbox.every((item) => item.consumer === 'ledger.rollup')).toBe(true)

    expect(await outcomes.getOutcome(events[0]!.eventId)).toEqual(records[0])
    expect(await outcomes.getOutcome('missing-event-id')).toBeNull()
  })

  it('is idempotent when the same eventId is recorded twice', async () => {
    const scope = fixture.scope()
    const event = taskCreated(scope.workspaceId)

    const first = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event
    })
    const second = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event
    })

    expect(second).toEqual(first)
    expect((await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).items).toHaveLength(1)
    expect(await ledger.events({ workspaceId: scope.workspaceId })).toHaveLength(1)
    expect(await nodeStore.outbox(scope.workspaceId)).toHaveLength(1)
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
  })

  it('rejects invalid, payout.settled, and workspace-mismatched events without writing', async () => {
    const scope = fixture.scope()

    const invalid = taskCreated(scope.workspaceId, 'task_invalid', prefixedId('evt_invalid'))
    ;(invalid as { scopeHash: string }).scopeHash = 'bad'
    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event: invalid
      })
    ).rejects.toThrow(/invalid swarm\.outcome\.v1 event/)

    const payout = {
      ...base(scope.workspaceId, 'task_payout', prefixedId('evt_payout')),
      event: 'payout.settled',
      settlementId: 'settlement_0001',
      workerPrincipalId: 'principal_worker_0001',
      amountBand: 'low',
      settledAt: OCCURRED_AT,
      holdDays: 2,
      refundFlag: false,
      disputeFlag: false
    } as unknown as SwarmOutcomeEvent
    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event: payout
      })
    ).rejects.toThrow(/payout\.settled/)

    const mismatched = taskCreated(prefixedId('ws_other'), 'task_other', prefixedId('evt_other'))
    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event: mismatched
      })
    ).rejects.toThrow(/does not match workspace/)

    expect((await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).items).toEqual([])
    expect(await ledger.events({ workspaceId: scope.workspaceId })).toEqual([])
  })

  it('filters by taskId and event and paginates with afterEventId and cursor', async () => {
    const scope = fixture.scope()
    const events: SwarmOutcomeEvent[] = [
      taskCreated(scope.workspaceId, 'task_filter_1', 'evt_f_1'),
      workSubmitted(scope.workspaceId, 'task_filter_1', 'evt_f_2'),
      taskCreated(scope.workspaceId, 'task_filter_2', 'evt_f_3'),
      reviewRecorded(scope.workspaceId, 'task_filter_1', 'evt_f_4'),
      taskClosed(scope.workspaceId, 'task_filter_1', 'evt_f_5')
    ]
    for (const event of events) {
      await outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event
      })
    }

    const byTask = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      taskId: 'task_filter_2'
    })
    expect(byTask.items.map((item) => item.id)).toEqual(['evt_f_3'])
    expect(byTask.nextCursor).toBeNull()

    const byEvent = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      event: 'review.recorded'
    })
    expect(byEvent.items.map((item) => item.id)).toEqual(['evt_f_4'])
    expect(byEvent.nextCursor).toBeNull()

    const afterId = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      afterEventId: 'evt_f_2'
    })
    expect(afterId.items.map((item) => item.id)).toEqual(['evt_f_3', 'evt_f_4', 'evt_f_5'])
    expect(afterId.nextCursor).toBeNull()

    const byCursor = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      cursor: 'evt_f_2'
    })
    expect(byCursor.items.map((item) => item.id)).toEqual(['evt_f_3', 'evt_f_4', 'evt_f_5'])

    const unknownCursor = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      cursor: 'unknown-event-id'
    })
    expect(unknownCursor).toEqual({ items: [], nextCursor: null })

    const page1 = await outcomes.listOutcomes({ workspaceId: scope.workspaceId, limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual(['evt_f_1', 'evt_f_2'])
    expect(page1.nextCursor).toBe('evt_f_2')

    const page2 = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      limit: 2,
      cursor: page1.nextCursor!
    })
    expect(page2.items.map((item) => item.id)).toEqual(['evt_f_3', 'evt_f_4'])
    expect(page2.nextCursor).toBe('evt_f_4')

    const page3 = await outcomes.listOutcomes({
      workspaceId: scope.workspaceId,
      limit: 2,
      afterEventId: page2.nextCursor!
    })
    expect(page3.items.map((item) => item.id)).toEqual(['evt_f_5'])
    expect(page3.nextCursor).toBeNull()

    const clamped = await outcomes.listOutcomes({ workspaceId: scope.workspaceId, limit: 0 })
    expect(clamped.items.map((item) => item.id)).toEqual(['evt_f_1'])
    expect(clamped.nextCursor).toBe('evt_f_1')
  })

  it('rotates signing keys while keeping old events verifiable', async () => {
    const scope = fixture.scope()
    const initialKey = await outcomes.getActivePublicKey()
    expect(initialKey).not.toHaveProperty('privateKeyPem')

    const oldRecord = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_rot_old', 'evt_rot_old')
    })
    expect(oldRecord.keyId).toBe(initialKey.keyId)

    const rotated = await outcomes.rotateSigningKey()
    expect(rotated.keyId).not.toBe(initialKey.keyId)
    expect(rotated).not.toHaveProperty('privateKeyPem')

    const active = await outcomes.getActivePublicKey()
    expect(active.keyId).toBe(rotated.keyId)

    const newRecord = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_rot_new', 'evt_rot_new')
    })
    expect(newRecord.keyId).toBe(rotated.keyId)

    const keys = await outcomes.listPublicKeys()
    expect(keys.map((key) => key.keyId)).toEqual([initialKey.keyId, rotated.keyId])
    for (const key of keys) {
      expect(key).not.toHaveProperty('privateKeyPem')
      expect(JSON.stringify(key)).not.toContain('PRIVATE KEY')
    }

    const oldKey = keys.find((key) => key.keyId === initialKey.keyId)!
    expect(verifyOutcomePayload(signedPayload(oldRecord), oldKey)).toEqual({
      valid: true,
      keyId: initialKey.keyId,
      payloadHash: oldRecord.payloadHash
    })
    expect(verifyOutcomePayload(signedPayload(oldRecord), active).valid).toBe(false)
    expect(verifyOutcomePayload(signedPayload(newRecord), active)).toEqual({
      valid: true,
      keyId: rotated.keyId,
      payloadHash: newRecord.payloadHash
    })

    if (fixture.handle.dialect !== 'sqlite') throw new Error('expected sqlite fixture')
    const activeRows = fixture.handle.raw
      .prepare("SELECT key_id FROM outcome_signing_keys WHERE status = 'active'")
      .all() as { key_id: string }[]
    expect(activeRows).toEqual([{ key_id: rotated.keyId }])
    const oldRow = fixture.handle.raw
      .prepare('SELECT status, rotated_at FROM outcome_signing_keys WHERE key_id = ?')
      .get(initialKey.keyId) as { status: string; rotated_at: string | null }
    expect(oldRow.status).toBe('rotated')
    expect(oldRow.rotated_at).toBeTruthy()
  })

  it('uses an injected seed key for the first active signing key', async () => {
    const seed = generateOutcomeSigningKeyPair({ keyId: 'kid_seeded_test_key' })
    const seeded = createOutcomeStore(fixture.handle, { seedKey: seed })

    const key = await seeded.ensureActiveSigningKey()
    expect(key.keyId).toBe(seed.keyId)
    expect(key.publicKeyPem).toBe(seed.publicKeyPem)
    expect(key).not.toHaveProperty('privateKeyPem')

    const explicit = generateOutcomeSigningKeyPair({ keyId: 'kid_explicit_test_key' })
    const ensuredAgain = await seeded.ensureActiveSigningKey(explicit)
    expect(ensuredAgain.keyId).toBe(explicit.keyId)
    expect(ensuredAgain.publicKeyPem).toBe(explicit.publicKeyPem)
    expect(ensuredAgain).not.toHaveProperty('privateKeyPem')
    expect((await seeded.listPublicKeys()).map((item) => item.keyId).sort()).toEqual(
      [seed.keyId, explicit.keyId].sort()
    )
  })

  it('renews and reports task leases', async () => {
    const scope = fixture.scope()
    const task = await nodeStore.create({
      type: 'task',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'task-lease-1',
      title: 'Lease task',
      status: 'in_progress',
      createdBy: scope.principalId
    })

    expect(await tasks.getLease(task.id)).toEqual({
      leaseOwner: null,
      leaseExpiresAt: null,
      active: false
    })
    expect(await tasks.getLease('missing-task-id')).toBeNull()
    expect(
      await tasks.renewLease({
        taskId: task.id,
        principalId: scope.principalId,
        leaseMs: 60_000
      })
    ).toBe(false)

    expect(
      await tasks.claimLease({
        taskId: task.id,
        principalId: scope.principalId,
        leaseMs: 60_000
      })
    ).toBe(true)
    const claimed = await tasks.getLease(task.id)
    expect(claimed?.leaseOwner).toBe(scope.principalId)
    expect(claimed?.leaseExpiresAt).toBeTruthy()
    expect(claimed?.active).toBe(true)

    expect(
      await tasks.renewLease({
        taskId: task.id,
        principalId: 'another-principal',
        leaseMs: 120_000
      })
    ).toBe(false)
    expect(
      await tasks.renewLease({
        taskId: task.id,
        principalId: scope.principalId,
        leaseMs: 120_000
      })
    ).toBe(true)
    const renewed = await tasks.getLease(task.id)
    expect(renewed?.leaseOwner).toBe(scope.principalId)
    expect(renewed?.active).toBe(true)
    expect(Date.parse(renewed!.leaseExpiresAt!)).toBeGreaterThan(
      Date.parse(claimed!.leaseExpiresAt!)
    )

    expect(
      await tasks.releaseLease({ taskId: task.id, principalId: scope.principalId })
    ).toBe(true)
    expect(await tasks.getLease(task.id)).toEqual({
      leaseOwner: null,
      leaseExpiresAt: null,
      active: false
    })

    expect(
      await tasks.claimLease({
        taskId: task.id,
        principalId: scope.principalId,
        leaseMs: 60_000
      })
    ).toBe(true)
    const removed = await nodeStore.remove({
      id: task.id,
      expectedVersion: task.version,
      authorPrincipalId: scope.principalId
    })
    expect(removed.deletedAt).not.toBeNull()
    expect(await tasks.getLease(task.id)).toBeNull()
    expect(
      await tasks.renewLease({
        taskId: task.id,
        principalId: scope.principalId,
        leaseMs: 60_000
      })
    ).toBe(false)
  })

  it('exports outcome_events and public outcome_signing_keys and restores verifiable history', async () => {
    const scope = fixture.scope()
    const initialKey = await outcomes.getActivePublicKey()
    const oldEvent = taskCreated(scope.workspaceId, 'task_export_1', 'evt_export_1')
    const oldRecord = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: oldEvent
    })
    const rotatedKey = await outcomes.rotateSigningKey()
    const newEvent = taskCreated(scope.workspaceId, 'task_export_2', 'evt_export_2')
    const newRecord = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: newEvent
    })

    const dump = await dumpDatabase(fixture.handle)
    expect(EXPORT_TABLES).toContain('outcome_events')
    expect(EXPORT_TABLES).toContain('outcome_signing_keys')
    expect(EXPORT_EXCLUDED_TABLES).not.toContain('outcome_signing_keys')
    expect(Object.keys(dump.tables)).toContain('outcome_events')
    expect(Object.keys(dump.tables)).toContain('outcome_signing_keys')
    expect(dump.tables.outcome_events).toHaveLength(2)
    expect(dump.tables.outcome_signing_keys).toHaveLength(2)
    expect(JSON.stringify(dump)).not.toContain('PRIVATE KEY')
    expect(dump.tables.outcome_events![0]!.id).toBe(oldEvent.eventId)
    expect(dump.tables.outcome_events![0]!.ledger_event_id).toBe(oldRecord.ledgerEventId)
    expect(dump.tables.outcome_events![1]!.id).toBe(newEvent.eventId)
    expect(dump.tables.outcome_events![1]!.ledger_event_id).toBe(newRecord.ledgerEventId)

    expect(normalizeRowForDialect({ is_pinned: 1 }, 'postgres').is_pinned).toBe(true)
    expect(normalizeRowForDialect({ is_pinned: true }, 'sqlite').is_pinned).toBe(1)

    const target = openSqliteDatabase(':memory:')
    await migrate(target)
    try {
      const restored = await restoreDatabase(target, dump)
      expect(restored.rows).toBeGreaterThan(0)
      const restoredOutcomes = createOutcomeStore(target)
      const restoredOld = await restoredOutcomes.getOutcome(oldEvent.eventId)
      const restoredNew = await restoredOutcomes.getOutcome(newEvent.eventId)
      expect(restoredOld?.payloadHash).toBe(oldRecord.payloadHash)
      expect(restoredOld?.signature).toBe(oldRecord.signature)
      expect(restoredNew?.payloadHash).toBe(newRecord.payloadHash)
      expect(restoredNew?.signature).toBe(newRecord.signature)

      const targetKeys = target.raw
        .prepare(
          'SELECT key_id, status, workspace_id FROM outcome_signing_keys ORDER BY created_at ASC, key_id ASC'
        )
        .all() as { key_id: string; status: string; workspace_id: string | null }[]
      expect(targetKeys).toHaveLength(2)
      expect(targetKeys.map((row) => row.key_id)).toEqual(
        expect.arrayContaining([initialKey.keyId, rotatedKey.keyId])
      )
      expect(targetKeys.find((row) => row.key_id === initialKey.keyId)?.status).toBe('rotated')
      expect(targetKeys.find((row) => row.key_id === rotatedKey.keyId)?.status).toBe('active')

      const restoredKeys = await restoredOutcomes.listPublicKeys()
      expect(restoredKeys.map((key) => key.keyId)).toEqual(
        expect.arrayContaining([initialKey.keyId, rotatedKey.keyId])
      )
      for (const key of restoredKeys) {
        expect(key).not.toHaveProperty('privateKeyPem')
        expect(JSON.stringify(key)).not.toContain('PRIVATE KEY')
      }
      const oldKey = restoredKeys.find((key) => key.keyId === initialKey.keyId)!
      const newKey = restoredKeys.find((key) => key.keyId === rotatedKey.keyId)!
      expect(verifyOutcomePayload(signedPayload(restoredOld!), oldKey)).toEqual({
        valid: true,
        keyId: initialKey.keyId,
        payloadHash: oldRecord.payloadHash
      })
      expect(verifyOutcomePayload(signedPayload(restoredNew!), newKey)).toEqual({
        valid: true,
        keyId: rotatedKey.keyId,
        payloadHash: newRecord.payloadHash
      })
    } finally {
      target.raw.close()
    }
  })

  it('stores only public signing key metadata and never private key material', async () => {
    const scope = fixture.scope()
    await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_key_scan_1', prefixedId('evt_key_scan_1'))
    })
    await outcomes.rotateSigningKey()
    await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_key_scan_2', prefixedId('evt_key_scan_2'))
    })

    if (fixture.handle.dialect !== 'sqlite') throw new Error('expected sqlite fixture')
    const columns = fixture.handle.raw
      .prepare('PRAGMA table_info(outcome_signing_keys)')
      .all() as { name: string }[]
    const columnNames = columns.map((column) => column.name)
    expect(columnNames).not.toContain('private_key_pem')
    expect(columnNames).not.toContain('is_active')
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'key_id',
        'workspace_id',
        'algorithm',
        'public_key_pem',
        'public_key_base64',
        'status',
        'created_at',
        'rotated_at'
      ])
    )

    const keyRows = fixture.handle.raw
      .prepare('SELECT * FROM outcome_signing_keys')
      .all() as Record<string, unknown>[]
    const eventRows = fixture.handle.raw
      .prepare('SELECT * FROM outcome_events')
      .all() as Record<string, unknown>[]
    expect(keyRows.length).toBeGreaterThan(0)
    expect(eventRows.length).toBeGreaterThan(0)
    expect(JSON.stringify(keyRows)).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(eventRows)).not.toContain('PRIVATE KEY')
  })

  it('keeps getActivePublicKey and listPublicKeys strictly read-only', async () => {
    if (fixture.handle.dialect !== 'sqlite') throw new Error('expected sqlite fixture')
    const raw = fixture.handle.raw
    const countRows = (table: string): number =>
      Number((raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count)

    expect(countRows('outcome_signing_keys')).toBe(0)

    const active = await outcomes.getActivePublicKey()
    const keys = await outcomes.listPublicKeys()

    expect(active.keyId).toBeTruthy()
    expect(active).not.toHaveProperty('privateKeyPem')
    expect(keys.map((key) => key.keyId)).toContain(active.keyId)
    expect(keys.every((key) => !('privateKeyPem' in key))).toBe(true)
    expect(countRows('outcome_signing_keys')).toBe(0)
    expect(countRows('outcome_events')).toBe(0)
    expect(countRows('events')).toBe(0)
  })

  it('rejects cross-workspace and mismatched eventId collisions while staying idempotent for identical retries', async () => {
    const scope = fixture.scope()
    const workspaceB = prefixedId('ws_conflict')
    if (fixture.handle.dialect !== 'sqlite') throw new Error('expected sqlite fixture')
    fixture.handle.raw
      .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
      .run(workspaceB, `ws-b-${workspaceB.slice(-8)}`, 'Workspace B', new Date().toISOString())

    const eventId = prefixedId('evt_collision')
    const originalEvent = taskCreated(scope.workspaceId, 'task_original', eventId)
    const original = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: originalEvent
    })

    expect(await outcomes.getOutcome(eventId, scope.workspaceId)).toEqual(original)
    expect(await outcomes.getOutcome(eventId, workspaceB)).toBeNull()

    const crossWorkspaceEvent = taskCreated(workspaceB, 'task_original', eventId)
    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: workspaceB,
        principalId: scope.principalId,
        event: crossWorkspaceEvent
      })
    ).rejects.toBeInstanceOf(OutcomeEventIdConflictError)

    let crossError: unknown
    try {
      await outcomes.recordOutcomeEvent({
        workspaceId: workspaceB,
        principalId: scope.principalId,
        event: crossWorkspaceEvent
      })
    } catch (error) {
      crossError = error
    }
    expect(crossError).toBeInstanceOf(OutcomeEventIdConflictError)
    expect((crossError as OutcomeEventIdConflictError).code).toBe('event_id_conflict')
    expect((crossError as OutcomeEventIdConflictError).eventId).toBe(eventId)

    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event: taskCreated(scope.workspaceId, 'task_different', eventId)
      })
    ).rejects.toBeInstanceOf(OutcomeEventIdConflictError)

    const payloadMismatch = {
      ...taskCreated(scope.workspaceId, 'task_original', eventId),
      scopeHash: HASH_C
    } as SwarmOutcomeEvent
    await expect(
      outcomes.recordOutcomeEvent({
        workspaceId: scope.workspaceId,
        principalId: scope.principalId,
        event: payloadMismatch
      })
    ).rejects.toBeInstanceOf(OutcomeEventIdConflictError)

    const idempotent = await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: originalEvent
    })
    expect(idempotent).toEqual(original)
    expect((await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).items).toHaveLength(1)
    expect(await outcomes.listOutcomes({ workspaceId: workspaceB })).toEqual({
      items: [],
      nextCursor: null
    })
    expect(await ledger.events({ workspaceId: scope.workspaceId })).toHaveLength(1)
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
  })

  it('creates a task and its task.created outcome atomically', async () => {
    const scope = fixture.scope()
    const key = 'atomic-create-ok'
    const { task, outcomeEvent } = await outcomes.createTaskWithOutcome({
      task: {
        type: 'task',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key,
        title: 'Atomic create',
        body: 'body',
        status: 'in_progress',
        createdBy: scope.principalId
      },
      buildOutcomeEvent: (envelope) =>
        taskCreated(scope.workspaceId, envelope.id, prefixedId('evt_atomic_created'))
    })

    expect(task.key).toBe(key)
    expect(task.version).toBe(1)
    expect(outcomeEvent.taskId).toBe(task.id)
    expect(outcomeEvent.workspaceId).toBe(scope.workspaceId)
    expect(await fixture.store.get(task.id)).toEqual(task)
    expect(await fixture.store.revisions(task.id)).toHaveLength(1)
    expect(await outcomes.getOutcome(outcomeEvent.id, scope.workspaceId)).toEqual(outcomeEvent)
    const ledgerEvents = (
      await ledger.events({ workspaceId: scope.workspaceId, limit: 10 })
    ).reverse()
    expect(ledgerEvents.map((event) => event.type)).toEqual(['node.created', 'task.created'])
    expect(await ledger.verifyChain(scope.workspaceId)).toEqual({
      valid: true,
      checkedCount: 2,
      brokenAtSeq: null,
      reason: null
    })
  })

  it('rolls back task creation when the outcome event is invalid or collides', async () => {
    const scope = fixture.scope()
    const invalidKey = 'atomic-create-invalid'
    await expect(
      outcomes.createTaskWithOutcome({
        task: {
          type: 'task',
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          moduleId: scope.moduleId,
          key: invalidKey,
          title: 'Atomic invalid',
          status: 'in_progress',
          createdBy: scope.principalId
        },
        buildOutcomeEvent: (envelope) => {
          const event = taskCreated(scope.workspaceId, envelope.id, prefixedId('evt_atomic_bad'))
          ;(event as { scopeHash: string }).scopeHash = 'bad'
          return event
        }
      })
    ).rejects.toThrow(/invalid swarm\.outcome\.v1 event/)

    expect(await fixture.store.getByKey(scope.workspaceId, 'task', invalidKey)).toBeNull()
    expect(await ledger.events({ workspaceId: scope.workspaceId })).toEqual([])
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
    expect(await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).toEqual({
      items: [],
      nextCursor: null
    })

    const existingEventId = prefixedId('evt_atomic_existing')
    await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_existing', existingEventId)
    })

    const collisionKey = 'atomic-create-collision'
    await expect(
      outcomes.createTaskWithOutcome({
        task: {
          type: 'task',
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          moduleId: scope.moduleId,
          key: collisionKey,
          title: 'Atomic collision',
          status: 'in_progress',
          createdBy: scope.principalId
        },
        buildOutcomeEvent: (envelope) =>
          taskCreated(scope.workspaceId, envelope.id, existingEventId)
      })
    ).rejects.toBeInstanceOf(OutcomeEventIdConflictError)

    expect(await fixture.store.getByKey(scope.workspaceId, 'task', collisionKey)).toBeNull()
    expect((await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).items).toHaveLength(1)
    const ledgerEvents = await ledger.events({ workspaceId: scope.workspaceId })
    expect(ledgerEvents).toHaveLength(1)
    expect(ledgerEvents[0]!.type).toBe('task.created')
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
  })

  it('updates a task, releases its lease, and records outcomes atomically', async () => {
    const scope = fixture.scope()
    const task = await fixture.store.create({
      type: 'task',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'atomic-update-ok',
      title: 'Before',
      body: 'before',
      status: 'in_progress',
      createdBy: scope.principalId
    })
    expect(
      await tasks.claimLease({ taskId: task.id, principalId: scope.principalId, leaseMs: 60_000 })
    ).toBe(true)

    const submitted = workSubmitted(scope.workspaceId, task.id, prefixedId('evt_atomic_submit'))
    const closed = taskClosed(scope.workspaceId, task.id, prefixedId('evt_atomic_close'))
    const result = await outcomes.updateTaskWithOutcomes({
      update: {
        id: task.id,
        expectedVersion: task.version,
        authorPrincipalId: scope.principalId,
        patch: { status: 'done', title: 'After', meta: { done: true } }
      },
      releaseLeaseForPrincipalId: scope.principalId,
      outcomeEvents: [submitted, closed]
    })

    expect(result.task.status).toBe('done')
    expect(result.task.title).toBe('After')
    expect(result.task.version).toBe(task.version + 1)
    expect(result.task.leaseOwner).toBeNull()
    expect(result.task.leaseExpiresAt).toBeNull()
    expect(result.task.meta).toEqual({ done: true })
    expect(result.outcomeEvents.map((record) => record.eventType)).toEqual([
      'work.submitted',
      'task.closed'
    ])
    expect(result.outcomeEvents.map((record) => record.id)).toEqual([
      submitted.eventId,
      closed.eventId
    ])
    expect(await fixture.store.revisions(task.id)).toHaveLength(2)
    expect((await tasks.getLease(task.id))?.leaseOwner).toBeNull()
    const ledgerEvents = (
      await ledger.events({ workspaceId: scope.workspaceId, limit: 10 })
    ).reverse()
    expect(ledgerEvents.map((event) => event.type)).toEqual([
      'node.created',
      'node.updated',
      'work.submitted',
      'task.closed'
    ])
    expect(await ledger.verifyChain(scope.workspaceId)).toEqual({
      valid: true,
      checkedCount: 4,
      brokenAtSeq: null,
      reason: null
    })
  })

  it('rolls back task mutation, lease release, and outcomes when any outcome event is invalid', async () => {
    const scope = fixture.scope()
    const task = await fixture.store.create({
      type: 'task',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'atomic-update-invalid',
      title: 'Before',
      body: 'before',
      status: 'in_progress',
      createdBy: scope.principalId
    })
    expect(
      await tasks.claimLease({ taskId: task.id, principalId: scope.principalId, leaseMs: 60_000 })
    ).toBe(true)
    const leased = await tasks.getLease(task.id)

    const validEvent = workSubmitted(scope.workspaceId, task.id, prefixedId('evt_update_valid'))
    const invalidEvent = reviewRecorded(
      scope.workspaceId,
      task.id,
      prefixedId('evt_update_invalid')
    )
    ;(invalidEvent as { scopeHash: string }).scopeHash = 'bad'

    await expect(
      outcomes.updateTaskWithOutcomes({
        update: {
          id: task.id,
          expectedVersion: task.version,
          authorPrincipalId: scope.principalId,
          patch: { status: 'done', title: 'After', meta: { done: true } }
        },
        releaseLeaseForPrincipalId: scope.principalId,
        outcomeEvents: [validEvent, invalidEvent]
      })
    ).rejects.toThrow(/invalid swarm\.outcome\.v1 event/)

    const after = await fixture.store.get(task.id)
    expect(after?.status).toBe('in_progress')
    expect(after?.version).toBe(task.version)
    expect(after?.title).toBe('Before')
    expect(after?.body).toBe('before')
    expect(after?.meta).toEqual(task.meta)
    expect(after?.updatedAt).toBe(task.updatedAt)
    const leaseAfter = await tasks.getLease(task.id)
    expect(leaseAfter?.leaseOwner).toBe(scope.principalId)
    expect(leaseAfter?.leaseExpiresAt).toBe(leased?.leaseExpiresAt)
    expect(await fixture.store.revisions(task.id)).toHaveLength(1)
    const ledgerEvents = await ledger.events({ workspaceId: scope.workspaceId })
    expect(ledgerEvents).toHaveLength(1)
    expect(ledgerEvents[0]!.type).toBe('node.created')
    expect(await outcomes.listOutcomes({ workspaceId: scope.workspaceId })).toEqual({
      items: [],
      nextCursor: null
    })
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
  })

  it('rolls back task mutation and prior outcomes when a later outcome eventId collides', async () => {
    const scope = fixture.scope()
    const task = await fixture.store.create({
      type: 'task',
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      moduleId: scope.moduleId,
      key: 'atomic-update-collision',
      title: 'Before',
      body: 'before',
      status: 'in_progress',
      createdBy: scope.principalId
    })
    expect(
      await tasks.claimLease({ taskId: task.id, principalId: scope.principalId, leaseMs: 60_000 })
    ).toBe(true)
    const leased = await tasks.getLease(task.id)

    const existingEventId = prefixedId('evt_update_existing')
    await outcomes.recordOutcomeEvent({
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      event: taskCreated(scope.workspaceId, 'task_other_existing', existingEventId)
    })

    const validEvent = workSubmitted(scope.workspaceId, task.id, prefixedId('evt_update_first'))
    const collidingEvent = taskCreated(scope.workspaceId, task.id, existingEventId)

    await expect(
      outcomes.updateTaskWithOutcomes({
        update: {
          id: task.id,
          expectedVersion: task.version,
          authorPrincipalId: scope.principalId,
          patch: { status: 'done', title: 'After', meta: { done: true } }
        },
        releaseLeaseForPrincipalId: scope.principalId,
        outcomeEvents: [validEvent, collidingEvent]
      })
    ).rejects.toBeInstanceOf(OutcomeEventIdConflictError)

    const after = await fixture.store.get(task.id)
    expect(after?.status).toBe('in_progress')
    expect(after?.version).toBe(task.version)
    expect(after?.title).toBe('Before')
    expect(after?.meta).toEqual(task.meta)
    expect(after?.updatedAt).toBe(task.updatedAt)
    const leaseAfter = await tasks.getLease(task.id)
    expect(leaseAfter?.leaseOwner).toBe(scope.principalId)
    expect(leaseAfter?.leaseExpiresAt).toBe(leased?.leaseExpiresAt)
    expect(await fixture.store.revisions(task.id)).toHaveLength(1)
    const ledgerEvents = await ledger.events({ workspaceId: scope.workspaceId })
    expect(ledgerEvents).toHaveLength(2)
    expect(ledgerEvents.map((event) => event.type).sort()).toEqual(['node.created', 'task.created'])
    const outcomesList = await outcomes.listOutcomes({ workspaceId: scope.workspaceId })
    expect(outcomesList.items.map((item) => item.id)).toEqual([existingEventId])
    expect((await ledger.verifyChain(scope.workspaceId)).valid).toBe(true)
  })
})
