// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer, OpenDkgClient } from '../src/index.js'

interface Call {
  url: string
  method: string
  body?: string
}

const publicKey = {
  keyId: 'key_1',
  algorithm: 'Ed25519',
  publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----',
  publicKeyBase64: 'base64',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const outcomesPayload = {
  schema: 'swarm.outcome.v1',
  items: [{ id: 'evt_1', event: 'task.created' }],
  nextCursor: null,
  publicKey
}

const publicKeyPayload = {
  schema: 'swarm.outcome.v1',
  ...publicKey,
  active: publicKey,
  keys: [publicKey]
}

function fakeFetch(status: number, payload: unknown) {
  const calls: Call[] = []
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body as string | undefined
    })
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' }
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('OpenDkgClient outcomes', () => {
  it('lists outcomes with encoded query parameters', async () => {
    const { impl, calls } = fakeFetch(200, outcomesPayload)
    const client = new OpenDkgClient({ baseUrl: 'http://api/', token: 't', fetchImpl: impl })

    const result = await client.listOutcomes({
      workspaceId: 'ws 1',
      taskId: 'task/2',
      event: 'work.submitted',
      afterEventId: 'evt 0',
      limit: 25
    })

    expect(result).toEqual(outcomesPayload)
    expect(calls[0]!.method).toBe('GET')
    const url = new URL(calls[0]!.url)
    expect(url.pathname).toBe('/api/v1/outcomes')
    expect(url.searchParams.get('workspaceId')).toBe('ws 1')
    expect(url.searchParams.get('taskId')).toBe('task/2')
    expect(url.searchParams.get('event')).toBe('work.submitted')
    expect(url.searchParams.get('afterEventId')).toBe('evt 0')
    expect(url.searchParams.get('limit')).toBe('25')
  })

  it('lists outcomes without a query string when no filters are provided', async () => {
    const { impl, calls } = fakeFetch(200, outcomesPayload)
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    await client.listOutcomes()

    expect(calls[0]!.url).toBe('http://api/api/v1/outcomes')
  })

  it('fetches the outcomes verification public key', async () => {
    const { impl, calls } = fakeFetch(200, publicKeyPayload)
    const client = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl: impl })

    const result = await client.getOutcomesPublicKey()

    expect(result).toEqual(publicKeyPayload)
    expect(calls[0]!.method).toBe('GET')
    expect(calls[0]!.url).toBe('http://api/api/v1/outcomes/public-key')
  })
})

describe('createMcpServer outcome tools', () => {
  it('registers and executes outcomes_list and outcomes_public_key alongside existing tools', async () => {
    const calls: { url: string; method: string }[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' })
      const target = String(url)
      const payload = target.includes('/outcomes/public-key') ? publicKeyPayload : outcomesPayload
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as unknown as typeof fetch

    const apiClient = new OpenDkgClient({ baseUrl: 'http://api', token: 't', fetchImpl })
    const server = createMcpServer(apiClient)
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)])

    const listed = await mcpClient.listTools()
    const toolNames = listed.tools.map((t) => t.name)
    expect(toolNames).toContain('outcomes_list')
    expect(toolNames).toContain('outcomes_public_key')
    expect(toolNames).toContain('workspace_context')
    expect(toolNames).toContain('task_list')
    expect(toolNames).toContain('task_claim')
    expect(toolNames).toContain('task_transition')

    const listRes = await mcpClient.callTool({
      name: 'outcomes_list',
      arguments: { workspaceId: 'ws_1', event: 'task.created', limit: 10 }
    })
    expect(listRes.isError).toBeFalsy()
    expect(calls[0]!.method).toBe('GET')
    const listUrl = new URL(calls[0]!.url)
    expect(listUrl.pathname).toBe('/api/v1/outcomes')
    expect(listUrl.searchParams.get('workspaceId')).toBe('ws_1')
    expect(listUrl.searchParams.get('event')).toBe('task.created')
    expect(listUrl.searchParams.get('limit')).toBe('10')
    expect(JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text)).toEqual(outcomesPayload)

    const keyRes = await mcpClient.callTool({
      name: 'outcomes_public_key',
      arguments: {}
    })
    expect(keyRes.isError).toBeFalsy()
    expect(calls[1]!.url).toBe('http://api/api/v1/outcomes/public-key')
    expect(JSON.parse((keyRes.content as Array<{ text: string }>)[0]!.text)).toEqual(publicKeyPayload)

    await mcpClient.close()
    await server.close()
  })
})
