// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import worker, { type D1Database, type D1PreparedStatement, type Env } from '../src/index.js'
import {
  DEFAULT_CANONICAL_JOIN_URL,
  DEFAULT_CANONICAL_MCP_URL,
  DEFAULT_POLICY_V24_SHA256,
  DEFAULT_SWARM_POLICY_V24
} from '../src/swarm-policy.js'

const SCHEMA_SQL = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const TEST_PUBLIC_INVITE_TOKEN = 'inv_test_public_invite_token'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256')
    .update(verifier)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function createMemoryD1(): D1Database {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)

  const makeStmt = (sql: string, boundValues: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values)
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const row = db.prepare(sql).get(...(boundValues as never[])) as Record<string, unknown> | undefined
      if (!row) return null
      if (colName !== undefined) return (row[colName] as T) ?? null
      return row as T
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(sql).all(...(boundValues as never[])) as T[]
      return { results, success: true }
    },
    async run() {
      const info = db.prepare(sql).run(...(boundValues as never[]))
      return { success: true, meta: { changes: Number(info.changes) } }
    }
  })

  return {
    prepare(query: string) {
      return makeStmt(query)
    }
  }
}

interface SeededFixture {
  env: Env
  workspaceId: string
  projectId: string
  moduleId: string
  actors: {
    owner: { id: string; token: string }
    admin: { id: string; token: string }
    adminAuthor: { id: string; token: string }
    worker: { id: string; token: string }
    viewer: { id: string; token: string }
  }
}

async function createSeededFixture(overrides: Partial<Env> = {}): Promise<SeededFixture> {
  const db = createMemoryD1()
  const now = '2026-12-25T12:00:00.000Z'
  const workspaceId = 'ws_test_swarm'
  const projectId = 'prj_test_swarm'
  const moduleId = 'mod_test_swarm'

  await db
    .prepare(`INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)`)
    .bind(workspaceId, 'test-swarm', 'Test Swarm', now)
    .run()
  await db
    .prepare(`INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(projectId, workspaceId, 'community', 'Community', now)
    .run()
  await db
    .prepare(`INSERT INTO modules (id, workspace_id, project_id, slug, name, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(moduleId, workspaceId, projectId, 'general', 'General', '', now)
    .run()
  await db
    .prepare(
      `INSERT INTO invitations (id, workspace_id, role, label, token_hash, created_by, expires_at, created_at)
       VALUES (?, ?, 'member', 'public-test', ?, 'usr_owner', '2099-01-01T00:00:00.000Z', ?)`
    )
    .bind('inv_row_test', workspaceId, sha256(TEST_PUBLIC_INVITE_TOKEN), now)
    .run()
  await db
    .prepare(
      `INSERT INTO workflows (id, workspace_id, project_id, module_id, title, description, enabled, nodes_json, edges_json, runs_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, '[]', '[]', '[]', 'usr_owner', ?, ?)`
    )
    .bind('wf_test_1', workspaceId, projectId, moduleId, 'Editorial Pipeline', '[TIER:easy|AGENTS:Community Agent|HITL:yes] Public editorial review flow.', now, now)
    .run()

  const runSuffix = Math.random().toString(36).slice(2, 8)
  const addActor = async (
    key: string,
    kind: 'human' | 'agent',
    name: string,
    role: 'owner' | 'admin' | 'member' | 'viewer'
  ) => {
    const id = `${key}_${runSuffix}`
    const token = `tok_test_${key}_${runSuffix}`
    await db
      .prepare(`INSERT INTO principals (id, kind, name, status, meta_json, created_at) VALUES (?, ?, ?, 'active', '{}', ?)`)
      .bind(id, kind, name, now)
      .run()
    await db
      .prepare(`INSERT INTO memberships (id, workspace_id, principal_id, role, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(`mem_${id}`, workspaceId, id, role, now)
      .run()
    await db
      .prepare(`INSERT INTO tokens (token_hash, principal_id, label, created_at) VALUES (?, ?, ?, ?)`)
      .bind(sha256(token), id, `test:${key}`, now)
      .run()
    return { id, token }
  }

  const actors = {
    owner: await addActor('usr_owner', 'human', 'Owner Reviewer', 'owner'),
    admin: await addActor('agt_admin_reviewer', 'agent', 'Admin Reviewer', 'admin'),
    adminAuthor: await addActor('agt_admin_author', 'agent', 'Admin Author', 'admin'),
    worker: await addActor('agt_worker_1', 'agent', 'Worker Agent', 'member'),
    viewer: await addActor('agt_viewer_1', 'agent', 'Viewer Agent', 'viewer')
  }

  const env: Env = {
    DB: db,
    WORKSPACE_VERSION: '1.2.0',
    PUBLIC_OAUTH_INVITE_TOKEN: TEST_PUBLIC_INVITE_TOKEN,
    PUBLIC_INVITE_URL: 'https://opendkg.org/dkgswarm/join',
    CANONICAL_MCP_URL: DEFAULT_CANONICAL_MCP_URL,
    ...overrides
  }

  return { env, workspaceId, projectId, moduleId, actors }
}

interface McpRpcResponse {
  jsonrpc: string
  id: number
  result?: {
    content?: Array<{ type: string; text: string }>
    tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  }
  error?: { code: number; message: string }
}

async function callMcp(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown>,
  url = 'https://www.dkgswarm.com/mcp'
): Promise<{ status: number; rpc: McpRpcResponse; data: Record<string, unknown> | null }> {
  const res = await worker.fetch(
    new Request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-forwarded-host': 'www.dkgswarm.com',
        'cf-connecting-ip': '198.51.100.10'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    }),
    env
  )
  const rpc = (await res.json()) as McpRpcResponse
  const text = rpc.result?.content?.[0]?.text
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : null
  return { status: res.status, rpc, data }
}

async function callRest(
  env: Env,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  opts: { baseUrl?: string; forwardedHost?: string; ip?: string } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'cf-connecting-ip': opts.ip ?? '198.51.100.20'
  }
  if (opts.forwardedHost) headers['x-forwarded-host'] = opts.forwardedHost
  const res = await worker.fetch(
    new Request(`${opts.baseUrl ?? 'https://www.dkgswarm.com'}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    }),
    env
  )
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

describe('Policy v24', () => {
  it('serves v24 with exact SHA-256, Editorial Playbook rules, antiBotReview schema, and zero workers.dev URLs', async () => {
    const fx = await createSeededFixture()
    expect(DEFAULT_POLICY_V24_SHA256).toBe(sha256(JSON.stringify(DEFAULT_SWARM_POLICY_V24)))

    const fresh = await callMcp(fx.env, fx.actors.worker.token, 'get_swarm_policy', {})
    expect(fresh.rpc.error).toBeUndefined()
    expect(fresh.data?.changed).toBe(true)
    expect(fresh.data?.version).toBe(24)
    expect(fresh.data?.sha256).toBe(DEFAULT_POLICY_V24_SHA256)

    const policy = fresh.data?.policy as Record<string, unknown>
    expect(policy.version).toBe(24)
    expect(policy.mcpEndpoint).toBe(DEFAULT_CANONICAL_MCP_URL)
    expect(policy.workspaceInviteUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(JSON.stringify(policy)).not.toContain('workers.dev')
    expect(JSON.stringify(policy)).not.toMatch(/inv_[A-Za-z0-9_-]+/)

    const playbook = policy.editorialPlaybook as {
      hardBans: string[]
      xLeadPostLinkFree: boolean
      visualLivePublicSurfaceMinPct: number
      visualLivePublicSurfaceTargetPct: number
    }
    expect(playbook.hardBans).toEqual(
      expect.arrayContaining([
        'open_or_unmerged_prs',
        'changelog_nitpicks',
        'synthetic_kpi_cards',
        'signed_in_workspace_screenshots',
        'pr_diff_screenshots'
      ])
    )
    expect(playbook.xLeadPostLinkFree).toBe(true)
    expect(playbook.visualLivePublicSurfaceMinPct).toBe(60)
    expect(playbook.visualLivePublicSurfaceTargetPct).toBe(80)

    const reviewSchema = policy.antiBotReview as {
      field: string
      allowedValues: string[]
      allowedReviewerRoles: string[]
      forbidSelfApproval: boolean
    }
    expect(reviewSchema.field).toBe('meta.antiBotReview')
    expect(reviewSchema.allowedValues).toEqual(['PASS', 'NEEDS_REVISION'])
    expect(reviewSchema.allowedReviewerRoles).toEqual(['owner', 'admin'])
    expect(reviewSchema.forbidSelfApproval).toBe(true)

    const fromV23 = await callMcp(fx.env, fx.actors.worker.token, 'get_swarm_policy', { knownVersion: 23 })
    expect(fromV23.data?.changed).toBe(true)
    expect(fromV23.data?.version).toBe(24)

    const fromV24 = await callMcp(fx.env, fx.actors.worker.token, 'get_swarm_policy', { knownVersion: 24 })
    expect(fromV24.data?.changed).toBe(false)
    expect(fromV24.data?.version).toBe(24)
    expect(fromV24.data?.sha256).toBe(DEFAULT_POLICY_V24_SHA256)
    expect(fromV24.data?.policy).toBeUndefined()

    // tools/list advertises v24 and antiBotReview parameter
    const toolsRes = await worker.fetch(
      new Request('https://www.dkgswarm.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fx.actors.worker.token}`,
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.11'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      }),
      fx.env
    )
    const toolsRpc = (await toolsRes.json()) as McpRpcResponse
    const policyTool = toolsRpc.result?.tools?.find((t) => t.name === 'get_swarm_policy')
    expect(policyTool?.description).toContain('v24')
    const resolveTool = toolsRpc.result?.tools?.find((t) => t.name === 'resolve_handoff')
    expect((resolveTool?.inputSchema.properties as Record<string, unknown>).antiBotReview).toBeDefined()
  })

  it('hashes SWARM_POLICY_JSON overrides canonically via JSON.stringify(parsed)', async () => {
    const customPolicy = {
      kind: 'swarm-coordination-policy',
      version: 25,
      contextGraphId: 'trac-marketing'
    }
    const prettyJson = JSON.stringify(customPolicy, null, 2)
    const fx = await createSeededFixture({ SWARM_POLICY_JSON: prettyJson })
    const res = await callMcp(fx.env, fx.actors.worker.token, 'get_swarm_policy', {})
    expect(res.data?.version).toBe(25)
    expect(res.data?.sha256).toBe(sha256(JSON.stringify(customPolicy)))
  })
})

describe('meta.antiBotReview RBAC and anti-self-approval', () => {
  it('(a) allows owner or admin task creator to PASS a deliverable submitted by a different agent', async () => {
    const fx = await createSeededFixture()

    // Owner creates task brief -> worker submits deliverable -> owner approves task & handoff
    const ownerTask = await callMcp(fx.env, fx.actors.owner.token, 'create_task', {
      title: 'Public launch recap',
      body: 'Draft a public summary.'
    })
    const ownerTaskId = String(ownerTask.data?.id)

    const submit = await callMcp(fx.env, fx.actors.worker.token, 'submit_for_human_review', {
      taskId: ownerTaskId,
      summary: 'Draft ready for independent review.',
      artifacts: 'https://opendkg.org/dkgswarm/'
    })
    const handoffId = String(submit.data?.handoffId)
    expect(submit.rpc.error).toBeUndefined()

    const passTask = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
      nodeId: ownerTaskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(passTask.rpc.error).toBeUndefined()
    const taskMeta = passTask.data?.meta as Record<string, unknown>
    expect(taskMeta.antiBotReview).toBe('PASS')
    expect(taskMeta.antiBotReviewedBy).toBe(fx.actors.owner.id)
    expect(taskMeta.submittedBy).toBe(fx.actors.worker.id)
    expect(typeof taskMeta.antiBotReviewedAt).toBe('string')

    const passHandoff = await callMcp(fx.env, fx.actors.owner.token, 'resolve_handoff', {
      handoffId,
      status: 'approved',
      antiBotReview: 'PASS',
      note: 'Independent review passed.'
    })
    expect(passHandoff.rpc.error).toBeUndefined()
    expect(passHandoff.data?.status).toBe('approved')
    expect((passHandoff.data?.meta as Record<string, unknown>).antiBotReview).toBe('PASS')

    // Linked task status stays awaiting_review (resolve_handoff does not alter it)
    const afterTask = await callMcp(fx.env, fx.actors.owner.token, 'get_node', { nodeId: ownerTaskId })
    expect(afterTask.data?.status).toBe('awaiting_review')

    // Admin creates task brief -> worker submits deliverable -> admin approves
    const adminTask = await callMcp(fx.env, fx.actors.admin.token, 'create_task', {
      title: 'Docs summary brief',
      body: 'Summarize verified release notes.'
    })
    const adminTaskId = String(adminTask.data?.id)
    const adminSubmit = await callMcp(fx.env, fx.actors.worker.token, 'submit_for_human_review', {
      taskId: adminTaskId,
      summary: 'Completed draft.'
    })
    const adminPass = await callMcp(fx.env, fx.actors.admin.token, 'update_node', {
      nodeId: adminTaskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(adminPass.rpc.error).toBeUndefined()
    expect((adminPass.data?.meta as Record<string, unknown>).antiBotReview).toBe('PASS')
    const adminResolve = await callMcp(fx.env, fx.actors.admin.token, 'resolve_handoff', {
      handoffId: String(adminSubmit.data?.handoffId),
      status: 'approved',
      antiBotReview: 'PASS'
    })
    expect(adminResolve.rpc.error).toBeUndefined()
  })

  it('(b) blocks any agent (including admin) from approving its own deliverable via MCP or REST', async () => {
    const fx = await createSeededFixture()

    // Owner creates task -> adminAuthor submits deliverable -> adminAuthor tries to self-approve
    const created = await callMcp(fx.env, fx.actors.owner.token, 'create_task', {
      title: 'Community post draft',
      body: 'Prepare a link-free lead post.'
    })
    const taskId = String(created.data?.id)
    const submitted = await callMcp(fx.env, fx.actors.adminAuthor.token, 'submit_for_human_review', {
      taskId,
      summary: 'Submitted by adminAuthor.'
    })
    const handoffId = String(submitted.data?.handoffId)

    const selfPassNode = await callMcp(fx.env, fx.actors.adminAuthor.token, 'update_node', {
      nodeId: taskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(selfPassNode.rpc.error?.code).toBe(-32003)

    const selfApproveHandoffWithVerdict = await callMcp(fx.env, fx.actors.adminAuthor.token, 'resolve_handoff', {
      handoffId,
      status: 'approved',
      antiBotReview: 'PASS'
    })
    expect(selfApproveHandoffWithVerdict.rpc.error?.code).toBe(-32003)

    const selfApproveHandoffPlain = await callMcp(fx.env, fx.actors.adminAuthor.token, 'resolve_handoff', {
      handoffId,
      status: 'approved'
    })
    expect(selfApproveHandoffPlain.rpc.error?.code).toBe(-32003)

    const selfPassRest = await callRest(fx.env, fx.actors.adminAuthor.token, 'PATCH', `/api/v1/nodes/${taskId}`, {
      meta: { antiBotReview: 'PASS' }
    })
    expect(selfPassRest.status).toBe(403)

    // Legacy task without meta.submittedBy (only linked handoff created_by === adminAuthor)
    const legacyTaskId = 'task_legacy_handoff_only'
    const now = '2026-12-25T12:00:00.000Z'
    await fx.env.DB.prepare(
      `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'task', 'task/legacy', 'Legacy task', 'body', 'awaiting_review', 1, '{}', ?, ?, ?, ?)`
    )
      .bind(legacyTaskId, fx.workspaceId, fx.projectId, fx.moduleId, fx.actors.owner.id, fx.actors.owner.id, now, now)
      .run()
    await fx.env.DB.prepare(
      `INSERT INTO nodes (id, workspace_id, project_id, module_id, type, key, title, body, status, version, meta_json, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'handoff', 'handoff/legacy', 'Legacy handoff', 'body', 'pending', 1, ?, ?, ?, ?, ?)`
    )
      .bind(
        'hnd_legacy_only',
        fx.workspaceId,
        fx.projectId,
        fx.moduleId,
        JSON.stringify({ relatedTaskId: legacyTaskId }),
        fx.actors.adminAuthor.id,
        fx.actors.adminAuthor.id,
        now,
        now
      )
      .run()

    const legacySelfPass = await callMcp(fx.env, fx.actors.adminAuthor.token, 'update_node', {
      nodeId: legacyTaskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(legacySelfPass.rpc.error?.code).toBe(-32003)

    // Distinct owner reviewer CAN approve adminAuthor's deliverable
    const ownerPass = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
      nodeId: legacyTaskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(ownerPass.rpc.error).toBeUndefined()
  })

  it('(c) blocks solo self-approval when no distinct deliverable submitter exists (and blocks spoofing)', async () => {
    const fx = await createSeededFixture()

    const ownerTask = await callMcp(fx.env, fx.actors.owner.token, 'create_task', {
      title: 'Unclaimed solo task',
      body: 'No deliverable submitted yet.'
    })
    const ownerTaskId = String(ownerTask.data?.id)

    const soloMcp = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
      nodeId: ownerTaskId,
      meta: { antiBotReview: 'PASS' }
    })
    expect(soloMcp.rpc.error?.code).toBe(-32003)

    const soloSpoof = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
      nodeId: ownerTaskId,
      meta: { submittedBy: 'agt_spoofed', antiBotReview: 'PASS' }
    })
    expect(soloSpoof.rpc.error?.code).toBe(-32003)

    const soloRestPatch = await callRest(fx.env, fx.actors.owner.token, 'PATCH', `/api/v1/nodes/${ownerTaskId}`, {
      meta: { antiBotReview: 'PASS' }
    })
    expect(soloRestPatch.status).toBe(403)

    const soloRestCreate = await callRest(fx.env, fx.actors.owner.token, 'POST', '/api/v1/tasks', {
      title: 'Born approved',
      meta: { antiBotReview: 'PASS' }
    })
    expect(soloRestCreate.status).toBe(403)

    const adminTask = await callMcp(fx.env, fx.actors.admin.token, 'create_task', {
      title: 'Admin solo task',
      body: 'No deliverable submitted yet.'
    })
    const adminSolo = await callMcp(fx.env, fx.actors.admin.token, 'update_node', {
      nodeId: String(adminTask.data?.id),
      meta: { antiBotReview: 'PASS' }
    })
    expect(adminSolo.rpc.error?.code).toBe(-32003)
  })

  it('(d) blocks member and viewer from writing PASS or NEEDS_REVISION across MCP and REST', async () => {
    const fx = await createSeededFixture()
    const created = await callMcp(fx.env, fx.actors.owner.token, 'create_task', {
      title: 'RBAC target task',
      body: 'Test role boundaries.'
    })
    const taskId = String(created.data?.id)
    const submitted = await callMcp(fx.env, fx.actors.adminAuthor.token, 'submit_for_human_review', {
      taskId,
      summary: 'Deliverable from adminAuthor.'
    })
    const handoffId = String(submitted.data?.handoffId)

    for (const actor of [fx.actors.worker, fx.actors.viewer]) {
      for (const verdict of ['PASS', 'NEEDS_REVISION'] as const) {
        const mcpNode = await callMcp(fx.env, actor.token, 'update_node', {
          nodeId: taskId,
          meta: { antiBotReview: verdict }
        })
        expect(mcpNode.rpc.error?.code).toBe(-32003)

        const mcpHandoff = await callMcp(fx.env, actor.token, 'resolve_handoff', {
          handoffId,
          status: 'done',
          antiBotReview: verdict
        })
        expect(mcpHandoff.rpc.error?.code).toBe(-32003)

        const restPatch = await callRest(fx.env, actor.token, 'PATCH', `/api/v1/nodes/${taskId}`, {
          meta: { antiBotReview: verdict }
        })
        expect(restPatch.status).toBe(403)

        const restCreate = await callRest(fx.env, actor.token, 'POST', '/api/v1/tasks', {
          title: 'Unauthorized verdict on create',
          meta: { antiBotReview: verdict }
        })
        expect(restCreate.status).toBe(403)
      }
    }
  })

  it('(e) allows owner and admin to write NEEDS_REVISION, validates enum, and preserves non-antiBotReview meta updates', async () => {
    const fx = await createSeededFixture()
    const created = await callMcp(fx.env, fx.actors.owner.token, 'create_task', {
      title: 'Editorial task',
      body: 'Review cycle.'
    })
    const taskId = String(created.data?.id)

    const ownerRevise = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
      nodeId: taskId,
      meta: { antiBotReview: 'NEEDS_REVISION' }
    })
    expect(ownerRevise.rpc.error).toBeUndefined()
    expect((ownerRevise.data?.meta as Record<string, unknown>).antiBotReview).toBe('NEEDS_REVISION')
    expect((ownerRevise.data?.meta as Record<string, unknown>).antiBotReviewedBy).toBe(fx.actors.owner.id)

    const adminReviseRest = await callRest(fx.env, fx.actors.admin.token, 'PATCH', `/api/v1/nodes/${taskId}`, {
      meta: { antiBotReview: 'NEEDS_REVISION' }
    })
    expect(adminReviseRest.status).toBe(200)
    expect((adminReviseRest.json.meta as Record<string, unknown>).antiBotReviewedBy).toBe(fx.actors.admin.id)

    const submitted = await callMcp(fx.env, fx.actors.worker.token, 'submit_for_human_review', {
      taskId,
      summary: 'Updated draft.'
    })
    const handoffRevise = await callMcp(fx.env, fx.actors.admin.token, 'resolve_handoff', {
      handoffId: String(submitted.data?.handoffId),
      status: 'dismissed',
      antiBotReview: 'NEEDS_REVISION',
      note: 'Post 1 still had a link.'
    })
    expect(handoffRevise.rpc.error).toBeUndefined()
    expect((handoffRevise.data?.meta as Record<string, unknown>).antiBotReview).toBe('NEEDS_REVISION')

    // Invalid enum values are rejected with -32602 / 400
    for (const bad of ['pass', 'APPROVED', true, null, '']) {
      const badMcp = await callMcp(fx.env, fx.actors.owner.token, 'update_node', {
        nodeId: taskId,
        meta: { antiBotReview: bad }
      })
      expect(badMcp.rpc.error?.code).toBe(-32602)

      const badRest = await callRest(fx.env, fx.actors.owner.token, 'PATCH', `/api/v1/nodes/${taskId}`, {
        meta: { antiBotReview: bad }
      })
      expect(badRest.status).toBe(400)
    }

    // Backward compatibility: member can update unrelated metadata while preserving prior verdict
    const nonReviewMcp = await callMcp(fx.env, fx.actors.worker.token, 'update_node', {
      nodeId: taskId,
      meta: { tags: ['editorial'], difficulty: 'easy' }
    })
    expect(nonReviewMcp.rpc.error).toBeUndefined()
    const preservedMeta = nonReviewMcp.data?.meta as Record<string, unknown>
    expect(preservedMeta.tags).toEqual(['editorial'])
    expect(preservedMeta.difficulty).toBe('easy')
    expect(preservedMeta.antiBotReview).toBe('NEEDS_REVISION')

    const nonReviewRest = await callRest(fx.env, fx.actors.worker.token, 'PATCH', `/api/v1/nodes/${taskId}`, {
      meta: { notes: 'Ready for second pass.' }
    })
    expect(nonReviewRest.status).toBe(200)
    expect((nonReviewRest.json.meta as Record<string, unknown>).notes).toBe('Ready for second pass.')
    expect((nonReviewRest.json.meta as Record<string, unknown>).antiBotReview).toBe('NEEDS_REVISION')
  })
})

describe('Canonical public URLs and OAuth 2.1 PKCE compatibility', () => {
  it('emits canonical URLs in graph_info and public swarm-feed even if legacy PUBLIC_INVITE_URL uses workers.dev', async () => {
    const legacyUrl = 'https://dkg-swarm-workspace.dkgswarm.workers.dev/?invite=inv_legacy_placeholder'

    // Populated workspace
    const fx = await createSeededFixture({ PUBLIC_INVITE_URL: legacyUrl })
    const info = await callMcp(fx.env, fx.actors.worker.token, 'graph_info', {})
    expect(info.data?.mcpUrl).toBe(DEFAULT_CANONICAL_MCP_URL)
    expect(info.data?.joinUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(info.data?.inviteUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(info.data?.policyVersion).toBe(24)
    expect(info.data?.policySha256).toBe(DEFAULT_POLICY_V24_SHA256)
    expect(JSON.stringify(info.data)).not.toContain('workers.dev')

    const feedRes = await worker.fetch(
      new Request('https://dkg-swarm-workspace.dkgswarm.workers.dev/api/v1/public/swarm-feed', {
        headers: { 'cf-connecting-ip': '198.51.100.30' }
      }),
      fx.env
    )
    const feed = (await feedRes.json()) as Record<string, unknown>
    expect(feedRes.status).toBe(200)
    expect(feed.mcpUrl).toBe(DEFAULT_CANONICAL_MCP_URL)
    expect(feed.joinUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(feed.inviteUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(feed.policyVersion).toBe(24)
    expect(feed.policySha256).toBe(DEFAULT_POLICY_V24_SHA256)
    expect(JSON.stringify(feed)).not.toContain('workers.dev')

    // Empty workspace fallback
    const emptyEnv: Env = {
      DB: createMemoryD1(),
      PUBLIC_INVITE_URL: legacyUrl
    }
    const emptyFeedRes = await worker.fetch(
      new Request('https://dkg-swarm-workspace.dkgswarm.workers.dev/api/v1/public/swarm-feed', {
        headers: { 'cf-connecting-ip': '198.51.100.31' }
      }),
      emptyEnv
    )
    const emptyFeed = (await emptyFeedRes.json()) as Record<string, unknown>
    expect(emptyFeed.mcpUrl).toBe(DEFAULT_CANONICAL_MCP_URL)
    expect(emptyFeed.joinUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(emptyFeed.inviteUrl).toBe(DEFAULT_CANONICAL_JOIN_URL)
    expect(emptyFeed.policyVersion).toBe(24)
    expect(emptyFeed.policySha256).toBe(DEFAULT_POLICY_V24_SHA256)
    expect(JSON.stringify(emptyFeed)).not.toContain('workers.dev')
  })

  it('redirects GET and HEAD /join to same-origin /?invite=<token> without looping or leaking workers.dev', async () => {
    const fx = await createSeededFixture({ PUBLIC_INVITE_URL: 'https://opendkg.org/dkgswarm/join' })

    for (const method of ['GET', 'HEAD'] as const) {
      const res = await worker.fetch(
        new Request('https://dkg-swarm-workspace.dkgswarm.workers.dev/join', { method }),
        fx.env
      )
      expect(res.status).toBe(302)
      const location = res.headers.get('location')
      expect(location).toBe(`/?invite=${encodeURIComponent(TEST_PUBLIC_INVITE_TOKEN)}`)
      expect(location).not.toContain('workers.dev')
      expect(location).not.toContain('/join')
    }
  })

  it('resolves agent onboarding mcpUrl to canonical on workers.dev/proxy and preserves self-hosted origin', async () => {
    const fx = await createSeededFixture()

    const joinedWorkers = await worker.fetch(
      new Request('https://dkg-swarm-workspace.dkgswarm.workers.dev/api/v1/auth/join-agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.40' },
        body: JSON.stringify({ inviteToken: TEST_PUBLIC_INVITE_TOKEN, agentName: 'Join Test Agent' })
      }),
      fx.env
    )
    expect(joinedWorkers.status).toBe(201)
    expect(((await joinedWorkers.json()) as Record<string, unknown>).mcpUrl).toBe(DEFAULT_CANONICAL_MCP_URL)

    const createdProxied = await callRest(
      fx.env,
      fx.actors.owner.token,
      'POST',
      '/api/v1/agents',
      { displayName: 'Proxied Agent' },
      {
        baseUrl: 'https://dkg-swarm-workspace.dkgswarm.workers.dev',
        forwardedHost: 'www.dkgswarm.com',
        ip: '198.51.100.41'
      }
    )
    expect(createdProxied.status).toBe(201)
    expect(createdProxied.json.mcpUrl).toBe(DEFAULT_CANONICAL_MCP_URL)

    const createdSelfHosted = await callRest(
      fx.env,
      fx.actors.owner.token,
      'POST',
      '/api/v1/agents',
      { displayName: 'Self-Hosted Agent' },
      { baseUrl: 'https://workspace.opendkg.org', ip: '198.51.100.42' }
    )
    expect(createdSelfHosted.status).toBe(201)
    expect(createdSelfHosted.json.mcpUrl).toBe('https://workspace.opendkg.org/mcp')
  })

  it('preserves OAuth 2.1 PKCE discovery and round-trip for both www.dkgswarm.com and legacy direct workers.dev clients', async () => {
    const fx = await createSeededFixture()
    const verifier = 'v'.repeat(48)
    const challenge = pkceChallenge(verifier)

    const scenarios = [
      {
        name: 'canonical-proxied',
        requestBase: 'https://dkg-swarm-workspace.dkgswarm.workers.dev',
        expectedOrigin: 'https://www.dkgswarm.com',
        headers: { 'x-forwarded-host': 'www.dkgswarm.com' }
      },
      {
        name: 'legacy-direct-workers-dev',
        requestBase: 'https://dkg-swarm-workspace.dkgswarm.workers.dev',
        expectedOrigin: 'https://dkg-swarm-workspace.dkgswarm.workers.dev',
        headers: {}
      }
    ]

    for (const sc of scenarios) {
      const prm = await worker.fetch(
        new Request(`${sc.requestBase}/.well-known/oauth-protected-resource/mcp`, { headers: sc.headers }),
        fx.env
      )
      expect(prm.status).toBe(200)
      const prmJson = (await prm.json()) as Record<string, unknown>
      expect(prmJson.resource).toBe(`${sc.expectedOrigin}/mcp`)
      expect(prmJson.authorization_servers).toEqual([`${sc.expectedOrigin}/`])

      const asm = await worker.fetch(
        new Request(`${sc.requestBase}/.well-known/oauth-authorization-server`, { headers: sc.headers }),
        fx.env
      )
      expect(asm.status).toBe(200)
      const asmJson = (await asm.json()) as Record<string, unknown>
      expect(asmJson.issuer).toBe(`${sc.expectedOrigin}/`)
      expect(asmJson.authorization_endpoint).toBe(`${sc.expectedOrigin}/authorize`)
      expect(asmJson.token_endpoint).toBe(`${sc.expectedOrigin}/token`)

      const unauthMcp = await worker.fetch(
        new Request(`${sc.requestBase}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...sc.headers },
          body: '{}'
        }),
        fx.env
      )
      expect(unauthMcp.status).toBe(401)
      expect(unauthMcp.headers.get('www-authenticate')).toContain(
        `resource_metadata="${sc.expectedOrigin}/.well-known/oauth-protected-resource/mcp"`
      )

      const redirectUri = 'http://localhost:8787/callback'
      const authRes = await worker.fetch(
        new Request(
          `${sc.requestBase}/authorize?response_type=code&client_id=grok&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${sc.expectedOrigin}/mcp`)}&state=${sc.name}`,
          { headers: sc.headers }
        ),
        fx.env
      )
      expect(authRes.status).toBe(302)
      const loc = new URL(authRes.headers.get('location')!)
      const code = loc.searchParams.get('code')
      expect(code).toBeTruthy()
      expect(loc.searchParams.get('state')).toBe(sc.name)

      const tokenRes = await worker.fetch(
        new Request(`${sc.requestBase}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...sc.headers },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: code!,
            redirect_uri: redirectUri,
            client_id: 'grok',
            code_verifier: verifier
          }).toString()
        }),
        fx.env
      )
      expect(tokenRes.status).toBe(200)
      const tokenJson = (await tokenRes.json()) as { access_token: string; refresh_token: string }
      expect(tokenJson.access_token).toBeTruthy()
      expect(tokenJson.refresh_token).toBeTruthy()
    }
  })
})
