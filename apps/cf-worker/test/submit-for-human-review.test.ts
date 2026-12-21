// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import worker, { type D1Database, type D1PreparedStatement, type Env } from '../src/index.js'

interface NodeRow {
  id: string
  workspace_id: string
  project_id: string
  module_id: string | null
  type: string
  key: string
  title: string
  body: string
  status: string
  version: number
  meta_json: string
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
  deleted_at: string | null
}

interface RevisionRow {
  id: string
  node_id: string
  workspace_id: string
  version: number
  title: string
  body: string
  status: string
  meta_json: string
  actor_id: string
  created_at: string
}

interface LedgerRow {
  id: string
  action: string
  target_type: string
  target_id: string
  summary: string
  meta_json: string
}

interface RpcResponse<T = unknown> {
  jsonrpc: string
  id: number | string | null
  result?: T
  error?: { code: number; message: string }
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>
}

interface ToolsListResult {
  tools: Array<{
    name: string
    inputSchema: {
      type: string
      required?: string[]
      properties?: Record<string, unknown>
    }
  }>
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function createSqliteD1(hooks?: {
  beforeRun?: (db: DatabaseSync, query: string, params: unknown[]) => void
}): { db: DatabaseSync; d1: D1Database } {
  const db = new DatabaseSync(':memory:')
  const schemaPath = resolve(dirname(fileURLToPath(import.meta.url)), '../schema.sql')
  db.exec(readFileSync(schemaPath, 'utf8'))

  const d1: D1Database = {
    prepare(query: string): D1PreparedStatement {
      let params: unknown[] = []
      const stmt: D1PreparedStatement = {
        bind(...values: unknown[]) {
          params = values
          return stmt
        },
        async first<T>() {
          const row = db.prepare(query).get(...(params as never[]))
          return (row as T | undefined) ?? null
        },
        async all<T>() {
          const results = db.prepare(query).all(...(params as never[])) as T[]
          return { results, success: true }
        },
        async run() {
          hooks?.beforeRun?.(db, query, params)
          const res = db.prepare(query).run(...(params as never[]))
          return { success: true, meta: { changes: Number(res.changes) } }
        }
      }
      return stmt
    }
  }

  return { db, d1 }
}

let testCounter = 0

function setupFixture(hooks?: {
  beforeRun?: (db: DatabaseSync, query: string, params: unknown[]) => void
}) {
  testCounter += 1
  const suffix = String(testCounter)
  const { db, d1 } = createSqliteD1(hooks)
  const env: Env = { DB: d1 }
  const now = '2026-01-10T00:00:00.000Z'

  const wsId = `ws_test_${suffix}`
  const projId = `proj_test_${suffix}`
  const modId = `mod_test_${suffix}`
  const agentId = `agt_test_${suffix}`
  const adminId = `adm_test_${suffix}`
  const agentToken = `tok_agent_${suffix}`
  const adminToken = `tok_admin_${suffix}`
  const agentIp = `198.51.100.${(testCounter * 2) % 250}`
  const adminIp = `198.51.100.${(testCounter * 2 + 1) % 250}`

  db.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`).run(
    wsId,
    `workspace-${suffix}`,
    `Test Workspace ${suffix}`,
    now
  )
  db.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    projId,
    wsId,
    'main',
    'Main Project',
    now
  )
  db.prepare(`INSERT INTO modules (id, workspace_id, project_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    modId,
    wsId,
    projId,
    'core',
    'Core Module',
    now
  )

  db.prepare(`INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'agent', ?, 'active', '{}', ?)`).run(
    agentId,
    `Worker Agent ${suffix}`,
    now
  )
  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'member', ?)`).run(
    `mem_agt_${suffix}`,
    wsId,
    agentId,
    now
  )
  db.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, 'test-agent', ?)`).run(
    sha256Hex(agentToken),
    agentId,
    now
  )

  db.prepare(`INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'human', ?, 'active', '{}', ?)`).run(
    adminId,
    `Supervisor ${suffix}`,
    now
  )
  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'admin', ?)`).run(
    `mem_adm_${suffix}`,
    wsId,
    adminId,
    now
  )
  db.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, 'test-admin', ?)`).run(
    sha256Hex(adminToken),
    adminId,
    now
  )

  const insertNode = (node: {
    id: string
    workspaceId?: string
    projectId?: string
    moduleId?: string | null
    type: string
    key?: string
    title: string
    body?: string
    status?: string
    version?: number
    metaJson?: string
    createdBy?: string
    updatedBy?: string
    createdAt?: string
    updatedAt?: string
    deletedAt?: string | null
  }) => {
    db.prepare(
      `INSERT INTO nodes
       (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      node.id,
      node.workspaceId ?? wsId,
      node.projectId ?? projId,
      node.moduleId === undefined ? modId : node.moduleId,
      node.type,
      node.key ?? `${node.type}/${node.id}`,
      node.title,
      node.body ?? '',
      node.status ?? (node.type === 'task' ? 'in_progress' : 'pending'),
      node.version ?? 1,
      node.metaJson ?? '{}',
      node.createdBy ?? agentId,
      node.updatedBy ?? agentId,
      node.createdAt ?? now,
      node.updatedAt ?? now,
      node.deletedAt ?? null
    )
  }

  let rpcId = 0
  const callMcp = async <T = unknown>(
    method: string,
    params: Record<string, unknown>,
    opts?: { token?: string; ip?: string }
  ): Promise<RpcResponse<T>> => {
    rpcId += 1
    const res = await worker.fetch(
      new Request('https://example.test/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${opts?.token ?? agentToken}`,
          'cf-connecting-ip': opts?.ip ?? agentIp
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params })
      }),
      env
    )
    expect(res.status).toBe(200)
    return (await res.json()) as RpcResponse<T>
  }

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    opts?: { token?: string; ip?: string }
  ) => {
    const rpc = await callMcp<ToolCallResult>('tools/call', { name, arguments: args }, opts)
    const parsed = rpc.result?.content?.[0]?.text
      ? (JSON.parse(rpc.result.content[0].text) as Record<string, unknown>)
      : null
    return { rpc, parsed }
  }

  const pendingHandoffsForTask = (taskId: string, targetWsId = wsId): NodeRow[] =>
    db
      .prepare(
        `SELECT * FROM nodes
         WHERE workspace_id = ?
           AND type = 'handoff'
           AND status = 'pending'
           AND deleted_at IS NULL
           AND CASE WHEN json_valid(meta_json) = 1 THEN json_extract(meta_json, '$.relatedTaskId') END = ?
         ORDER BY updated_at DESC, created_at DESC, id DESC`
      )
      .all(targetWsId, taskId) as unknown as NodeRow[]

  return {
    db,
    env,
    wsId,
    projId,
    modId,
    agentId,
    adminId,
    agentName: `Worker Agent ${suffix}`,
    agentToken,
    adminToken,
    adminIp,
    now,
    insertNode,
    callMcp,
    callTool,
    pendingHandoffsForTask
  }
}

describe('submit_for_human_review MCP tool', () => {
  it('creates a single pending handoff on first submission and preserves response contract', async () => {
    const ctx = setupFixture()
    ctx.insertNode({
      id: 'tsk_first',
      type: 'task',
      title: 'Draft release notes',
      body: 'Initial scope',
      status: 'in_progress'
    })

    const { rpc, parsed } = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_first',
      summary: 'Draft completed',
      artifacts: 'https://example.test/draft-1'
    })

    expect(rpc.error).toBeUndefined()
    expect(parsed).toMatchObject({
      ok: true,
      taskId: 'tsk_first',
      status: 'awaiting_review'
    })
    const handoffId = String(parsed?.handoffId)
    expect(handoffId).toMatch(/^hnd_/)

    const task = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('tsk_first') as unknown as NodeRow
    expect(task.status).toBe('awaiting_review')
    expect(task.version).toBe(2)
    expect(task.body).toContain('Initial scope')
    expect(task.body).toContain('Draft completed')
    expect(task.body).toContain('https://example.test/draft-1')

    const pending = ctx.pendingHandoffsForTask('tsk_first')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe(handoffId)
    expect(pending[0]!.title).toBe('Human Review: Draft release notes')
    expect(pending[0]!.body).toBe('Draft completed\n\nhttps://example.test/draft-1')
    expect(pending[0]!.version).toBe(1)
    expect(JSON.parse(pending[0]!.meta_json)).toEqual({
      relatedTaskId: 'tsk_first',
      fromAgent: ctx.agentName,
      submissionCount: 1
    })

    const ledger = ctx.db
      .prepare(`SELECT * FROM ledger_events WHERE workspace_id = ? AND target_id = ?`)
      .all(ctx.wsId, 'tsk_first') as unknown as LedgerRow[]
    expect(ledger).toHaveLength(1)
    expect(ledger[0]!.action).toBe('task.submitted_for_review')
    expect(JSON.parse(ledger[0]!.meta_json)).toEqual({ handoffId, updatedExisting: false })
  })

  it('updates the existing pending handoff in place on repeated submissions and snapshots prior revisions without duplicates', async () => {
    const ctx = setupFixture()
    ctx.insertNode({
      id: 'tsk_repeat',
      type: 'task',
      title: 'Publish summary',
      body: 'Task brief',
      status: 'in_progress'
    })

    const first = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_repeat',
      summary: 'Intermediate submission',
      artifacts: 'https://example.test/v1'
    })
    const firstHandoffId = String(first.parsed?.handoffId)

    const second = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_repeat',
      summary: 'Final submission',
      artifacts: 'https://example.test/v2'
    })
    expect(second.rpc.error).toBeUndefined()
    expect(second.parsed).toEqual({
      ok: true,
      taskId: 'tsk_repeat',
      status: 'awaiting_review',
      handoffId: firstHandoffId
    })

    const pendingAfterSecond = ctx.pendingHandoffsForTask('tsk_repeat')
    expect(pendingAfterSecond).toHaveLength(1)
    expect(pendingAfterSecond[0]!.id).toBe(firstHandoffId)
    expect(pendingAfterSecond[0]!.version).toBe(2)
    expect(pendingAfterSecond[0]!.body).toBe('Final submission\n\nhttps://example.test/v2')
    const secondMeta = JSON.parse(pendingAfterSecond[0]!.meta_json) as Record<string, unknown>
    expect(secondMeta.relatedTaskId).toBe('tsk_repeat')
    expect(secondMeta.fromAgent).toBe(ctx.agentName)
    expect(secondMeta.submissionCount).toBe(2)
    expect(typeof secondMeta.lastSubmittedAt).toBe('string')
    expect(secondMeta.lastSubmittedBy).toBe(ctx.agentName)

    const task = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('tsk_repeat') as unknown as NodeRow
    expect(task.body).toContain('Intermediate submission')
    expect(task.body).toContain('Final submission')

    const revsAfterSecond = ctx.db
      .prepare(`SELECT * FROM node_revisions WHERE node_id = ? ORDER BY version ASC`)
      .all(firstHandoffId) as unknown as RevisionRow[]
    expect(revsAfterSecond).toHaveLength(1)
    expect(revsAfterSecond[0]!.version).toBe(1)
    expect(revsAfterSecond[0]!.body).toBe('Intermediate submission\n\nhttps://example.test/v1')

    const third = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_repeat',
      summary: 'Final polished submission'
    })
    expect(third.parsed?.handoffId).toBe(firstHandoffId)

    const pendingAfterThird = ctx.pendingHandoffsForTask('tsk_repeat')
    expect(pendingAfterThird).toHaveLength(1)
    expect(pendingAfterThird[0]!.version).toBe(3)
    expect(pendingAfterThird[0]!.body).toBe('Final polished submission')
    expect((JSON.parse(pendingAfterThird[0]!.meta_json) as Record<string, unknown>).submissionCount).toBe(3)

    const revsAfterThird = ctx.db
      .prepare(`SELECT * FROM node_revisions WHERE node_id = ? ORDER BY version ASC`)
      .all(firstHandoffId) as unknown as RevisionRow[]
    expect(revsAfterThird.map((r) => r.version)).toEqual([1, 2])
    expect(revsAfterThird[1]!.body).toBe('Final submission\n\nhttps://example.test/v2')

    // Pre-existing revision row for the current version must not be duplicated on update.
    ctx.db
      .prepare(
        `INSERT INTO node_revisions (id, node_id, workspace_id, version, title, body, status, meta_json, actor_id, created_at)
         VALUES (?, ?, ?, 3, ?, ?, 'pending', '{}', ?, ?)`
      )
      .run('rev_preexisting_v3', firstHandoffId, ctx.wsId, 'Existing v3', 'Existing snapshot', ctx.agentId, ctx.now)

    await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_repeat',
      summary: 'Fourth submission'
    })
    const v3Revs = ctx.db
      .prepare(`SELECT * FROM node_revisions WHERE node_id = ? AND version = 3`)
      .all(firstHandoffId) as unknown as RevisionRow[]
    expect(v3Revs).toHaveLength(1)
    expect(v3Revs[0]!.id).toBe('rev_preexisting_v3')
  })

  it('self-heals legacy pending duplicates, tolerates non-numeric submissionCount, and skips concurrently resolved duplicates', async () => {
    const ctx = setupFixture()
    ctx.insertNode({
      id: 'tsk_legacy',
      type: 'task',
      title: 'Legacy duplicated task',
      status: 'awaiting_review'
    })
    ctx.insertNode({
      id: 'hnd_older',
      type: 'handoff',
      title: 'Human Review: Legacy duplicated task',
      body: 'Old duplicate',
      status: 'pending',
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_legacy', fromAgent: 'Old Agent' }),
      createdAt: '2026-01-10T01:00:00.000Z',
      updatedAt: '2026-01-10T01:00:00.000Z'
    })
    ctx.insertNode({
      id: 'hnd_newest',
      type: 'handoff',
      title: 'Human Review: Legacy duplicated task',
      body: 'Newest duplicate',
      status: 'pending',
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_legacy', submissionCount: 'not-a-number' }),
      createdAt: '2026-01-10T02:00:00.000Z',
      updatedAt: '2026-01-10T02:00:00.000Z'
    })

    const res = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_legacy',
      summary: 'Consolidated submission'
    })
    expect(res.rpc.error).toBeUndefined()
    expect(res.parsed?.handoffId).toBe('hnd_newest')

    const pending = ctx.pendingHandoffsForTask('tsk_legacy')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe('hnd_newest')
    expect(pending[0]!.body).toBe('Consolidated submission')
    expect((JSON.parse(pending[0]!.meta_json) as Record<string, unknown>).submissionCount).toBe(2)

    const older = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('hnd_older') as unknown as NodeRow
    expect(older.status).toBe('dismissed')
    expect((JSON.parse(older.meta_json) as Record<string, unknown>).supersededByHandoffId).toBe('hnd_newest')

    const ledger = ctx.db
      .prepare(`SELECT * FROM ledger_events WHERE workspace_id = ? AND target_id = ?`)
      .all(ctx.wsId, 'tsk_legacy') as unknown as LedgerRow[]
    expect(JSON.parse(ledger[0]!.meta_json)).toEqual({
      handoffId: 'hnd_newest',
      updatedExisting: true,
      supersededHandoffIds: ['hnd_older']
    })

    // Also verify a duplicate concurrently resolved before dismissal is not overwritten or reported as superseded.
    const raceCtx = setupFixture({
      beforeRun(db, query, params) {
        if (query.includes("SET status = 'dismissed'") && params[3] === 'hnd_dup_raced') {
          db.prepare(`UPDATE nodes SET status = 'approved' WHERE id = 'hnd_dup_raced'`).run()
        }
      }
    })
    raceCtx.insertNode({
      id: 'tsk_dup_race',
      type: 'task',
      title: 'Raced duplicate task',
      status: 'awaiting_review'
    })
    raceCtx.insertNode({
      id: 'hnd_dup_raced',
      type: 'handoff',
      title: 'Human Review: Raced duplicate task',
      status: 'pending',
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_dup_race' }),
      createdAt: '2026-01-10T01:00:00.000Z',
      updatedAt: '2026-01-10T01:00:00.000Z'
    })
    raceCtx.insertNode({
      id: 'hnd_dup_primary',
      type: 'handoff',
      title: 'Human Review: Raced duplicate task',
      status: 'pending',
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_dup_race' }),
      createdAt: '2026-01-10T02:00:00.000Z',
      updatedAt: '2026-01-10T02:00:00.000Z'
    })

    const raceRes = await raceCtx.callTool('submit_for_human_review', {
      taskId: 'tsk_dup_race',
      summary: 'Updated while duplicate resolved'
    })
    expect(raceRes.rpc.error).toBeUndefined()
    expect(raceRes.parsed?.handoffId).toBe('hnd_dup_primary')

    const racedDup = raceCtx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('hnd_dup_raced') as unknown as NodeRow
    expect(racedDup.status).toBe('approved')
    const raceLedger = raceCtx.db
      .prepare(`SELECT * FROM ledger_events WHERE workspace_id = ? AND target_id = ?`)
      .all(raceCtx.wsId, 'tsk_dup_race') as unknown as LedgerRow[]
    expect(JSON.parse(raceLedger[0]!.meta_json)).toEqual({
      handoffId: 'hnd_dup_primary',
      updatedExisting: true
    })
  })

  it('creates a fresh pending handoff after prior handoff is resolved as approved, dismissed, or done', async () => {
    const ctx = setupFixture()
    const statuses: Array<'approved' | 'dismissed' | 'done'> = ['approved', 'dismissed', 'done']

    for (const terminalStatus of statuses) {
      const taskId = `tsk_after_${terminalStatus}`
      ctx.insertNode({
        id: taskId,
        type: 'task',
        title: `Task resolved ${terminalStatus}`,
        status: 'in_progress'
      })

      const first = await ctx.callTool('submit_for_human_review', {
        taskId,
        summary: `Submission 1 (${terminalStatus})`
      })
      const firstId = String(first.parsed?.handoffId)

      const resolved = await ctx.callTool(
        'resolve_handoff',
        { handoffId: firstId, status: terminalStatus, note: 'Reviewed' },
        { token: ctx.adminToken, ip: ctx.adminIp }
      )
      expect(resolved.rpc.error).toBeUndefined()
      expect(resolved.parsed?.status).toBe(terminalStatus)

      const second = await ctx.callTool('submit_for_human_review', {
        taskId,
        summary: `Submission 2 (${terminalStatus})`
      })
      const secondId = String(second.parsed?.handoffId)

      expect(second.rpc.error).toBeUndefined()
      expect(secondId).not.toBe(firstId)

      const oldRow = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(firstId) as unknown as NodeRow
      expect(oldRow.status).toBe(terminalStatus)

      const pending = ctx.pendingHandoffsForTask(taskId)
      expect(pending).toHaveLength(1)
      expect(pending[0]!.id).toBe(secondId)
      expect(pending[0]!.version).toBe(1)
      expect(JSON.parse(pending[0]!.meta_json)).toEqual({
        relatedTaskId: taskId,
        fromAgent: ctx.agentName,
        submissionCount: 1
      })
    }
  })

  it('rejects non-task nodes with -32602 without mutating them, and returns -32004 for missing, deleted, or cross-workspace tasks', async () => {
    const ctx = setupFixture()
    const nonTaskTypes = ['page', 'note', 'handoff', 'decision'] as const

    for (const type of nonTaskTypes) {
      const id = `non_task_${type}`
      ctx.insertNode({
        id,
        type,
        title: `Sample ${type}`,
        body: `Original ${type} body`,
        status: 'active'
      })

      const { rpc } = await ctx.callTool('submit_for_human_review', {
        taskId: id,
        summary: 'Should be rejected'
      })

      expect(rpc.error?.code).toBe(-32602)
      expect(rpc.error?.message).toContain(`"${type}"`)

      const after = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as unknown as NodeRow
      expect(after.status).toBe('active')
      expect(after.body).toBe(`Original ${type} body`)
      expect(after.version).toBe(1)
      expect(ctx.pendingHandoffsForTask(id)).toHaveLength(0)
    }

    ctx.insertNode({
      id: 'tsk_deleted',
      type: 'task',
      title: 'Deleted task',
      deletedAt: ctx.now
    })
    ctx.insertNode({
      id: 'tsk_other_ws',
      workspaceId: 'ws_other',
      projectId: 'proj_other',
      type: 'task',
      title: 'Other workspace task'
    })

    for (const badId of ['tsk_missing', 'tsk_deleted', 'tsk_other_ws']) {
      const { rpc } = await ctx.callTool('submit_for_human_review', {
        taskId: badId,
        summary: 'Should not find'
      })
      expect(rpc.error?.code).toBe(-32004)
    }
  })

  it('ignores malformed and non-object meta_json on unrelated pending handoffs without SQLite JSON errors', async () => {
    const ctx = setupFixture()
    ctx.insertNode({
      id: 'tsk_json_safe',
      type: 'task',
      title: 'JSON safety task',
      status: 'in_progress'
    })
    ctx.insertNode({
      id: 'hnd_bad_json',
      type: 'handoff',
      title: 'Corrupt JSON handoff',
      status: 'pending',
      metaJson: '{not-valid-json'
    })
    ctx.insertNode({
      id: 'hnd_empty_json',
      type: 'handoff',
      title: 'Empty JSON handoff',
      status: 'pending',
      metaJson: ''
    })
    ctx.insertNode({
      id: 'hnd_array_json',
      type: 'handoff',
      title: 'Array JSON handoff',
      status: 'pending',
      metaJson: '[1,2]'
    })

    const { rpc, parsed } = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_json_safe',
      summary: 'Submitted cleanly'
    })
    expect(rpc.error).toBeUndefined()
    expect(parsed?.ok).toBe(true)

    const pending = ctx.pendingHandoffsForTask('tsk_json_safe')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe(parsed?.handoffId)
  })

  it('isolates pending handoffs by workspace and preserves the MCP tools/list inputSchema', async () => {
    const ctx = setupFixture()
    ctx.insertNode({
      id: 'tsk_iso',
      type: 'task',
      title: 'Isolated task',
      status: 'in_progress'
    })
    ctx.insertNode({
      id: 'hnd_other_ws',
      workspaceId: 'ws_other',
      projectId: 'proj_other',
      type: 'handoff',
      title: 'Other workspace handoff',
      body: 'Do not touch',
      status: 'pending',
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_iso' })
    })

    const { rpc, parsed } = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_iso',
      summary: 'Workspace A deliverable'
    })
    expect(rpc.error).toBeUndefined()
    expect(parsed?.handoffId).not.toBe('hnd_other_ws')

    const otherWsRow = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('hnd_other_ws') as unknown as NodeRow
    expect(otherWsRow.body).toBe('Do not touch')
    expect(otherWsRow.version).toBe(1)
    expect(otherWsRow.status).toBe('pending')

    const listRpc = await ctx.callMcp<ToolsListResult>('tools/list', {})
    const tool = listRpc.result?.tools.find((t) => t.name === 'submit_for_human_review')
    expect(tool).toBeDefined()
    expect(tool?.inputSchema.required).toEqual(['taskId', 'summary'])
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(['artifacts', 'summary', 'taskId'])
  })

  it('falls back to inserting a fresh pending handoff without orphan revisions when primary update hits changes === 0', async () => {
    const ctx = setupFixture({
      beforeRun(db, query, params) {
        if (query.includes('SET title = ?, body = ?, meta_json = ?') && params[5] === 'hnd_race_primary') {
          db.prepare(`UPDATE nodes SET status = 'approved' WHERE id = 'hnd_race_primary'`).run()
        }
      }
    })
    ctx.insertNode({
      id: 'tsk_race',
      type: 'task',
      title: 'Concurrent resolution task',
      status: 'awaiting_review'
    })
    ctx.insertNode({
      id: 'hnd_race_primary',
      type: 'handoff',
      title: 'Human Review: Concurrent resolution task',
      body: 'Original pending deliverable',
      status: 'pending',
      version: 1,
      metaJson: JSON.stringify({ relatedTaskId: 'tsk_race', submissionCount: 1 })
    })

    const { rpc, parsed } = await ctx.callTool('submit_for_human_review', {
      taskId: 'tsk_race',
      summary: 'New deliverable after concurrent approval'
    })
    expect(rpc.error).toBeUndefined()
    const newHandoffId = String(parsed?.handoffId)
    expect(newHandoffId).not.toBe('hnd_race_primary')

    const oldPrimary = ctx.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get('hnd_race_primary') as unknown as NodeRow
    expect(oldPrimary.status).toBe('approved')
    expect(oldPrimary.body).toBe('Original pending deliverable')
    expect(oldPrimary.version).toBe(1)

    const orphanRevs = ctx.db
      .prepare(`SELECT * FROM node_revisions WHERE node_id = ?`)
      .all('hnd_race_primary') as unknown as RevisionRow[]
    expect(orphanRevs).toHaveLength(0)

    const pending = ctx.pendingHandoffsForTask('tsk_race')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe(newHandoffId)
    expect(pending[0]!.body).toBe('New deliverable after concurrent approval')

    const ledger = ctx.db
      .prepare(`SELECT * FROM ledger_events WHERE workspace_id = ? AND target_id = ?`)
      .all(ctx.wsId, 'tsk_race') as unknown as LedgerRow[]
    expect(JSON.parse(ledger[0]!.meta_json)).toEqual({
      handoffId: newHandoffId,
      updatedExisting: false
    })
  })
})
