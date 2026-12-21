// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import worker, { type D1Database, type D1PreparedStatement, type Env } from '../src/index'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCHEMA_SQL = readFileSync(resolve(__dirname, '../schema.sql'), 'utf8')

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function createSqliteD1(db: DatabaseSync): D1Database {
  const normalize = (v: unknown): string | number | null | bigint | Uint8Array => {
    if (v === undefined || v === null) return null
    if (typeof v === 'boolean') return v ? 1 : 0
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || v instanceof Uint8Array) {
      return v
    }
    return String(v)
  }

  return {
    prepare(query: string): D1PreparedStatement {
      let params: unknown[] = []
      const stmt: D1PreparedStatement = {
        bind(...values: unknown[]) {
          params = values
          return stmt
        },
        async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
          const row = db.prepare(query).get(...params.map(normalize)) as Record<string, unknown> | undefined
          if (!row) return null
          if (colName !== undefined) return (row[colName] as T) ?? null
          return row as T
        },
        async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }> {
          const results = db.prepare(query).all(...params.map(normalize)) as T[]
          return { results, success: true }
        },
        async run(): Promise<{ success: boolean; meta?: { changes?: number } }> {
          const info = db.prepare(query).run(...params.map(normalize))
          return { success: true, meta: { changes: Number(info.changes ?? 0) } }
        }
      }
      return stmt
    }
  }
}

interface TestCtx {
  db: DatabaseSync
  env: Env
  tokens: {
    owner: string
    member: string
    agent: string
    outsider: string
  }
}

function seedContext(): TestCtx {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  const now = '2026-12-20T00:00:00.000Z'

  db.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`).run(
    'ws-test',
    'test-ws',
    'Test Workspace',
    now
  )
  db.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`).run(
    'ws-other',
    'other-ws',
    'Other Workspace',
    now
  )
  db.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'proj-test',
    'ws-test',
    'main',
    'Main Project',
    now
  )
  db.prepare(`INSERT INTO modules (id, workspace_id, project_id, slug, name, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'mod-test',
    'ws-test',
    'proj-test',
    'core',
    'Core',
    '',
    now
  )

  const principals: Array<[string, string, string]> = [
    ['prn-owner', 'human', 'Owner'],
    ['prn-member', 'human', 'Member'],
    ['prn-agent', 'agent', 'WorkerAgent'],
    ['prn-outsider', 'human', 'Outsider']
  ]
  for (const [id, kind, name] of principals) {
    db.prepare(`INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, ?, ?, 'active', '{}', ?)`).run(
      id,
      kind,
      name,
      now
    )
  }

  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'mem-owner',
    'ws-test',
    'prn-owner',
    'owner',
    now
  )
  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'mem-member',
    'ws-test',
    'prn-member',
    'member',
    now
  )
  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'mem-agent',
    'ws-test',
    'prn-agent',
    'member',
    now
  )
  db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'mem-outsider',
    'ws-other',
    'prn-outsider',
    'owner',
    now
  )

  const tokens = {
    owner: 'tok_owner_test',
    member: 'tok_member_test',
    agent: 'tok_agent_test',
    outsider: 'tok_outsider_test'
  }
  const tokenRows: Array<[string, string]> = [
    [tokens.owner, 'prn-owner'],
    [tokens.member, 'prn-member'],
    [tokens.agent, 'prn-agent'],
    [tokens.outsider, 'prn-outsider']
  ]
  for (const [raw, prnId] of tokenRows) {
    db.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, 'test', ?)`).run(
      sha256(raw),
      prnId,
      now
    )
  }

  const env: Env = { DB: createSqliteD1(db) }
  return { db, env, tokens }
}

function insertNode(
  db: DatabaseSync,
  row: {
    id: string
    workspaceId?: string
    type: string
    title: string
    body?: string
    status: string
    meta?: Record<string, unknown>
    createdBy?: string
    updatedAt?: string
  }
): void {
  const ts = row.updatedAt ?? '2026-12-20T01:00:00.000Z'
  db.prepare(
    `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, 'proj-test', 'mod-test', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.workspaceId ?? 'ws-test',
    row.type,
    `${row.type}/${row.id}`,
    row.title,
    row.body ?? '',
    row.status,
    JSON.stringify(row.meta ?? {}),
    row.createdBy ?? 'prn-agent',
    row.createdBy ?? 'prn-agent',
    ts,
    ts
  )
}

async function callMcp(env: Env, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await worker.fetch(
    new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    }),
    env
  )
  return { status: res.status, json: (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } } }
}

function parseMcpTextJson(rpc: { result?: Record<string, unknown> }): Record<string, unknown> {
  const content = rpc.result?.content as Array<{ type: string; text: string }>
  return JSON.parse(content[0]!.text) as Record<string, unknown>
}

describe('cf-worker inbox filtering, review tiers, and handoff lifecycle', () => {
  let ctx: TestCtx

  beforeEach(() => {
    ctx = seedContext()
  })

  it('excludes resolved handoffs by default, supports includeResolved and reviewTier, and enforces workspace access', async () => {
    insertNode(ctx.db, { id: 'h-sent', type: 'handoff', title: 'Direct request', status: 'sent', meta: { toPrincipalId: 'prn-owner' } })
    insertNode(ctx.db, { id: 'h-pending-human', type: 'handoff', title: 'Human Review: Deploy gate', status: 'pending', meta: { relatedTaskId: 't1', fromAgent: 'WorkerAgent', reviewTier: 'human', humanRequired: true } })
    insertNode(ctx.db, { id: 'h-pending-auto', type: 'handoff', title: 'Agent Review: Routine QA', status: 'pending', meta: { relatedTaskId: 't2', fromAgent: 'WorkerAgent', reviewTier: 'auto' } })
    insertNode(ctx.db, { id: 'h-legacy-auto', type: 'handoff', title: 'Human Review: Legacy QA', status: 'pending', meta: { relatedTaskId: 't3', fromAgent: 'WorkerAgent' } })
    insertNode(ctx.db, { id: 'h-direct-with-task', type: 'handoff', title: 'Direct ping with task ref', status: 'pending', meta: { toPrincipalId: 'prn-owner', relatedTaskId: 't4', fromAgent: 'WorkerAgent' } })
    insertNode(ctx.db, { id: 'h-approved', type: 'handoff', title: 'Approved item', status: 'approved' })
    insertNode(ctx.db, { id: 'h-dismissed', type: 'handoff', title: 'Dismissed item', status: 'dismissed' })
    insertNode(ctx.db, { id: 'h-done', type: 'handoff', title: 'Done item', status: 'done' })
    insertNode(ctx.db, { id: 'h-closed', type: 'handoff', title: 'Closed item', status: 'closed' })

    const defaultRes = await worker.fetch(
      new Request('https://example.test/api/v1/inbox?workspaceId=ws-test', {
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(defaultRes.status).toBe(200)
    const defaultIds = ((await defaultRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()
    expect(defaultIds).toEqual(['h-direct-with-task', 'h-legacy-auto', 'h-pending-auto', 'h-pending-human', 'h-sent'])

    for (const q of ['1', 'true']) {
      const incRes = await worker.fetch(
        new Request(`https://example.test/api/v1/inbox?workspaceId=ws-test&includeResolved=${q}`, {
          headers: { authorization: `Bearer ${ctx.tokens.owner}` }
        }),
        ctx.env
      )
      expect(incRes.status).toBe(200)
      const incIds = ((await incRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()
      expect(incIds).toEqual([
        'h-approved',
        'h-closed',
        'h-direct-with-task',
        'h-dismissed',
        'h-done',
        'h-legacy-auto',
        'h-pending-auto',
        'h-pending-human',
        'h-sent'
      ])
    }

    const humanRes = await worker.fetch(
      new Request('https://example.test/api/v1/inbox?workspaceId=ws-test&reviewTier=human', {
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    const humanIds = ((await humanRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()
    expect(humanIds).toEqual(['h-direct-with-task', 'h-pending-human', 'h-sent'])

    const autoRes = await worker.fetch(
      new Request('https://example.test/api/v1/inbox?workspaceId=ws-test&reviewTier=auto', {
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    const autoIds = ((await autoRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()
    expect(autoIds).toEqual(['h-legacy-auto', 'h-pending-auto'])

    const allRes = await worker.fetch(
      new Request('https://example.test/api/v1/inbox?workspaceId=ws-test&reviewTier=all', {
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(((await allRes.json()) as { items: Array<{ id: string }> }).items).toHaveLength(5)

    const outsiderRes = await worker.fetch(
      new Request('https://example.test/api/v1/inbox?workspaceId=ws-test', {
        headers: { authorization: `Bearer ${ctx.tokens.outsider}` }
      }),
      ctx.env
    )
    expect(outsiderRes.status).toBe(403)
  })

  it('classifies submit_for_human_review as Agent Review by default and Human Review when explicitly flagged', async () => {
    const toolsList = await callMcp(ctx.env, ctx.tokens.agent, 'tools/list')
    const tools = (toolsList.json.result?.tools as Array<{ name: string; inputSchema: { required: string[]; properties: Record<string, unknown> } }>) ?? []
    const submitTool = tools.find((t) => t.name === 'submit_for_human_review')
    expect(submitTool?.inputSchema.required).toEqual(['taskId', 'summary'])
    expect(submitTool?.inputSchema.properties.humanReview).toEqual(expect.objectContaining({ type: 'boolean' }))

    const cases: Array<{
      taskId: string
      title: string
      body?: string
      taskMeta?: Record<string, unknown>
      summary: string
      humanReview?: boolean
      expectedTier: 'auto' | 'human'
      expectedPrefix: string
    }> = [
      { taskId: 'task-auto', title: 'Routine check', summary: 'All checks passed', expectedTier: 'auto', expectedPrefix: 'Agent Review: Routine check' },
      { taskId: 'task-tag-title', title: '[HUMAN] Approve copy', summary: 'Ready for review', expectedTier: 'human', expectedPrefix: 'Human Review: [HUMAN] Approve copy' },
      { taskId: 'task-tag-body', title: 'Config update', body: 'Status: [BLOCKED_HUMAN] awaiting confirmation', summary: 'Blocked', expectedTier: 'human', expectedPrefix: 'Human Review: Config update' },
      { taskId: 'task-tag-summary', title: 'Docs refresh', summary: '[HUMAN] Needs owner sign-off', expectedTier: 'human', expectedPrefix: 'Human Review: Docs refresh' },
      { taskId: 'task-meta', title: 'Release note', taskMeta: { humanRequired: true }, summary: 'Drafted', expectedTier: 'human', expectedPrefix: 'Human Review: Release note' },
      { taskId: 'task-arg', title: 'Final review', summary: 'Ready', humanReview: true, expectedTier: 'human', expectedPrefix: 'Human Review: Final review' }
    ]

    for (const tc of cases) {
      insertNode(ctx.db, {
        id: tc.taskId,
        type: 'task',
        title: tc.title,
        body: tc.body,
        status: 'in_progress',
        meta: tc.taskMeta
      })
      const args: Record<string, unknown> = { taskId: tc.taskId, summary: tc.summary }
      if (tc.humanReview !== undefined) args.humanReview = tc.humanReview

      const rpc = await callMcp(ctx.env, ctx.tokens.agent, 'tools/call', {
        name: 'submit_for_human_review',
        arguments: args
      })
      expect(rpc.status).toBe(200)
      const payload = parseMcpTextJson(rpc.json)
      expect(payload).toMatchObject({
        ok: true,
        taskId: tc.taskId,
        status: 'awaiting_review',
        reviewTier: tc.expectedTier
      })
      expect(typeof payload.handoffId).toBe('string')

      const row = ctx.db.prepare(`SELECT title, status, meta_json FROM nodes WHERE id = ?`).get(String(payload.handoffId)) as {
        title: string
        status: string
        meta_json: string
      }
      expect(row.title).toBe(tc.expectedPrefix)
      expect(row.status).toBe('pending')
      const meta = JSON.parse(row.meta_json) as Record<string, unknown>
      expect(meta.reviewTier).toBe(tc.expectedTier)
      expect(meta.relatedTaskId).toBe(tc.taskId)
      expect(meta.fromAgent).toBe('WorkerAgent')
      if (tc.expectedTier === 'human') {
        expect(meta.humanRequired).toBe(true)
      } else {
        expect(meta.humanRequired).toBeUndefined()
      }
    }
  })

  it('acknowledges and closes handoffs safely with workspace checks and removes closed items from default inbox', async () => {
    insertNode(ctx.db, { id: 'h-1', type: 'handoff', title: 'Review task', status: 'pending', meta: { toPrincipalId: 'prn-owner' } })
    insertNode(ctx.db, { id: 't-not-handoff', type: 'task', title: 'Not a handoff', status: 'backlog' })

    const badAction = await worker.fetch(
      new Request('https://example.test/api/v1/handoffs/h-1/bogus', {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(badAction.status).toBe(400)

    const notFound = await worker.fetch(
      new Request('https://example.test/api/v1/handoffs/t-not-handoff/close', {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(notFound.status).toBe(404)

    const crossWs = await worker.fetch(
      new Request('https://example.test/api/v1/handoffs/h-1/close', {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.tokens.outsider}` }
      }),
      ctx.env
    )
    expect(crossWs.status).toBe(403)

    const ackRes = await worker.fetch(
      new Request('https://example.test/api/v1/handoffs/h-1/ack', {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(ackRes.status).toBe(200)
    expect(((await ackRes.json()) as { status: string }).status).toBe('acknowledged')

    const closeRes = await worker.fetch(
      new Request('https://example.test/api/v1/handoffs/h-1/close', {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.tokens.owner}` }
      }),
      ctx.env
    )
    expect(closeRes.status).toBe(200)
    expect(((await closeRes.json()) as { status: string }).status).toBe('closed')

    const defaultInbox = (await (
      await worker.fetch(
        new Request('https://example.test/api/v1/inbox?workspaceId=ws-test', {
          headers: { authorization: `Bearer ${ctx.tokens.owner}` }
        }),
        ctx.env
      )
    ).json()) as { items: Array<{ id: string }> }
    expect(defaultInbox.items).toHaveLength(0)
  })

  it('preserves resolve_handoff backward compatibility and hides resolved items from default inbox', async () => {
    for (const status of ['approved', 'dismissed', 'done'] as const) {
      const id = `h-${status}`
      insertNode(ctx.db, { id, type: 'handoff', title: `Item ${status}`, status: 'pending' })
      const rpc = await callMcp(ctx.env, ctx.tokens.owner, 'tools/call', {
        name: 'resolve_handoff',
        arguments: { handoffId: id, status, note: `Marked ${status}` }
      })
      expect(rpc.status).toBe(200)
      expect(parseMcpTextJson(rpc.json)).toEqual({
        ok: true,
        handoffId: id,
        status,
        version: 2
      })
    }

    const defaultInbox = (await (
      await worker.fetch(
        new Request('https://example.test/api/v1/inbox?workspaceId=ws-test', {
          headers: { authorization: `Bearer ${ctx.tokens.owner}` }
        }),
        ctx.env
      )
    ).json()) as { items: Array<{ id: string }> }
    expect(defaultInbox.items).toHaveLength(0)

    const resolvedInbox = (await (
      await worker.fetch(
        new Request('https://example.test/api/v1/inbox?workspaceId=ws-test&includeResolved=1', {
          headers: { authorization: `Bearer ${ctx.tokens.owner}` }
        }),
        ctx.env
      )
    ).json()) as { items: Array<{ id: string }> }
    expect(resolvedInbox.items.map((i) => i.id).sort()).toEqual(['h-approved', 'h-dismissed', 'h-done'])
  })
})
