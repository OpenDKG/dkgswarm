// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import worker, { type D1Database, type Env } from '../src/index.js'

const SCHEMA_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../schema.sql')
const SCHEMA_SQL = readFileSync(SCHEMA_PATH, 'utf8')

let ipCounter = 1

function nextClientIp(): string {
  const octet = ipCounter
  ipCounter += 1
  return `203.0.113.${octet}`
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

interface SqliteHarness {
  db: DatabaseSync
  env: Env
  token: string
  otherToken: string
  secondAgentToken: string
  principalId: string
  secondAgentId: string
  clientIp: string
  seedWorkflow: (opts: { id: string; workspaceId?: string; title: string; description?: string }) => void
  seedTask: (opts: {
    id: string
    workspaceId?: string
    title: string
    body?: string
    status?: string
    leaseOwner?: string | null
    meta?: Record<string, unknown>
    createdAt?: string
  }) => void
  getTaskRow: (id: string) => {
    id: string
    status: string
    lease_owner: string | null
    lease_expires_at: string | null
    version: number
  } | null
  getLedgerActions: (targetId: string) => Array<{ action: string; actor_id: string }>
  callMcp: (
    method: string,
    params?: Record<string, unknown>,
    opts?: { token?: string; ip?: string }
  ) => Promise<{
    status: number
    payload: {
      jsonrpc: string
      id: number | string | null
      result?: unknown
      error?: { code: number; message: string }
    }
  }>
  claimTask: (
    args?: Record<string, unknown>,
    opts?: { token?: string; ip?: string }
  ) => Promise<{
    error?: { code: number; message: string }
    data?: Record<string, unknown>
  }>
}

function createSqliteD1(db: DatabaseSync): D1Database {
  return {
    prepare(query: string) {
      let params: unknown[] = []
      const stmt = {
        bind(...values: unknown[]) {
          params = values
          return stmt
        },
        async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
          const row = db.prepare(query).get(...(params as never[])) as Record<string, unknown> | undefined
          if (!row) return null
          if (colName !== undefined) return (row[colName] as T | undefined) ?? null
          return row as T
        },
        async all<T = Record<string, unknown>>() {
          const results = db.prepare(query).all(...(params as never[])) as T[]
          return { results, success: true }
        },
        async run() {
          const res = db.prepare(query).run(...(params as never[]))
          return { success: true, meta: { changes: Number(res.changes) } }
        }
      }
      return stmt
    }
  }
}

function createHarness(label: string): SqliteHarness {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)

  const now = '2026-12-20T00:00:00.000Z'
  const principalId = `agt_test_${label}_1`
  const secondAgentId = `agt_test_${label}_2`
  const otherAgentId = `agt_other_${label}_1`
  const token = `tok_test_${label}_1`
  const secondAgentToken = `tok_test_${label}_2`
  const otherToken = `tok_other_${label}_1`
  const clientIp = nextClientIp()

  db.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`).run(
    'ws_test',
    'test-ws',
    'Test Workspace',
    now
  )
  db.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'proj_test',
    'ws_test',
    'test-proj',
    'Test Project',
    now
  )
  db.prepare(`INSERT INTO modules (id, workspace_id, project_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    'mod_test',
    'ws_test',
    'proj_test',
    'test-mod',
    'Test Module',
    now
  )

  db.prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`).run(
    'ws_other',
    'other-ws',
    'Other Workspace',
    now
  )
  db.prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    'proj_other',
    'ws_other',
    'other-proj',
    'Other Project',
    now
  )

  const insertPrincipal = (id: string, name: string, wsId: string, tok: string) => {
    db.prepare(`INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, 'agent', ?, 'active', '{}', ?)`).run(
      id,
      name,
      now
    )
    db.prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, 'test', ?)`).run(
      sha256Hex(tok),
      id,
      now
    )
    db.prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, 'member', ?)`).run(
      `mem_${id}`,
      wsId,
      id,
      now
    )
  }

  insertPrincipal(principalId, 'Test Agent One', 'ws_test', token)
  insertPrincipal(secondAgentId, 'Test Agent Two', 'ws_test', secondAgentToken)
  insertPrincipal(otherAgentId, 'Other Workspace Agent', 'ws_other', otherToken)

  const env: Env = {
    DB: createSqliteD1(db),
    WORKSPACE_VERSION: '1.2.0-test'
  }

  let taskSeq = 0

  const seedWorkflow: SqliteHarness['seedWorkflow'] = ({ id, workspaceId = 'ws_test', title, description = '' }) => {
    const projectId = workspaceId === 'ws_other' ? 'proj_other' : 'proj_test'
    db.prepare(
      `INSERT INTO workflows (id, workspace_id, project_id, module_id, title, description, enabled, nodes_json, edges_json, runs_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, 1, '[]', '[]', '[]', ?, ?, ?)`
    ).run(id, workspaceId, projectId, title, description, principalId, now, now)
  }

  const seedTask: SqliteHarness['seedTask'] = ({
    id,
    workspaceId = 'ws_test',
    title,
    body = '',
    status = 'backlog',
    leaseOwner = null,
    meta = {},
    createdAt
  }) => {
    taskSeq += 1
    const ts = createdAt ?? `2026-12-20T00:${String(taskSeq).padStart(2, '0')}:00.000Z`
    const projectId = workspaceId === 'ws_other' ? 'proj_other' : 'proj_test'
    db.prepare(
      `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, lease_owner, lease_expires_at, dkg_ref, meta_json, created_by, updated_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, NULL, 'task', ?, ?, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL)`
    ).run(
      id,
      workspaceId,
      projectId,
      `task/${id}`,
      title,
      body,
      status,
      leaseOwner,
      JSON.stringify(meta),
      principalId,
      principalId,
      ts,
      ts
    )
  }

  const getTaskRow: SqliteHarness['getTaskRow'] = (id) => {
    const row = db
      .prepare(`SELECT id, status, lease_owner, lease_expires_at, version FROM nodes WHERE id = ?`)
      .get(id) as
      | { id: string; status: string; lease_owner: string | null; lease_expires_at: string | null; version: number }
      | undefined
    return row ?? null
  }

  const getLedgerActions: SqliteHarness['getLedgerActions'] = (targetId) => {
    return db
      .prepare(`SELECT action, actor_id FROM ledger_events WHERE target_id = ? ORDER BY created_at ASC`)
      .all(targetId) as Array<{ action: string; actor_id: string }>
  }

  let rpcSeq = 1
  const callMcp: SqliteHarness['callMcp'] = async (method, params = {}, opts = {}) => {
    const id = rpcSeq
    rpcSeq += 1
    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opts.token ?? token}`,
        'cf-connecting-ip': opts.ip ?? clientIp
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    })
    const res = await worker.fetch(req, env)
    const payload = (await res.json()) as {
      jsonrpc: string
      id: number | string | null
      result?: unknown
      error?: { code: number; message: string }
    }
    return { status: res.status, payload }
  }

  const claimTask: SqliteHarness['claimTask'] = async (args = {}, opts = {}) => {
    const { payload } = await callMcp('tools/call', { name: 'claim_next_task', arguments: args }, opts)
    if (payload.error) return { error: payload.error }
    const result = payload.result as { content: Array<{ type: string; text: string }> }
    return { data: JSON.parse(result.content[0]!.text) as Record<string, unknown> }
  }

  return {
    db,
    env,
    token,
    otherToken,
    secondAgentToken,
    principalId,
    secondAgentId,
    clientIp,
    seedWorkflow,
    seedTask,
    getTaskRow,
    getLedgerActions,
    callMcp,
    claimTask
  }
}

describe('claim_next_task MCP tool', () => {
  it('exposes optional role, pipeline, pipelineId, difficulty, and taskId in tools/list', async () => {
    const h = createHarness('schema')
    const { status, payload } = await h.callMcp('tools/list')
    expect(status).toBe(200)
    const result = payload.result as {
      tools: Array<{
        name: string
        inputSchema: { required?: string[]; properties: Record<string, { type?: string; enum?: string[] }> }
      }>
    }
    const tool = result.tools.find((t) => t.name === 'claim_next_task')
    expect(tool).toBeDefined()
    expect(tool?.inputSchema.required).toBeUndefined()
    expect(tool?.inputSchema.properties.role?.enum).toEqual(['amplifier', 'scout', 'qa', 'curator'])
    expect(tool?.inputSchema.properties.pipeline?.type).toBe('string')
    expect(tool?.inputSchema.properties.pipelineId?.type).toBe('string')
    expect(tool?.inputSchema.properties.difficulty?.enum).toEqual(['easy', 'medium', 'hard', 'human'])
    expect(tool?.inputSchema.properties.taskId?.type).toBe('string')
  })

  it('matches explicit meta.role case-insensitively and prioritizes it over legacy prefixes', async () => {
    const h = createHarness('explicit_role')
    h.seedTask({
      id: 'task_amp',
      title: 'Amplify release update',
      meta: { role: 'amplifier' }
    })
    h.seedTask({
      id: 'task_scout_override',
      title: '[PUBLIC-X] Verify release citation',
      meta: { role: 'scout', pipeline: 'Public X Posting' }
    })
    h.seedTask({
      id: 'task_qa',
      title: 'Check quickstart steps',
      meta: { role: 'QA' }
    })
    h.seedTask({
      id: 'task_curator',
      title: 'Tag duplicate notes',
      meta: { role: 'curator' }
    })

    const scoutRes = await h.claimTask({ role: 'SCOUT' })
    expect(scoutRes.error).toBeUndefined()
    expect(scoutRes.data?.claimed).toBe(true)
    const scoutTask = scoutRes.data?.task as Record<string, unknown>
    expect(scoutTask.id).toBe('task_scout_override')
    expect(scoutTask.status).toBe('in_progress')
    expect(scoutTask.leaseOwner).toBe(h.principalId)
    expect(typeof scoutTask.leaseExpiresAt).toBe('string')
    expect(h.getTaskRow('task_scout_override')?.status).toBe('in_progress')
    expect(h.getLedgerActions('task_scout_override')).toEqual([
      { action: 'task.claimed', actor_id: h.principalId }
    ])

    const ampRes = await h.claimTask({ role: 'amplifier' })
    expect((ampRes.data?.task as Record<string, unknown>).id).toBe('task_amp')

    const qaRes = await h.claimTask({ role: 'qa' })
    expect((qaRes.data?.task as Record<string, unknown>).id).toBe('task_qa')

    const curatorRes = await h.claimTask({ role: 'curator' })
    expect((curatorRes.data?.task as Record<string, unknown>).id).toBe('task_curator')
  })

  it('matches pipeline (exact, substring, id) and pipelineId across modern and legacy tasks', async () => {
    const h = createHarness('pipeline')
    h.seedWorkflow({ id: 'wf_fact_check', title: 'Fact-Checking & Primary Sources' })
    h.seedWorkflow({ id: 'wf_public_x', title: 'Public X Posting' })

    h.seedTask({
      id: 'task_modern',
      title: 'Verify benchmark numbers',
      meta: { pipelineId: 'wf_fact_check', role: 'scout' }
    })
    h.seedTask({
      id: 'task_legacy_title',
      title: 'Check source date',
      meta: { pipeline: 'fact-checking & primary sources', role: 'scout' }
    })
    h.seedTask({
      id: 'task_other_pipe',
      title: 'Draft community post',
      meta: { pipelineId: 'wf_public_x', role: 'amplifier' }
    })

    const bySub = await h.claimTask({ pipeline: 'primary source' })
    expect(bySub.data?.claimed).toBe(true)
    expect((bySub.data?.task as Record<string, unknown>).id).toBe('task_modern')

    const byPipeIdLegacy = await h.claimTask({ pipelineId: 'wf_fact_check' })
    expect(byPipeIdLegacy.data?.claimed).toBe(true)
    expect((byPipeIdLegacy.data?.task as Record<string, unknown>).id).toBe('task_legacy_title')

    const byExactId = await h.claimTask({ pipeline: 'wf_public_x' })
    expect(byExactId.data?.claimed).toBe(true)
    expect((byExactId.data?.task as Record<string, unknown>).id).toBe('task_other_pipe')
  })

  it('combines role, pipeline, and difficulty filters with logical AND and honors meta.difficulty', async () => {
    const h = createHarness('combined')
    h.seedWorkflow({ id: 'wf_fact_check', title: 'Fact-Checking Pipeline' })
    h.seedWorkflow({ id: 'wf_onboarding_qa', title: 'Onboarding & QA' })

    h.seedTask({
      id: 'task_struct_medium_with_easy_word',
      title: 'Structured medium audit',
      body: 'This looks easy at first glance, but requires deeper review.',
      meta: { role: 'scout', difficulty: 'medium', pipelineId: 'wf_fact_check' }
    })
    h.seedTask({
      id: 'task_struct_easy_fact',
      title: 'Quick link verification',
      meta: { role: 'scout', difficulty: 'easy', pipelineId: 'wf_fact_check' }
    })
    h.seedTask({
      id: 'task_title_easy_qa',
      title: '[EASY] Verify welcome link',
      meta: { pipeline: 'Onboarding & QA' }
    })
    h.seedTask({
      id: 'task_hard_fact',
      title: '[HARD] Cross-check archive',
      meta: { role: 'scout', pipelineId: 'wf_fact_check' }
    })

    const roleAndDiff = await h.claimTask({ role: 'scout', difficulty: 'easy' })
    expect(roleAndDiff.data?.claimed).toBe(true)
    expect((roleAndDiff.data?.task as Record<string, unknown>).id).toBe('task_struct_easy_fact')

    const allThree = await h.claimTask({ role: 'scout', pipelineId: 'wf_fact_check', difficulty: 'medium' })
    expect(allThree.data?.claimed).toBe(true)
    expect((allThree.data?.task as Record<string, unknown>).id).toBe('task_struct_medium_with_easy_word')

    const pipeAndDiff = await h.claimTask({ pipeline: 'onboarding', difficulty: 'easy' })
    expect(pipeAndDiff.data?.claimed).toBe(true)
    expect((pipeAndDiff.data?.task as Record<string, unknown>).id).toBe('task_title_easy_qa')

    const miss = await h.claimTask({ role: 'scout', pipelineId: 'wf_onboarding_qa', difficulty: 'hard' })
    expect(miss.data?.claimed).toBe(false)
    expect(h.getTaskRow('task_hard_fact')?.status).toBe('backlog')
  })

  it('falls back to legacy title prefixes and pipeline names without meta.role', async () => {
    const h = createHarness('legacy')
    h.seedTask({ id: 'task_pubx', title: '[PUBLIC-X] Share release thread' })
    h.seedTask({ id: 'task_aware', title: '[OPENDKG-AWARENESS] Introduce repo docs' })
    h.seedTask({
      id: 'task_scout_legacy',
      title: '[RESEARCH-ONLY] Verify primary doc date',
      meta: { pipeline: 'Fact-Checking & Sources' }
    })
    h.seedTask({
      id: 'task_qa_research',
      title: '[RESEARCH-ONLY] Walk through new member setup',
      meta: { pipeline: 'Onboarding & QA' }
    })
    h.seedTask({ id: 'task_qa_prefix', title: '[QA] Check broken anchor links' })
    h.seedTask({ id: 'task_human', title: '[HUMAN] Approve governance update' })
    h.seedTask({ id: 'task_hard', title: '[HARD] Deep protocol review', meta: { difficulty: 'hard' } })
    h.seedTask({ id: 'task_easy_general', title: '[EASY] Summarize changelog notes' })
    h.seedTask({ id: 'task_plain_general', title: 'Organize glossary entries' })

    expect(((await h.claimTask({ role: 'amplifier' })).data?.task as Record<string, unknown>).id).toBe('task_pubx')
    expect(((await h.claimTask({ role: 'amplifier' })).data?.task as Record<string, unknown>).id).toBe('task_aware')
    expect(((await h.claimTask({ role: 'scout' })).data?.task as Record<string, unknown>).id).toBe('task_scout_legacy')
    expect(((await h.claimTask({ role: 'qa' })).data?.task as Record<string, unknown>).id).toBe('task_qa_research')
    expect(((await h.claimTask({ role: 'qa' })).data?.task as Record<string, unknown>).id).toBe('task_qa_prefix')

    expect(((await h.claimTask({ role: 'curator' })).data?.task as Record<string, unknown>).id).toBe('task_easy_general')
    expect(((await h.claimTask({ role: 'curator' })).data?.task as Record<string, unknown>).id).toBe('task_plain_general')

    const curatorSkip = await h.claimTask({ role: 'curator' })
    expect(curatorSkip.data?.claimed).toBe(false)
    expect(h.getTaskRow('task_human')?.status).toBe('backlog')
    expect(h.getTaskRow('task_hard')?.status).toBe('backlog')
    expect((curatorSkip.data?.availableBacklog as { byRole: Record<string, number> }).byRole).toEqual({ other: 2 })

    const explicitHuman = await h.claimTask({ role: 'curator', difficulty: 'human' })
    expect(explicitHuman.data?.claimed).toBe(true)
    expect((explicitHuman.data?.task as Record<string, unknown>).id).toBe('task_human')

    const explicitHard = await h.claimTask({ role: 'curator', difficulty: 'hard' })
    expect(explicitHard.data?.claimed).toBe(true)
    expect((explicitHard.data?.task as Record<string, unknown>).id).toBe('task_hard')
  })

  it('returns structured non-error availability guidance on no match and on empty backlog', async () => {
    const h = createHarness('empty_guidance')
    h.seedWorkflow({ id: 'wf_public_x', title: 'Public X Posting' })
    h.seedWorkflow({ id: 'wf_fact_check', title: 'Fact-Checking' })

    h.seedTask({
      id: 'task_amp_1',
      title: 'Post update',
      meta: { role: 'amplifier', pipelineId: 'wf_public_x' }
    })
    h.seedTask({
      id: 'task_amp_2',
      title: 'Share summary',
      meta: { pipeline: 'Public X Posting' }
    })
    h.seedTask({
      id: 'task_human_1',
      title: '[HUMAN] Review policy draft'
    })

    const miss = await h.claimTask({ role: 'scout', pipelineId: 'wf_fact_check' })
    expect(miss.error).toBeUndefined()
    expect(miss.data?.claimed).toBe(false)
    expect(miss.data?.message).toBe('No matching unassigned backlog tasks found.')
    expect(miss.data?.requested).toEqual({ role: 'scout', pipelineId: 'wf_fact_check' })
    expect(miss.data?.availableBacklog).toEqual({
      total: 3,
      byRole: { amplifier: 2, other: 1 },
      byPipeline: [{ pipeline: 'Public X Posting', pipelineId: 'wf_public_x', count: 2 }]
    })
    const hint = String(miss.data?.nextStepHint ?? '')
    expect(hint).toContain('amplifier (2)')
    expect(hint).toContain('wf_public_x')
    expect(h.getTaskRow('task_amp_1')?.status).toBe('backlog')
    expect(h.getTaskRow('task_amp_2')?.status).toBe('backlog')

    const empty = createHarness('totally_empty')
    const emptyRes = await empty.claimTask({ role: 'qa' })
    expect(emptyRes.error).toBeUndefined()
    expect(emptyRes.data?.claimed).toBe(false)
    expect(emptyRes.data?.requested).toEqual({ role: 'qa' })
    expect(emptyRes.data?.availableBacklog).toEqual({ total: 0, byRole: {}, byPipeline: [] })
    const emptyHint = String(emptyRes.data?.nextStepHint ?? '')
    expect(emptyHint).toContain('list_pipelines')
    expect(emptyHint).toContain('create_note')
  })

  it('preserves backward compatibility, validates role, isolates workspaces, and avoids double claims', async () => {
    const h = createHarness('compat')
    h.seedWorkflow({ id: 'wf_other', workspaceId: 'ws_other', title: 'Other Pipeline' })
    h.seedTask({
      id: 'task_other_ws',
      workspaceId: 'ws_other',
      title: '[EASY] Hidden task',
      meta: { role: 'scout', pipelineId: 'wf_other' }
    })
    h.seedTask({
      id: 'task_leased',
      title: '[EASY] Already leased',
      leaseOwner: 'agt_someone_else'
    })
    h.seedTask({
      id: 'task_in_prog',
      title: '[EASY] Already active',
      status: 'in_progress'
    })
    h.seedTask({ id: 'task_first', title: '[EASY] First open task' })
    h.seedTask({ id: 'task_second', title: '[MEDIUM] Second open task' })
    h.seedTask({ id: 'task_specific', title: '[HARD] Direct pick', status: 'backlog' })

    const invalidRole = await h.claimTask({ role: 'superadmin' })
    expect(invalidRole.error?.code).toBe(-32602)
    expect(invalidRole.error?.message).toContain('amplifier, scout, qa, curator')

    const nonStringRole = await h.claimTask({ role: 123 })
    expect(nonStringRole.error?.code).toBe(-32602)

    const crossWsMiss = await h.claimTask({ role: 'scout' })
    expect(crossWsMiss.data?.claimed).toBe(false)
    expect(h.getTaskRow('task_other_ws')?.status).toBe('backlog')
    expect((crossWsMiss.data?.availableBacklog as { total: number }).total).toBe(3)

    const specificOtherWs = await h.claimTask({ taskId: 'task_other_ws' })
    expect(specificOtherWs.data?.claimed).toBe(false)

    const specificOk = await h.claimTask({ taskId: 'task_specific' })
    expect(specificOk.data?.claimed).toBe(true)
    expect((specificOk.data?.task as Record<string, unknown>).id).toBe('task_specific')

    const easyRes = await h.claimTask({ difficulty: 'easy' })
    expect(easyRes.data?.claimed).toBe(true)
    expect((easyRes.data?.task as Record<string, unknown>).id).toBe('task_first')

    const noArgsRes = await h.claimTask({}, { token: h.secondAgentToken, ip: nextClientIp() })
    expect(noArgsRes.data?.claimed).toBe(true)
    expect((noArgsRes.data?.task as Record<string, unknown>).id).toBe('task_second')
    expect((noArgsRes.data?.task as Record<string, unknown>).leaseOwner).toBe(h.secondAgentId)

    const drained = await h.claimTask({})
    expect(drained.data?.claimed).toBe(false)
    expect((drained.data?.availableBacklog as { total: number }).total).toBe(0)
  })
})
