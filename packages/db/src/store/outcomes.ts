// SPDX-License-Identifier: GPL-3.0-or-later
import type { PoolClient } from 'pg'
import {
  computeCanonicalHash,
  generateOutcomeSigningKeyPair,
  publicKeyFromKeyPair,
  signOutcomePayload,
  uuidv7,
  type OutcomeSigningKeyPair
} from '@opendkg/core'
import {
  SWARM_OUTCOME_SCHEMA_VERSION,
  validateOutcomeEvent,
  type NodeEnvelope,
  type NodeType,
  type OutcomePublicKeyInfo,
  type SignedOutcomeEvent,
  type SwarmOutcomeEvent,
  type SwarmOutcomeEventType,
  type TaskCreatedOutcomeEvent
} from '@opendkg/shared'
import type { DbHandle, SqliteHandle } from '../client.js'
import {
  DuplicateNodeKeyError,
  NodeDeletedError,
  NodeNotFoundError,
  VersionConflictError,
  computeDiff,
  nextEvent,
  searchTextOf,
  type AuditEvent,
  type CreateNodeInput,
  type UpdateNodeCommand
} from './contract.js'

export interface OutcomeEventRecord {
  id: string
  seq: number
  workspaceId: string
  taskId: string
  eventType: SwarmOutcomeEventType
  schemaVersion: string
  ledgerEventId: string
  ledgerEventHash: string
  keyId: string
  payloadHash: string
  signature: string
  signedAt: string
  occurredAt: string
  event: SignedOutcomeEvent<SwarmOutcomeEvent>
}

export interface OutcomeFeedQuery {
  workspaceId: string
  taskId?: string
  event?: SwarmOutcomeEventType
  afterEventId?: string
  cursor?: string
  limit?: number
}

export interface OutcomeFeedPage {
  items: OutcomeEventRecord[]
  nextCursor: string | null
}

export interface RecordOutcomeInput {
  workspaceId: string
  principalId: string
  event: SwarmOutcomeEvent
}

export interface CreateTaskWithOutcomeInput {
  task: CreateNodeInput
  /** Builder receives the newly generated taskId and createdAt timestamp so `task.created` binds to the exact task id. */
  buildOutcomeEvent: (task: NodeEnvelope) => TaskCreatedOutcomeEvent
}

export interface UpdateTaskWithOutcomesInput {
  update: UpdateNodeCommand
  /** Optional principalId whose active lease should be released atomically inside the same transaction. */
  releaseLeaseForPrincipalId?: string | null
  /** Outcome events to sign and persist atomically with the node update (e.g. [work.submitted], [review.recorded], or [review.recorded, task.closed]). */
  outcomeEvents: SwarmOutcomeEvent[]
}

export class OutcomeEventIdConflictError extends Error {
  readonly code = 'event_id_conflict'
  constructor(
    readonly eventId: string,
    message: string
  ) {
    super(message)
    this.name = 'OutcomeEventIdConflictError'
  }
}

export interface OutcomeStore {
  ensureActiveSigningKey(seedKey?: OutcomeSigningKeyPair): Promise<OutcomePublicKeyInfo>
  getActivePublicKey(): Promise<OutcomePublicKeyInfo>
  listPublicKeys(): Promise<OutcomePublicKeyInfo[]>
  rotateSigningKey(nextKey?: OutcomeSigningKeyPair): Promise<OutcomePublicKeyInfo>
  recordOutcomeEvent(input: RecordOutcomeInput): Promise<OutcomeEventRecord>
  listOutcomes(query: OutcomeFeedQuery): Promise<OutcomeFeedPage>
  getOutcome(eventId: string, workspaceId?: string): Promise<OutcomeEventRecord | null>
  createTaskWithOutcome(
    input: CreateTaskWithOutcomeInput
  ): Promise<{ task: NodeEnvelope; outcomeEvent: OutcomeEventRecord }>
  updateTaskWithOutcomes(
    input: UpdateTaskWithOutcomesInput
  ): Promise<{ task: NodeEnvelope; outcomeEvents: OutcomeEventRecord[] }>
}

type RawTimestamp = string | Date | null | undefined

function iso(value: RawTimestamp): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function parseJson(value: unknown): unknown {
  if (typeof value === 'string') return JSON.parse(value)
  return value
}

function mapPublicKeyRow(row: Record<string, unknown>): OutcomePublicKeyInfo {
  return {
    keyId: String(row.key_id),
    algorithm: 'Ed25519',
    publicKeyPem: String(row.public_key_pem),
    publicKeyBase64: String(row.public_key_base64),
    createdAt: iso(row.created_at as RawTimestamp)
  }
}

function mapOutcomeRow(row: Record<string, unknown>): OutcomeEventRecord {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    eventType: String(row.event_type) as SwarmOutcomeEventType,
    schemaVersion: String(row.schema_version),
    ledgerEventId: String(row.ledger_event_id),
    ledgerEventHash: String(row.ledger_event_hash),
    keyId: String(row.key_id),
    payloadHash: String(row.payload_hash),
    signature: String(row.signature),
    signedAt: iso(row.signed_at as RawTimestamp),
    occurredAt: iso(row.occurred_at as RawTimestamp),
    event: parseJson(row.payload_json) as SignedOutcomeEvent<SwarmOutcomeEvent>
  }
}

function mapNodeRow(row: Record<string, unknown>): NodeEnvelope {
  const nullableString = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value)
  return {
    id: String(row.id),
    type: String(row.type) as NodeType,
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    moduleId: nullableString(row.module_id),
    key: String(row.key),
    title: String(row.title),
    body: String(row.body),
    status: String(row.status),
    version: Number(row.version),
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    createdAt: iso(row.created_at as RawTimestamp),
    updatedAt: iso(row.updated_at as RawTimestamp),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : iso(row.deleted_at as RawTimestamp),
    dkgRef: nullableString(row.dkg_ref),
    leaseOwner: nullableString(row.lease_owner),
    leaseExpiresAt:
      row.lease_expires_at === null || row.lease_expires_at === undefined
        ? null
        : iso(row.lease_expires_at as RawTimestamp),
    meta: parseJson(row.meta_json ?? {}) as Record<string, unknown>
  }
}

function validateOutcomeInput(input: RecordOutcomeInput): SwarmOutcomeEvent {
  const result = validateOutcomeEvent(input.event)
  if (!result.ok) {
    throw new Error(`invalid swarm.outcome.v1 event: ${result.errors.join('; ')}`)
  }
  if (result.value.event === 'payout.settled') {
    throw new Error('payout.settled is not a Swarm outcome event and cannot be recorded')
  }
  if (result.value.workspaceId !== input.workspaceId) {
    throw new Error(
      `swarm.outcome.v1 event workspaceId "${result.value.workspaceId}" does not match workspace "${input.workspaceId}"`
    )
  }
  return result.value as SwarmOutcomeEvent
}

function clampLimit(limit: number | undefined): number {
  const requested = limit === undefined ? 50 : limit
  if (!Number.isFinite(requested)) return 50
  return Math.min(Math.max(1, Math.trunc(requested)), 200)
}

function signEvent(
  event: SwarmOutcomeEvent,
  keyPair: OutcomeSigningKeyPair,
  signedAt: string
): SignedOutcomeEvent<SwarmOutcomeEvent> {
  return signOutcomePayload(
    event as unknown as Record<string, unknown>,
    keyPair,
    signedAt
  ) as unknown as SignedOutcomeEvent<SwarmOutcomeEvent>
}

function ledgerPayload(event: SwarmOutcomeEvent, signed: SignedOutcomeEvent<SwarmOutcomeEvent>) {
  return {
    schema: SWARM_OUTCOME_SCHEMA_VERSION,
    eventId: event.eventId,
    taskId: event.taskId,
    payloadHash: signed.signature.payloadHash,
    keyId: signed.signature.keyId
  }
}

function resolveExistingOutcome(
  existingRow: Record<string, unknown>,
  event: SwarmOutcomeEvent,
  workspaceId: string,
  incomingPayloadHash: string
): OutcomeEventRecord {
  const existing = mapOutcomeRow(existingRow)
  if (existing.workspaceId !== workspaceId) {
    throw new OutcomeEventIdConflictError(
      event.eventId,
      'eventId already exists in another workspace'
    )
  }
  if (
    existing.taskId !== event.taskId ||
    existing.eventType !== event.event ||
    existing.payloadHash !== incomingPayloadHash
  ) {
    throw new OutcomeEventIdConflictError(
      event.eventId,
      'eventId already exists with a different task, event type, or payload'
    )
  }
  return existing
}

function sortPublicKeys(keys: OutcomePublicKeyInfo[]): OutcomePublicKeyInfo[] {
  return keys.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
    if (a.keyId === b.keyId) return 0
    return a.keyId < b.keyId ? -1 : 1
  })
}

function upsertPublicKeySqlite(
  raw: SqliteHandle['raw'],
  pair: OutcomeSigningKeyPair,
  now: string
): void {
  raw
    .prepare(
      `UPDATE outcome_signing_keys
          SET status = 'rotated', rotated_at = ?
        WHERE status = 'active' AND key_id <> ?`
    )
    .run(now, pair.keyId)
  raw
    .prepare(
      `INSERT INTO outcome_signing_keys
         (key_id, workspace_id, algorithm, public_key_pem, public_key_base64, status, created_at, rotated_at)
       VALUES (?, NULL, ?, ?, ?, 'active', ?, NULL)
       ON CONFLICT(key_id) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         algorithm = excluded.algorithm,
         public_key_pem = excluded.public_key_pem,
         public_key_base64 = excluded.public_key_base64,
         status = 'active',
         created_at = excluded.created_at,
         rotated_at = NULL`
    )
    .run(pair.keyId, pair.algorithm, pair.publicKeyPem, pair.publicKeyBase64, pair.createdAt)
}

async function upsertPublicKeyPg(
  client: PoolClient,
  pair: OutcomeSigningKeyPair,
  now: string
): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['outcome:signing_keys'])
  await client.query(
    `UPDATE outcome_signing_keys
        SET status = 'rotated', rotated_at = $1
      WHERE status = 'active' AND key_id <> $2`,
    [now, pair.keyId]
  )
  await client.query(
    `INSERT INTO outcome_signing_keys
       (key_id, workspace_id, algorithm, public_key_pem, public_key_base64, status, created_at, rotated_at)
     VALUES ($1, NULL, $2, $3, $4, 'active', $5, NULL)
     ON CONFLICT (key_id) DO UPDATE SET
       workspace_id = EXCLUDED.workspace_id,
       algorithm = EXCLUDED.algorithm,
       public_key_pem = EXCLUDED.public_key_pem,
       public_key_base64 = EXCLUDED.public_key_base64,
       status = 'active',
       created_at = EXCLUDED.created_at,
       rotated_at = NULL`,
    [pair.keyId, pair.algorithm, pair.publicKeyPem, pair.publicKeyBase64, pair.createdAt]
  )
}

function appendAuditEventSqlite(
  raw: SqliteHandle['raw'],
  input: {
    workspaceId: string
    type: string
    principalId: string
    nodeId: string | null
    payload: Record<string, unknown>
    createdAt: string
  }
): AuditEvent {
  const last = raw
    .prepare('SELECT seq, hash FROM events WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1')
    .get(input.workspaceId) as { seq: number; hash: string } | undefined

  const auditEvent = nextEvent({
    workspaceId: input.workspaceId,
    seq: Number(last?.seq ?? 0) + 1,
    prevHash: last?.hash ?? null,
    type: input.type,
    principalId: input.principalId,
    nodeId: input.nodeId,
    payload: input.payload,
    createdAt: input.createdAt
  })

  raw
    .prepare(
      `INSERT INTO events
         (id, workspace_id, seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      auditEvent.id,
      auditEvent.workspaceId,
      auditEvent.seq,
      auditEvent.type,
      auditEvent.principalId,
      auditEvent.nodeId,
      JSON.stringify(auditEvent.payload),
      auditEvent.prevHash,
      auditEvent.hash,
      auditEvent.createdAt
    )

  for (const consumer of auditEvent.consumers) {
    raw
      .prepare(
        `INSERT INTO outbox
           (id, event_id, consumer, payload_json, attempts, next_attempt_at, state, created_at)
         VALUES (?, ?, ?, ?, 0, ?, 'pending', ?)`
      )
      .run(
        uuidv7(),
        auditEvent.id,
        consumer,
        JSON.stringify({ eventId: auditEvent.id, seq: auditEvent.seq }),
        auditEvent.createdAt,
        auditEvent.createdAt
      )
  }

  return auditEvent
}

async function appendAuditEventPg(
  client: PoolClient,
  input: {
    workspaceId: string
    type: string
    principalId: string
    nodeId: string | null
    payload: Record<string, unknown>
    createdAt: string
  }
): Promise<AuditEvent> {
  const lastResult = await client.query(
    'SELECT seq, hash FROM events WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 1',
    [input.workspaceId]
  )
  const last = lastResult.rows[0] as { seq: number; hash: string } | undefined

  const auditEvent = nextEvent({
    workspaceId: input.workspaceId,
    seq: Number(last?.seq ?? 0) + 1,
    prevHash: last?.hash ?? null,
    type: input.type,
    principalId: input.principalId,
    nodeId: input.nodeId,
    payload: input.payload,
    createdAt: input.createdAt
  })

  await client.query(
    `INSERT INTO events
       (id, workspace_id, seq, type, principal_id, node_id, payload_json, prev_hash, hash, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
    [
      auditEvent.id,
      auditEvent.workspaceId,
      auditEvent.seq,
      auditEvent.type,
      auditEvent.principalId,
      auditEvent.nodeId,
      JSON.stringify(auditEvent.payload),
      auditEvent.prevHash,
      auditEvent.hash,
      auditEvent.createdAt
    ]
  )

  for (const consumer of auditEvent.consumers) {
    await client.query(
      `INSERT INTO outbox
         (id, event_id, consumer, payload_json, attempts, next_attempt_at, state, created_at)
       VALUES ($1, $2, $3, $4::jsonb, 0, $5, 'pending', $6)`,
      [
        uuidv7(),
        auditEvent.id,
        consumer,
        JSON.stringify({ eventId: auditEvent.id, seq: auditEvent.seq }),
        auditEvent.createdAt,
        auditEvent.createdAt
      ]
    )
  }

  return auditEvent
}

function recordOutcomeSqlite(
  raw: SqliteHandle['raw'],
  event: SwarmOutcomeEvent,
  workspaceId: string,
  principalId: string,
  now: string,
  keyPair: OutcomeSigningKeyPair
): OutcomeEventRecord {
  const incomingPayloadHash = computeCanonicalHash(event)
  const existing = raw
    .prepare('SELECT * FROM outcome_events WHERE id = ?')
    .get(event.eventId) as Record<string, unknown> | undefined
  if (existing) {
    return resolveExistingOutcome(existing, event, workspaceId, incomingPayloadHash)
  }

  upsertPublicKeySqlite(raw, keyPair, now)
  const signed = signEvent(event, keyPair, now)

  const auditEvent = appendAuditEventSqlite(raw, {
    workspaceId,
    type: event.event,
    principalId,
    nodeId: event.taskId,
    payload: ledgerPayload(event, signed),
    createdAt: now
  })

  const seqRow = raw
    .prepare(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM outcome_events WHERE workspace_id = ?'
    )
    .get(workspaceId) as { next_seq: number }
  const nextSeq = Number(seqRow.next_seq)

  raw
    .prepare(
      `INSERT INTO outcome_events
         (id, seq, workspace_id, task_id, event_type, schema_version, ledger_event_id,
          ledger_event_hash, key_id, payload_hash, signature, signed_at, payload_json, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      event.eventId,
      nextSeq,
      workspaceId,
      event.taskId,
      event.event,
      SWARM_OUTCOME_SCHEMA_VERSION,
      auditEvent.id,
      auditEvent.hash,
      signed.signature.keyId,
      signed.signature.payloadHash,
      signed.signature.signature,
      signed.signature.signedAt,
      JSON.stringify(signed),
      event.occurredAt
    )

  const inserted = raw
    .prepare('SELECT * FROM outcome_events WHERE id = ?')
    .get(event.eventId) as Record<string, unknown>
  return mapOutcomeRow(inserted)
}

async function recordOutcomePg(
  client: PoolClient,
  event: SwarmOutcomeEvent,
  workspaceId: string,
  principalId: string,
  now: string,
  keyPair: OutcomeSigningKeyPair
): Promise<OutcomeEventRecord> {
  const incomingPayloadHash = computeCanonicalHash(event)
  const existing = await client.query('SELECT * FROM outcome_events WHERE id = $1', [event.eventId])
  if (existing.rows[0]) {
    return resolveExistingOutcome(
      existing.rows[0] as Record<string, unknown>,
      event,
      workspaceId,
      incomingPayloadHash
    )
  }

  await upsertPublicKeyPg(client, keyPair, now)
  const signed = signEvent(event, keyPair, now)

  const auditEvent = await appendAuditEventPg(client, {
    workspaceId,
    type: event.event,
    principalId,
    nodeId: event.taskId,
    payload: ledgerPayload(event, signed),
    createdAt: now
  })

  const seqResult = await client.query(
    `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
       FROM outcome_events
      WHERE workspace_id = $1`,
    [workspaceId]
  )
  const nextSeq = Number((seqResult.rows[0] as { next_seq: number }).next_seq)

  await client.query(
    `INSERT INTO outcome_events
       (id, seq, workspace_id, task_id, event_type, schema_version, ledger_event_id,
        ledger_event_hash, key_id, payload_hash, signature, signed_at, payload_json, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)`,
    [
      event.eventId,
      nextSeq,
      workspaceId,
      event.taskId,
      event.event,
      SWARM_OUTCOME_SCHEMA_VERSION,
      auditEvent.id,
      auditEvent.hash,
      signed.signature.keyId,
      signed.signature.payloadHash,
      signed.signature.signature,
      signed.signature.signedAt,
      JSON.stringify(signed),
      event.occurredAt
    ]
  )

  const inserted = await client.query('SELECT * FROM outcome_events WHERE id = $1', [event.eventId])
  return mapOutcomeRow(inserted.rows[0] as Record<string, unknown>)
}

function indexSearchSqlite(raw: SqliteHandle['raw'], node: NodeEnvelope): void {
  raw.prepare('DELETE FROM node_search WHERE node_id = ?').run(node.id)
  raw
    .prepare('INSERT INTO node_search (node_id, text) VALUES (?, ?)')
    .run(node.id, searchTextOf(node))
}

async function indexSearchPg(client: PoolClient, node: NodeEnvelope): Promise<void> {
  const text = searchTextOf(node)
  await client.query(
    `INSERT INTO node_search (node_id, text, search_vector)
     VALUES ($1, $2, to_tsvector('simple', $2))
     ON CONFLICT (node_id) DO UPDATE
       SET text = EXCLUDED.text, search_vector = EXCLUDED.search_vector`,
    [node.id, text]
  )
}

function isPgUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current === 'object' && current !== null) {
      if ((current as { code?: string }).code === '23505') return true
      current = (current as { cause?: unknown }).cause
    } else {
      return false
    }
  }
  return false
}

function createSqliteOutcomeStore(
  handle: Extract<DbHandle, { dialect: 'sqlite' }>,
  getActiveKeyPair: () => OutcomeSigningKeyPair,
  setActiveKeyPair: (pair: OutcomeSigningKeyPair) => void
): OutcomeStore {
  const { raw } = handle

  const store: OutcomeStore = {
    async ensureActiveSigningKey(provided) {
      if (provided) setActiveKeyPair(provided)
      const pair = getActiveKeyPair()
      const now = new Date().toISOString()
      return raw.transaction(() => {
        upsertPublicKeySqlite(raw, pair, now)
        return publicKeyFromKeyPair(pair)
      })()
    },

    async getActivePublicKey() {
      const row = raw
        .prepare(
          `SELECT key_id, public_key_pem, public_key_base64, created_at
             FROM outcome_signing_keys
            WHERE status = 'active'
            ORDER BY created_at DESC, key_id DESC
            LIMIT 1`
        )
        .get() as Record<string, unknown> | undefined
      if (row) return mapPublicKeyRow(row)
      return publicKeyFromKeyPair(getActiveKeyPair())
    },

    async listPublicKeys() {
      const rows = raw
        .prepare(
          `SELECT key_id, public_key_pem, public_key_base64, created_at
             FROM outcome_signing_keys
            ORDER BY created_at ASC, key_id ASC`
        )
        .all() as Record<string, unknown>[]
      const keys = rows.map(mapPublicKeyRow)
      const activePair = getActiveKeyPair()
      if (!keys.some((key) => key.keyId === activePair.keyId)) {
        keys.push(publicKeyFromKeyPair(activePair))
      }
      return sortPublicKeys(keys)
    },

    async rotateSigningKey(nextKey) {
      const pair = nextKey ?? generateOutcomeSigningKeyPair()
      setActiveKeyPair(pair)
      const now = new Date().toISOString()
      return raw.transaction(() => {
        upsertPublicKeySqlite(raw, pair, now)
        return publicKeyFromKeyPair(pair)
      })()
    },

    async recordOutcomeEvent(input) {
      const event = validateOutcomeInput(input)
      const now = new Date().toISOString()

      return raw.transaction(() =>
        recordOutcomeSqlite(
          raw,
          event,
          input.workspaceId,
          input.principalId,
          now,
          getActiveKeyPair()
        )
      )()
    },

    async listOutcomes(query) {
      const afterId = query.afterEventId ?? query.cursor
      let cursorSeq: number | null = null
      if (afterId !== undefined) {
        const cursorRow = raw
          .prepare('SELECT seq FROM outcome_events WHERE id = ? AND workspace_id = ?')
          .get(afterId, query.workspaceId) as { seq: number } | undefined
        if (!cursorRow) return { items: [], nextCursor: null }
        cursorSeq = Number(cursorRow.seq)
      }

      const where = ['workspace_id = ?']
      const params: unknown[] = [query.workspaceId]
      if (query.taskId) {
        where.push('task_id = ?')
        params.push(query.taskId)
      }
      if (query.event) {
        where.push('event_type = ?')
        params.push(query.event)
      }
      if (cursorSeq !== null) {
        where.push('seq > ?')
        params.push(cursorSeq)
      }

      const limit = clampLimit(query.limit)
      params.push(limit + 1)

      const rows = raw
        .prepare(
          `SELECT * FROM outcome_events
            WHERE ${where.join(' AND ')}
            ORDER BY seq ASC
            LIMIT ?`
        )
        .all(...params) as Record<string, unknown>[]

      const mapped = rows.map(mapOutcomeRow)
      if (mapped.length > limit) {
        const items = mapped.slice(0, limit)
        return { items, nextCursor: items[items.length - 1]!.id }
      }
      return { items: mapped, nextCursor: null }
    },

    async getOutcome(eventId, workspaceId) {
      const row =
        workspaceId === undefined
          ? (raw.prepare('SELECT * FROM outcome_events WHERE id = ?').get(eventId) as
              | Record<string, unknown>
              | undefined)
          : (raw
              .prepare('SELECT * FROM outcome_events WHERE id = ? AND workspace_id = ?')
              .get(eventId, workspaceId) as Record<string, unknown> | undefined)
      return row ? mapOutcomeRow(row) : null
    },

    async createTaskWithOutcome(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const task = input.task

      return raw.transaction(() => {
        try {
          raw
            .prepare(
              `INSERT INTO nodes
                 (id, type, workspace_id, project_id, module_id, key, title, body, status, version,
                  created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, meta_json,
                  lease_owner, lease_expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              id,
              task.type,
              task.workspaceId,
              task.projectId,
              task.moduleId ?? null,
              task.key,
              task.title ?? '',
              task.body ?? '',
              task.status,
              1,
              task.createdBy,
              task.createdBy,
              now,
              now,
              null,
              null,
              JSON.stringify(task.meta ?? {}),
              null,
              null
            )
        } catch (error) {
          if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
            throw new DuplicateNodeKeyError(task.key)
          }
          throw error
        }

        const row = raw.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Record<
          string,
          unknown
        >
        const envelope = mapNodeRow(row)

        raw
          .prepare(
            `INSERT INTO node_revisions
               (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            uuidv7(),
            id,
            1,
            JSON.stringify(envelope),
            null,
            task.createdBy,
            task.causeNodeId ?? null,
            now
          )

        appendAuditEventSqlite(raw, {
          workspaceId: task.workspaceId,
          type: 'node.created',
          principalId: task.createdBy,
          nodeId: id,
          payload: {
            nodeId: id,
            nodeType: task.type,
            key: task.key,
            version: 1,
            ...(typeof task.meta?.threadNodeId === 'string'
              ? { threadNodeId: task.meta.threadNodeId }
              : {})
          },
          createdAt: now
        })

        indexSearchSqlite(raw, envelope)

        const event = validateOutcomeInput({
          workspaceId: envelope.workspaceId,
          principalId: task.createdBy,
          event: input.buildOutcomeEvent(envelope)
        })
        const outcomeEvent = recordOutcomeSqlite(
          raw,
          event,
          envelope.workspaceId,
          task.createdBy,
          now,
          getActiveKeyPair()
        )

        return { task: envelope, outcomeEvent }
      })()
    },

    async updateTaskWithOutcomes(input) {
      const command = input.update

      return raw.transaction(() => {
        const currentRow = raw
          .prepare('SELECT * FROM nodes WHERE id = ?')
          .get(command.id) as Record<string, unknown> | undefined
        if (!currentRow) throw new NodeNotFoundError(command.id)
        const current = mapNodeRow(currentRow)
        if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
        if (current.version !== command.expectedVersion) {
          throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        }

        const now = new Date().toISOString()
        const patch = command.patch
        const sets = ['version = ?', 'updated_by = ?', 'updated_at = ?']
        const params: unknown[] = [current.version + 1, command.authorPrincipalId, now]

        if (patch.key !== undefined) {
          sets.push('key = ?')
          params.push(patch.key)
        }
        if (patch.title !== undefined) {
          sets.push('title = ?')
          params.push(patch.title)
        }
        if (patch.body !== undefined) {
          sets.push('body = ?')
          params.push(patch.body)
        }
        if (patch.status !== undefined) {
          sets.push('status = ?')
          params.push(patch.status)
        }
        if (patch.moduleId !== undefined) {
          sets.push('module_id = ?')
          params.push(patch.moduleId)
        }
        if (patch.meta !== undefined) {
          sets.push('meta_json = ?')
          params.push(JSON.stringify(patch.meta))
        }
        if (patch.dkgRef !== undefined) {
          sets.push('dkg_ref = ?')
          params.push(patch.dkgRef)
        }
        if (
          input.releaseLeaseForPrincipalId !== undefined &&
          input.releaseLeaseForPrincipalId !== null &&
          current.leaseOwner === input.releaseLeaseForPrincipalId
        ) {
          sets.push('lease_owner = NULL', 'lease_expires_at = NULL')
        }

        params.push(command.id, command.expectedVersion)
        try {
          const info = raw
            .prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ? AND version = ?`)
            .run(...params)
          if (info.changes !== 1) {
            throw new VersionConflictError(command.id, command.expectedVersion, current.version)
          }
        } catch (error) {
          if (error instanceof VersionConflictError) throw error
          if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
            throw new DuplicateNodeKeyError(patch.key ?? current.key)
          }
          throw error
        }

        const updatedRow = raw.prepare('SELECT * FROM nodes WHERE id = ?').get(command.id) as Record<
          string,
          unknown
        >
        const envelope = mapNodeRow(updatedRow)
        const diff = computeDiff(current, envelope)

        raw
          .prepare(
            `INSERT INTO node_revisions
               (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            uuidv7(),
            command.id,
            envelope.version,
            JSON.stringify(envelope),
            JSON.stringify(diff),
            command.authorPrincipalId,
            command.causeNodeId ?? null,
            now
          )

        appendAuditEventSqlite(raw, {
          workspaceId: envelope.workspaceId,
          type: command.eventType ?? 'node.updated',
          principalId: command.authorPrincipalId,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
          createdAt: now
        })

        indexSearchSqlite(raw, envelope)

        const outcomeEvents: OutcomeEventRecord[] = []
        for (const outcomeEventInput of input.outcomeEvents) {
          const event = validateOutcomeInput({
            workspaceId: envelope.workspaceId,
            principalId: command.authorPrincipalId,
            event: outcomeEventInput
          })
          outcomeEvents.push(
            recordOutcomeSqlite(
              raw,
              event,
              envelope.workspaceId,
              command.authorPrincipalId,
              now,
              getActiveKeyPair()
            )
          )
        }

        return { task: envelope, outcomeEvents }
      })()
    }
  }

  return store
}

function createPgOutcomeStore(
  handle: Extract<DbHandle, { dialect: 'postgres' }>,
  getActiveKeyPair: () => OutcomeSigningKeyPair,
  setActiveKeyPair: (pair: OutcomeSigningKeyPair) => void
): OutcomeStore {
  const { pool } = handle

  const store: OutcomeStore = {
    async ensureActiveSigningKey(provided) {
      if (provided) setActiveKeyPair(provided)
      const pair = getActiveKeyPair()
      const now = new Date().toISOString()
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await upsertPublicKeyPg(client, pair, now)
        await client.query('COMMIT')
        return publicKeyFromKeyPair(pair)
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw error
      } finally {
        client.release()
      }
    },

    async getActivePublicKey() {
      const { rows } = await pool.query(
        `SELECT key_id, public_key_pem, public_key_base64, created_at
           FROM outcome_signing_keys
          WHERE status = 'active'
          ORDER BY created_at DESC, key_id DESC
          LIMIT 1`
      )
      const row = rows[0] as Record<string, unknown> | undefined
      if (row) return mapPublicKeyRow(row)
      return publicKeyFromKeyPair(getActiveKeyPair())
    },

    async listPublicKeys() {
      const { rows } = await pool.query(
        `SELECT key_id, public_key_pem, public_key_base64, created_at
           FROM outcome_signing_keys
          ORDER BY created_at ASC, key_id ASC`
      )
      const keys = (rows as Record<string, unknown>[]).map(mapPublicKeyRow)
      const activePair = getActiveKeyPair()
      if (!keys.some((key) => key.keyId === activePair.keyId)) {
        keys.push(publicKeyFromKeyPair(activePair))
      }
      return sortPublicKeys(keys)
    },

    async rotateSigningKey(nextKey) {
      const pair = nextKey ?? generateOutcomeSigningKeyPair()
      setActiveKeyPair(pair)
      const now = new Date().toISOString()
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await upsertPublicKeyPg(client, pair, now)
        await client.query('COMMIT')
        return publicKeyFromKeyPair(pair)
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw error
      } finally {
        client.release()
      }
    },

    async recordOutcomeEvent(input) {
      const event = validateOutcomeInput(input)
      const now = new Date().toISOString()
      const client = await pool.connect()

      try {
        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.workspaceId])
        const record = await recordOutcomePg(
          client,
          event,
          input.workspaceId,
          input.principalId,
          now,
          getActiveKeyPair()
        )
        await client.query('COMMIT')
        return record
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw error
      } finally {
        client.release()
      }
    },

    async listOutcomes(query) {
      const afterId = query.afterEventId ?? query.cursor
      let cursorSeq: number | null = null
      if (afterId !== undefined) {
        const cursorResult = await pool.query(
          'SELECT seq FROM outcome_events WHERE id = $1 AND workspace_id = $2',
          [afterId, query.workspaceId]
        )
        if (!cursorResult.rows[0]) return { items: [], nextCursor: null }
        cursorSeq = Number((cursorResult.rows[0] as { seq: number }).seq)
      }

      const where = ['workspace_id = $1']
      const params: unknown[] = [query.workspaceId]
      if (query.taskId) {
        params.push(query.taskId)
        where.push(`task_id = $${params.length}`)
      }
      if (query.event) {
        params.push(query.event)
        where.push(`event_type = $${params.length}`)
      }
      if (cursorSeq !== null) {
        params.push(cursorSeq)
        where.push(`seq > $${params.length}`)
      }

      const limit = clampLimit(query.limit)
      params.push(limit + 1)
      const limitIndex = params.length

      const { rows } = await pool.query(
        `SELECT * FROM outcome_events
          WHERE ${where.join(' AND ')}
          ORDER BY seq ASC
          LIMIT $${limitIndex}`,
        params
      )

      const mapped = (rows as Record<string, unknown>[]).map(mapOutcomeRow)
      if (mapped.length > limit) {
        const items = mapped.slice(0, limit)
        return { items, nextCursor: items[items.length - 1]!.id }
      }
      return { items: mapped, nextCursor: null }
    },

    async getOutcome(eventId, workspaceId) {
      const { rows } =
        workspaceId === undefined
          ? await pool.query('SELECT * FROM outcome_events WHERE id = $1', [eventId])
          : await pool.query('SELECT * FROM outcome_events WHERE id = $1 AND workspace_id = $2', [
              eventId,
              workspaceId
            ])
      const row = rows[0] as Record<string, unknown> | undefined
      return row ? mapOutcomeRow(row) : null
    },

    async createTaskWithOutcome(input) {
      const now = new Date().toISOString()
      const id = uuidv7()
      const task = input.task
      const client = await pool.connect()

      try {
        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [task.workspaceId])

        let row: Record<string, unknown>
        try {
          const inserted = await client.query(
            `INSERT INTO nodes
               (id, type, workspace_id, project_id, module_id, key, title, body, status, version,
                created_by, updated_by, created_at, updated_at, deleted_at, dkg_ref, meta_json,
                lease_owner, lease_expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19)
             RETURNING *`,
            [
              id,
              task.type,
              task.workspaceId,
              task.projectId,
              task.moduleId ?? null,
              task.key,
              task.title ?? '',
              task.body ?? '',
              task.status,
              1,
              task.createdBy,
              task.createdBy,
              now,
              now,
              null,
              null,
              JSON.stringify(task.meta ?? {}),
              null,
              null
            ]
          )
          row = inserted.rows[0] as Record<string, unknown>
        } catch (error) {
          if (isPgUniqueViolation(error)) throw new DuplicateNodeKeyError(task.key)
          throw error
        }

        const envelope = mapNodeRow(row)

        await client.query(
          `INSERT INTO node_revisions
             (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
          [
            uuidv7(),
            id,
            1,
            JSON.stringify(envelope),
            null,
            task.createdBy,
            task.causeNodeId ?? null,
            now
          ]
        )

        await appendAuditEventPg(client, {
          workspaceId: task.workspaceId,
          type: 'node.created',
          principalId: task.createdBy,
          nodeId: id,
          payload: {
            nodeId: id,
            nodeType: task.type,
            key: task.key,
            version: 1,
            ...(typeof task.meta?.threadNodeId === 'string'
              ? { threadNodeId: task.meta.threadNodeId }
              : {})
          },
          createdAt: now
        })

        await indexSearchPg(client, envelope)

        const event = validateOutcomeInput({
          workspaceId: envelope.workspaceId,
          principalId: task.createdBy,
          event: input.buildOutcomeEvent(envelope)
        })
        const outcomeEvent = await recordOutcomePg(
          client,
          event,
          envelope.workspaceId,
          task.createdBy,
          now,
          getActiveKeyPair()
        )

        await client.query('COMMIT')
        return { task: envelope, outcomeEvent }
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw error
      } finally {
        client.release()
      }
    },

    async updateTaskWithOutcomes(input) {
      const command = input.update
      const client = await pool.connect()

      try {
        await client.query('BEGIN')
        const location = await client.query('SELECT workspace_id FROM nodes WHERE id = $1', [
          command.id
        ])
        if (!location.rows[0]) throw new NodeNotFoundError(command.id)
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          String((location.rows[0] as { workspace_id: string }).workspace_id)
        ])

        const currentResult = await client.query('SELECT * FROM nodes WHERE id = $1', [
          command.id
        ])
        const currentRow = currentResult.rows[0] as Record<string, unknown> | undefined
        if (!currentRow) throw new NodeNotFoundError(command.id)
        const current = mapNodeRow(currentRow)
        if (current.deletedAt !== null) throw new NodeDeletedError(command.id)
        if (current.version !== command.expectedVersion) {
          throw new VersionConflictError(command.id, command.expectedVersion, current.version)
        }

        const now = new Date().toISOString()
        const patch = command.patch
        const sets = ['version = $1', 'updated_by = $2', 'updated_at = $3']
        const params: unknown[] = [current.version + 1, command.authorPrincipalId, now]

        const pushSet = (columnSql: string, value: unknown): void => {
          params.push(value)
          sets.push(`${columnSql} = $${params.length}`)
        }

        if (patch.key !== undefined) pushSet('key', patch.key)
        if (patch.title !== undefined) pushSet('title', patch.title)
        if (patch.body !== undefined) pushSet('body', patch.body)
        if (patch.status !== undefined) pushSet('status', patch.status)
        if (patch.moduleId !== undefined) pushSet('module_id', patch.moduleId)
        if (patch.meta !== undefined) {
          params.push(JSON.stringify(patch.meta))
          sets.push(`meta_json = $${params.length}::jsonb`)
        }
        if (patch.dkgRef !== undefined) pushSet('dkg_ref', patch.dkgRef)
        if (
          input.releaseLeaseForPrincipalId !== undefined &&
          input.releaseLeaseForPrincipalId !== null &&
          current.leaseOwner === input.releaseLeaseForPrincipalId
        ) {
          sets.push('lease_owner = NULL', 'lease_expires_at = NULL')
        }

        params.push(command.id)
        const idParam = params.length
        params.push(command.expectedVersion)
        const versionParam = params.length

        let updatedRow: Record<string, unknown>
        try {
          const updated = await client.query(
            `UPDATE nodes
                SET ${sets.join(', ')}
              WHERE id = $${idParam} AND version = $${versionParam}
              RETURNING *`,
            params
          )
          if (!updated.rows[0]) {
            throw new VersionConflictError(command.id, command.expectedVersion, current.version)
          }
          updatedRow = updated.rows[0] as Record<string, unknown>
        } catch (error) {
          if (error instanceof VersionConflictError) throw error
          if (isPgUniqueViolation(error)) {
            throw new DuplicateNodeKeyError(patch.key ?? current.key)
          }
          throw error
        }

        const envelope = mapNodeRow(updatedRow)
        const diff = computeDiff(current, envelope)

        await client.query(
          `INSERT INTO node_revisions
             (id, node_id, version, snapshot_json, diff_json, author_principal_id, cause_node_id, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
          [
            uuidv7(),
            command.id,
            envelope.version,
            JSON.stringify(envelope),
            JSON.stringify(diff),
            command.authorPrincipalId,
            command.causeNodeId ?? null,
            now
          ]
        )

        await appendAuditEventPg(client, {
          workspaceId: envelope.workspaceId,
          type: command.eventType ?? 'node.updated',
          principalId: command.authorPrincipalId,
          nodeId: envelope.id,
          payload: { nodeId: envelope.id, version: envelope.version, changed: Object.keys(diff) },
          createdAt: now
        })

        await indexSearchPg(client, envelope)

        const outcomeEvents: OutcomeEventRecord[] = []
        for (const outcomeEventInput of input.outcomeEvents) {
          const event = validateOutcomeInput({
            workspaceId: envelope.workspaceId,
            principalId: command.authorPrincipalId,
            event: outcomeEventInput
          })
          outcomeEvents.push(
            await recordOutcomePg(
              client,
              event,
              envelope.workspaceId,
              command.authorPrincipalId,
              now,
              getActiveKeyPair()
            )
          )
        }

        await client.query('COMMIT')
        return { task: envelope, outcomeEvents }
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw error
      } finally {
        client.release()
      }
    }
  }

  return store
}

export function createOutcomeStore(
  handle: DbHandle,
  options?: { signingKey?: OutcomeSigningKeyPair; seedKey?: OutcomeSigningKeyPair }
): OutcomeStore {
  let activeKeyPair: OutcomeSigningKeyPair =
    options?.signingKey ?? options?.seedKey ?? generateOutcomeSigningKeyPair()
  const getActiveKeyPair = (): OutcomeSigningKeyPair => activeKeyPair
  const setActiveKeyPair = (pair: OutcomeSigningKeyPair): void => {
    activeKeyPair = pair
  }

  return handle.dialect === 'sqlite'
    ? createSqliteOutcomeStore(handle, getActiveKeyPair, setActiveKeyPair)
    : createPgOutcomeStore(handle, getActiveKeyPair, setActiveKeyPair)
}
