// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyOutcomePayload } from '@opendkg/core'
import { serve } from '../src/serve.js'

const auth = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
})

function scopePacket() {
  return {
    goal: 'Verify the CLI serves signed outcome events',
    deliverableFormat: 'markdown report',
    checks: [
      {
        id: 'check-1',
        statement: 'Public key endpoint responds',
        howToVerify: 'run curl',
        mandatory: true
      },
      {
        id: 'check-2',
        statement: 'Task creation emits signed event',
        howToVerify: 'run vitest',
        mandatory: false
      },
      {
        id: 'check-3',
        statement: 'No private key is returned',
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
    feeRegime: 'swarm_v3'
  }
}

describe('opendkg serve outcome feed', () => {
  it('bootstraps an outcome signing key and serves signed task.created events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opendkg-cli-outcomes-'))
    const databaseUrl = join(dir, 'cli-outcomes.db')
    const running = await serve({ databaseUrl, host: '127.0.0.1', port: 0 })

    try {
      const initRes = await fetch(`${running.url}/api/v1/bootstrap/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceName: 'CLI Outcomes', adminName: 'Alice' })
      })
      expect(initRes.status).toBe(201)
      const boot = (await initRes.json()) as {
        token: string
        workspace: { id: string }
        project: { id: string }
        module: { id: string }
      }

      const keyRes = await fetch(`${running.url}/api/v1/outcomes/public-key`)
      expect(keyRes.status).toBe(200)
      const keyBody = (await keyRes.json()) as {
        keyId: string
        algorithm: 'Ed25519'
        publicKeyPem: string
        active: {
          keyId: string
          algorithm: 'Ed25519'
          publicKeyPem: string
          publicKeyBase64: string
          createdAt: string
        }
      }
      expect(keyBody.keyId).toMatch(/^kid_[0-9a-f]{16}$/)
      expect(keyBody.publicKeyPem).toContain('BEGIN PUBLIC KEY')

      const keyPath = join(dir, 'outcome-signing.key.pem')
      expect(existsSync(keyPath)).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      }

      const createRes = await fetch(`${running.url}/api/v1/tasks`, {
        method: 'POST',
        headers: auth(boot.token),
        body: JSON.stringify({
          workspaceId: boot.workspace.id,
          projectId: boot.project.id,
          moduleId: boot.module.id,
          title: 'CLI signed task',
          scopePacket: scopePacket()
        })
      })
      expect(createRes.status).toBe(201)
      const task = (await createRes.json()) as { id: string }

      const outcomesRes = await fetch(
        `${running.url}/api/v1/outcomes?workspaceId=${boot.workspace.id}`,
        { headers: auth(boot.token) }
      )
      expect(outcomesRes.status).toBe(200)
      const body = (await outcomesRes.json()) as {
        items: Array<{
          id: string
          eventType: string
          taskId: string
          payloadHash: string
          event: Record<string, unknown>
        }>
      }
      expect(body.items).toHaveLength(1)
      const item = body.items[0]!
      expect(item.eventType).toBe('task.created')
      expect(item.taskId).toBe(task.id)
      expect(item.event.event).toBe('task.created')

      const verification = verifyOutcomePayload(item.event, keyBody.active)
      expect(verification).toEqual({
        valid: true,
        keyId: keyBody.keyId,
        payloadHash: item.payloadHash
      })
    } finally {
      await running.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
