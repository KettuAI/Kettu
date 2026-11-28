import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import type { ConnectionHooks } from '../connection'
import { AcpConnection, inProcessTransport } from './connection'

function connectAcp(supportsAdditionalDirectories: boolean) {
  const seen: { method: string; params: Record<string, unknown> }[] = []
  const app = agent({ name: 'multi-dir-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
          fork: {},
          close: {},
          ...(supportsAdditionalDirectories ? { additionalDirectories: {} } : {}),
        },
      },
      agentInfo: { name: 'multi-dir-test', version: '1.0.0' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      seen.push({ method: 'session/new', params: ctx.params as unknown as Record<string, unknown> })
      return { sessionId: 'ses-1' }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      seen.push({
        method: 'session/load',
        params: ctx.params as unknown as Record<string, unknown>,
      })
      return {}
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      seen.push({
        method: 'session/resume',
        params: ctx.params as unknown as Record<string, unknown>,
      })
      return {}
    })
    .onRequest(methods.agent.session.fork, (ctx) => {
      seen.push({
        method: 'session/fork',
        params: ctx.params as unknown as Record<string, unknown>,
      })
      return { sessionId: 'ses-2' }
    })

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'fake-agent',
    name: 'Fake Agent',
  })
  return { connection, seen }
}

describe('ACP additionalDirectories support', () => {
  it('detects sessionCapabilities.additionalDirectories and forwards it on new/load/resume/fork', async () => {
    const { connection, seen } = connectAcp(true)
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.additionalDirectories).toBe(true)

    const extra = ['/code/kettu-cloud', '/code/kettu-ios']
    await connection.newSession('/work/kettu', { additionalDirectories: extra })
    await connection.loadSession('ses-1', '/work/kettu', { additionalDirectories: extra })
    await connection.resumeSession('ses-1', '/work/kettu', { additionalDirectories: extra })
    await connection.forkSession('ses-1', '/work/kettu', { additionalDirectories: extra })

    expect(seen.map((item) => item.method)).toEqual([
      'session/new',
      'session/load',
      'session/resume',
      'session/fork',
    ])
    for (const item of seen) {
      expect(item.params.additionalDirectories).toEqual(extra)
    }

    // Empty additionalDirectories is omitted rather than sending an empty array.
    await connection.newSession('/work/kettu', { additionalDirectories: [] })
    expect(seen.at(-1)?.params).not.toHaveProperty('additionalDirectories')

    connection.close()
  })

  it('reports additionalDirectories as false and omits it when the adapter does not declare support', async () => {
    const { connection, seen } = connectAcp(false)
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.additionalDirectories).toBe(false)

    const extra = ['/code/kettu-cloud']
    await connection.newSession('/work/kettu', { additionalDirectories: extra })
    await connection.loadSession('ses-1', '/work/kettu', { additionalDirectories: extra })
    await connection.resumeSession('ses-1', '/work/kettu', { additionalDirectories: extra })
    await connection.forkSession('ses-1', '/work/kettu', { additionalDirectories: extra })

    for (const item of seen) {
      expect(item.params).not.toHaveProperty('additionalDirectories')
    }

    connection.close()
  })
})
