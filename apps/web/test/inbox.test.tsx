// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import type { ApiClient } from '../src/api/client'
import type { MemberRow, NodeEnvelope } from '../src/api/types'
import { InboxView } from '../src/views/InboxView'

function makeHandoff(overrides: Partial<NodeEnvelope> & { id: string; title: string }): NodeEnvelope {
  const now = new Date().toISOString()
  return {
    type: 'handoff',
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    moduleId: 'mod-1',
    key: `handoff/${overrides.id}`,
    body: '',
    status: 'pending',
    version: 1,
    createdBy: 'agent-1',
    updatedBy: 'agent-1',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    dkgRef: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    meta: {},
    ...overrides
  }
}

const MEMBERS: MemberRow[] = [
  { membershipId: 'm-1', principalId: 'usr-1', displayName: 'Alice', kind: 'human', role: 'owner', moduleId: null },
  { membershipId: 'm-2', principalId: 'agent-1', displayName: 'HelperBot', kind: 'agent', role: 'member', moduleId: null }
]

describe('InboxView review tiers, statuses, and lazy resolved loading', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('defaults to Needs Human Review, splits Auto Reviews, keeps Resolved count hidden until loaded, and lazily loads includeResolved', async () => {
    const overdueIso = new Date(Date.now() - 30 * 3_600_000).toISOString()
    const humanFlagged = makeHandoff({
      id: 'h-human-tier',
      title: 'Human Review: Explicit sign-off',
      status: 'pending',
      createdAt: overdueIso,
      meta: { reviewTier: 'human', humanRequired: true, relatedTaskId: 't-1', fromAgent: 'HelperBot' }
    })
    const directSent = makeHandoff({
      id: 'h-direct-sent',
      title: 'Direct teammate ping',
      status: 'sent',
      createdBy: 'usr-1',
      createdAt: overdueIso,
      meta: { toPrincipalId: 'usr-1' }
    })
    const directWithTaskRef = makeHandoff({
      id: 'h-direct-task',
      title: 'Direct follow-up with task ref',
      status: 'pending',
      meta: { toPrincipalId: 'usr-1', relatedTaskId: 't-2', fromAgent: 'HelperBot' }
    })
    const workflowGate = makeHandoff({
      id: 'h-workflow',
      title: 'Workflow gate',
      status: 'pending',
      meta: { workflowId: 'wf-1' }
    })
    const tagHuman = makeHandoff({
      id: 'h-tag',
      title: '[BLOCKED_HUMAN] Confirm release',
      status: 'pending',
      meta: { relatedTaskId: 't-3', fromAgent: 'HelperBot' }
    })
    const autoTier = makeHandoff({
      id: 'h-auto',
      title: 'Agent Review: Routine QA',
      status: 'pending',
      meta: { reviewTier: 'auto', relatedTaskId: 't-4', fromAgent: 'HelperBot' }
    })
    const legacyAuto = makeHandoff({
      id: 'h-legacy',
      title: 'Human Review: Legacy QA',
      status: 'pending',
      meta: { relatedTaskId: 't-5', fromAgent: 'HelperBot' }
    })
    const resolvedApproved = makeHandoff({
      id: 'h-approved',
      title: 'Already approved gate',
      status: 'approved',
      meta: { workflowId: 'wf-2', reviewTier: 'human' }
    })

    const listInbox = vi.fn(async () => ({
      items: [humanFlagged, autoTier, resolvedApproved]
    }))
    const api = {
      listInbox,
      ackHandoff: vi.fn(async () => ({ ...humanFlagged, status: 'acknowledged' })),
      closeHandoff: vi.fn(async () => ({ ...humanFlagged, status: 'closed' })),
      runWorkflow: vi.fn(),
      createNode: vi.fn(),
      createHandoff: vi.fn(),
      deleteNode: vi.fn()
    } as unknown as ApiClient

    render(
      <InboxView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        members={MEMBERS}
        handoffs={[humanFlagged, directSent, directWithTaskRef, workflowGate, tagHuman, autoTier, legacyAuto]}
        onOpenDrawer={vi.fn()}
        onChanged={vi.fn(async () => undefined)}
      />
    )

    // Default tab is Needs Human Review and must not trigger an eager includeResolved fetch.
    expect(listInbox).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Needs Human Review (5)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Auto Reviews (2)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resolved' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resolved (0)' })).not.toBeInTheDocument()

    expect(screen.getByText('Human Review: Explicit sign-off')).toBeInTheDocument()
    expect(screen.getByText('Direct teammate ping')).toBeInTheDocument()
    expect(screen.getByText('Direct follow-up with task ref')).toBeInTheDocument()
    expect(screen.getByText('Workflow gate')).toBeInTheDocument()
    expect(screen.getByText('[BLOCKED_HUMAN] Confirm release')).toBeInTheDocument()
    expect(screen.queryByText('Agent Review: Routine QA')).not.toBeInTheDocument()
    expect(screen.queryByText('Human Review: Legacy QA')).not.toBeInTheDocument()

    // Overdue badge and Acknowledge appear for both pending and sent.
    expect(screen.getAllByText(/Overdue \(>24h unacknowledged\)/)).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Acknowledge' })).toHaveLength(5)

    // Auto Reviews tab shows auto + legacy unflagged items only.
    fireEvent.click(screen.getByRole('button', { name: 'Auto Reviews (2)' }))
    expect(screen.getByText('Agent Review: Routine QA')).toBeInTheDocument()
    expect(screen.getByText('Human Review: Legacy QA')).toBeInTheDocument()
    expect(screen.queryByText('Direct teammate ping')).not.toBeInTheDocument()
    expect(listInbox).not.toHaveBeenCalled()

    // Switching to Resolved fetches includeResolved=1 and reveals the resolved count.
    fireEvent.click(screen.getByRole('button', { name: 'Resolved' }))
    await waitFor(() => {
      expect(listInbox).toHaveBeenCalledWith('ws-1', { includeResolved: true })
      expect(screen.getByText('Already approved gate')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Resolved (1)' })).toBeInTheDocument()
    })

    // Switching to All includes active + resolved items.
    fireEvent.click(screen.getByRole('button', { name: /All \(/ }))
    expect(screen.getByText('Agent Review: Routine QA')).toBeInTheDocument()
    expect(screen.getByText('Already approved gate')).toBeInTheDocument()
  })

  it('hides Close and workflow Approve buttons for approved, dismissed, done, and closed items passed via props', () => {
    const resolvedItems = (['approved', 'dismissed', 'done', 'closed'] as const).map((status) =>
      makeHandoff({
        id: `h-${status}`,
        title: `Resolved ${status}`,
        status,
        meta: { workflowId: `wf-${status}` }
      })
    )
    const api = {
      listInbox: vi.fn(async () => ({ items: resolvedItems })),
      ackHandoff: vi.fn(),
      closeHandoff: vi.fn(),
      runWorkflow: vi.fn(),
      createNode: vi.fn(),
      createHandoff: vi.fn(),
      deleteNode: vi.fn()
    } as unknown as ApiClient

    render(
      <InboxView
        api={api}
        workspaceId="ws-1"
        projectId="proj-1"
        moduleId="mod-1"
        members={MEMBERS}
        handoffs={resolvedItems}
        onOpenDrawer={vi.fn()}
        onChanged={vi.fn(async () => undefined)}
      />
    )

    // Since props.handoffs already includes resolved items, count is shown immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Resolved (4)' }))
    for (const status of ['approved', 'dismissed', 'done', 'closed']) {
      expect(screen.getByText(`Resolved ${status}`)).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Approve & Run SWM/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).not.toBeInTheDocument()
  })
})

describe('App sidebar badge and ModuleHomeView active inbox filtering', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('opendkg_token', 'tok_test')
    localStorage.setItem('opendkg_simple_mode', '0')
    window.history.replaceState({}, '', '/')
  })

  it('excludes resolved and auto-review items from inboxUnread and home alerts', async () => {
    const inboxItems = [
      makeHandoff({ id: 'h-human', title: 'Needs owner approval', status: 'pending', meta: { reviewTier: 'human', humanRequired: true } }),
      makeHandoff({ id: 'h-direct', title: 'Teammate question', status: 'sent', meta: { toPrincipalId: 'usr-1' } }),
      makeHandoff({ id: 'h-auto', title: 'Agent Review: Auto QA', status: 'pending', meta: { reviewTier: 'auto', relatedTaskId: 't-1', fromAgent: 'HelperBot' } }),
      makeHandoff({ id: 'h-legacy', title: 'Human Review: Legacy QA', status: 'pending', meta: { relatedTaskId: 't-2', fromAgent: 'HelperBot' } }),
      makeHandoff({ id: 'h-done', title: 'Finished handoff', status: 'done', meta: { reviewTier: 'human' } }),
      makeHandoff({ id: 'h-approved', title: 'Approved handoff', status: 'approved', meta: { reviewTier: 'human' } })
    ]

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/v1/session')) {
          return Response.json({
            principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
            memberships: [{ workspaceId: 'ws-1', workspaceName: 'Test', role: 'owner', moduleId: null }]
          })
        }
        if (url.endsWith('/api/v1/workspaces')) {
          return Response.json({ items: [{ id: 'ws-1', slug: 'test', name: 'Test', createdAt: '2026-12-20T00:00:00.000Z' }] })
        }
        if (url.endsWith('/projects')) {
          return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'main', name: 'Main', createdAt: '2026-12-20T00:00:00.000Z' }] })
        }
        if (url.includes('/projects/') && url.endsWith('/modules')) {
          return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }] })
        }
        if (url.includes('/api/v1/nodes?')) return Response.json({ items: [] })
        if (url.includes('/api/v1/inbox?')) return Response.json({ items: inboxItems })
        if (url.endsWith('/members')) return Response.json({ items: MEMBERS })
        if (url.endsWith('/radar')) return Response.json({ items: [] })
        return Response.json({ items: [] })
      })
    )

    render(<App />)

    await waitFor(() => {
      const inboxNav = screen.getByRole('button', { name: /Inbox/ })
      expect(within(inboxNav).getByText('2')).toBeInTheDocument()
    })
    expect(screen.getByText('Needs owner approval')).toBeInTheDocument()
    expect(screen.getByText('Teammate question')).toBeInTheDocument()
    expect(screen.queryByText('Agent Review: Auto QA')).not.toBeInTheDocument()
    expect(screen.queryByText('Human Review: Legacy QA')).not.toBeInTheDocument()
    expect(screen.queryByText('Finished handoff')).not.toBeInTheDocument()
    expect(screen.queryByText('Approved handoff')).not.toBeInTheDocument()
  })

  it('shows a single ModuleHomeView error alert when nodes are empty, only auto/resolved inbox items exist, and reload fails', async () => {
    const autoOnly = [
      makeHandoff({
        id: 'h-auto-only',
        title: 'Agent Review: Routine QA',
        status: 'pending',
        meta: { reviewTier: 'auto', relatedTaskId: 't-1', fromAgent: 'HelperBot' }
      }),
      makeHandoff({
        id: 'h-done-only',
        title: 'Done item',
        status: 'done',
        meta: { reviewTier: 'human' }
      })
    ]

    let failNodes = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/v1/session')) {
          return Response.json({
            principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
            memberships: [{ workspaceId: 'ws-1', workspaceName: 'Test', role: 'owner', moduleId: null }]
          })
        }
        if (url.endsWith('/api/v1/workspaces')) {
          return Response.json({ items: [{ id: 'ws-1', slug: 'test', name: 'Test', createdAt: '2026-12-20T00:00:00.000Z' }] })
        }
        if (url.endsWith('/projects')) {
          return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'main', name: 'Main', createdAt: '2026-12-20T00:00:00.000Z' }] })
        }
        if (url.includes('/projects/') && url.endsWith('/modules')) {
          return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }] })
        }
        if (url.includes('/api/v1/nodes?')) {
          if (failNodes) {
            return new Response(
              JSON.stringify({ title: 'Server error', status: 503, code: 'unavailable' }),
              { status: 503, headers: { 'content-type': 'application/problem+json' } }
            )
          }
          return Response.json({ items: [] })
        }
        if (url.includes('/api/v1/inbox?')) return Response.json({ items: autoOnly })
        if (url.endsWith('/members')) return Response.json({ items: MEMBERS })
        if (url.endsWith('/radar')) return Response.json({ items: [] })
        return Response.json({ items: [] })
      })
    )

    render(<App />)

    await waitFor(() => {
      const inboxNav = screen.getByRole('button', { name: /Inbox/ })
      expect(within(inboxNav).queryByText('2')).not.toBeInTheDocument()
      expect(within(inboxNav).queryByText('1')).not.toBeInTheDocument()
    })

    // Trigger workspace reload failure via workspace selector in Sidebar.
    failNodes = true
    const wsSelect = screen.getByLabelText('Workspace')
    fireEvent.change(wsSelect, { target: { value: 'ws-1' } })

    await waitFor(() => {
      expect(screen.getByText('Workspace data could not be loaded')).toBeInTheDocument()
      expect(screen.getAllByRole('alert')).toHaveLength(1)
    })
  })
})
