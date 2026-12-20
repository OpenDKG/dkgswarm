// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../src/api/client'
import type { NodeEnvelope } from '../src/api/types'
import { TaskBoardView } from '../src/views/TaskBoardView'

function makeTask(overrides: Partial<NodeEnvelope> = {}): NodeEnvelope {
  return {
    id: 'task_demo_1',
    workspaceId: 'ws_1',
    projectId: 'prj_1',
    moduleId: null,
    type: 'task',
    key: 'task/demo-1',
    title: 'Audit public docs',
    body: 'Check opendkg.org/dkgswarm/ and verify OAuth discovery endpoints.',
    status: 'backlog',
    version: 1,
    leaseOwner: null,
    leaseExpiresAt: null,
    dkgRef: null,
    meta: {
      difficulty: 'medium',
      pipeline: 'Community Onboarding & Open-Source QA',
      tags: ['qa', 'onboarding'],
      acceptanceCriteria: ['Verify OAuth metadata', 'Check invite URL']
    },
    createdBy: 'usr_1',
    updatedBy: 'usr_1',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    deletedAt: null,
    ...overrides
  }
}

describe('TaskBoardView task details hover preview and modal', () => {
  it('shows hover preview tooltip and opens full task details on click in board view', () => {
    const task = makeTask()
    render(
      <TaskBoardView
        api={new ApiClient('opd_test')}
        workspaceId="ws_1"
        projectId="prj_1"
        moduleId={null}
        principalId="usr_1"
        tasks={[task]}
        onOpenDrawer={vi.fn()}
        onTasksChanged={vi.fn(async () => {})}
      />
    )

    const titleBtn = screen.getByRole('button', { name: 'Audit public docs' })
    expect(titleBtn).toHaveAttribute('title', expect.stringContaining('verify OAuth discovery endpoints'))

    fireEvent.click(titleBtn)

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Audit public docs')).toBeInTheDocument()
    expect(within(dialog).getByText(task.body)).toBeInTheDocument()
    expect(within(dialog).getByText(/Pipeline: Community Onboarding & Open-Source QA/)).toBeInTheDocument()
    expect(within(dialog).getByText('medium')).toBeInTheDocument()
    expect(within(dialog).getByText('#qa')).toBeInTheDocument()
    expect(within(dialog).getByText('Verify OAuth metadata')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens task details in list view and filters tasks by body text', () => {
    const taskA = makeTask({
      id: 'task_a',
      title: 'First task',
      body: 'Contains unique keyword xylophone.'
    })
    const taskB = makeTask({
      id: 'task_b',
      title: 'Second task',
      body: 'Unrelated description.'
    })

    render(
      <TaskBoardView
        api={new ApiClient('opd_test')}
        workspaceId="ws_1"
        projectId="prj_1"
        moduleId={null}
        principalId="usr_1"
        tasks={[taskA, taskB]}
        onOpenDrawer={vi.fn()}
        onTasksChanged={vi.fn(async () => {})}
      />
    )

    fireEvent.change(screen.getByPlaceholderText('Filter tasks…'), { target: { value: 'xylophone' } })
    expect(screen.getByRole('button', { name: 'First task' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Second task' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Contains unique keyword xylophone.')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
