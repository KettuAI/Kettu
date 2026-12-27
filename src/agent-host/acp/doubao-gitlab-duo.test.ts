// Doubao CLI and GitLab Duo over ACP v1: handshake, session modes/configOptions, slash commands,
// and signed-out authentication errors matching @bytedance/doubao-cli 2.42.1 and GitLab Duo 10.11.0.

import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { DOUBAO } from '../agents/doubao'
import { GITLAB_DUO } from '../agents/gitlab-duo'
import type { AgentDefinition } from '../catalog'
import type { DriverContext } from '../driver'
import { ACP_DRIVER } from './driver'

type Handler = (
  method: string,
  params: Record<string, unknown>,
  notify: (method: string, params: unknown) => void,
) => { result?: unknown; error?: { code: number; message: string } }

function connectFakeAcp(def: AgentDefinition, handler: Handler) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const notify = (method: string, params: unknown) => {
    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  let buf = ''
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line) as {
        id?: number | string
        method?: string
        params?: Record<string, unknown>
      }
      if (msg.id === undefined || msg.method === undefined) continue
      const reply = handler(msg.method, msg.params ?? {}, notify)
      stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          ...(reply.error ? { error: reply.error } : { result: reply.result ?? {} }),
        })}\n`,
      )
    }
  })

  const context = {
    def,
    hooks: { agentId: def.id, name: def.name, traffic: () => {}, log: () => {}, event: () => {} },
    env: { HOME: '/home/user' },
    platform: 'darwin',
  } as unknown as DriverContext

  return ACP_DRIVER.connect({ kind: 'stdio', stdin, stdout }, context)
}

describe('Doubao CLI over ACP', () => {
  it('reads initialize capabilities, modes, configOptions, and slash commands', async () => {
    const conn = connectFakeAcp(DOUBAO, (method, _params, notify) => {
      if (method === 'initialize') {
        return {
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'doubao', version: '2.42.1' },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            authMethods: [
              {
                id: 'doubao-login',
                name: 'Login with Doubao',
                description: 'Sign in to Doubao in a terminal.',
                type: 'terminal',
                env: { DOUBAO_CLI_ACP_LOGIN: '1' },
              },
            ],
          },
        }
      }
      if (method === 'session/new') {
        queueMicrotask(() => {
          notify('session/update', {
            sessionId: 'doubao-s1',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'init', description: 'Initialize project context' },
                { name: 'review', description: 'Review changes' },
                { name: 'compact', description: 'Compact history' },
              ],
            },
          })
        })
        return {
          result: {
            sessionId: 'doubao-s1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Always ask' },
                { id: 'auto', name: 'Ask when risky' },
                { id: 'bypass_permissions', name: 'Allow all' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [
              {
                type: 'select',
                id: '_permissions',
                name: 'Permissions',
                currentValue: 'ask_always',
                options: [
                  { value: 'ask_always', name: 'Always ask' },
                  { value: 'ask_risky', name: 'Ask when risky' },
                  { value: 'always_allow', name: 'Allow all' },
                ],
              },
              {
                type: 'select',
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: '9',
                options: [
                  { value: '9', name: 'Auto' },
                  { value: 'seed-2-2-preview', name: 'Doubao 2.2 Turbo' },
                ],
              },
            ],
          },
        }
      }
      return { result: {} }
    })

    try {
      const init = await conn.initialize('1.0.0')
      expect(init.version).toBe('2.42.1')
      expect(init.capabilities.loadSession).toBe(true)
      expect(init.capabilities.listSessions).toBe(true)
      expect(init.authMethods).toMatchObject([{ id: 'doubao-login', type: 'terminal' }])

      const opened = await conn.newSession('/repo', { mcpServers: [] })
      expect(opened.sessionId).toBe('doubao-s1')
      expect(opened.config.find((o) => o.category === 'mode')).toMatchObject({
        value: 'default',
        choices: [
          { value: 'default', name: 'Always ask' },
          { value: 'auto', name: 'Ask when risky' },
          { value: 'bypass_permissions', name: 'Allow all' },
          { value: 'plan', name: 'Plan' },
        ],
      })
      expect(opened.config.find((o) => o.category === 'model')).toMatchObject({
        id: 'model',
        value: '9',
      })
    } finally {
      conn.close()
    }
  })

  it('maps signed-out session/new -32000 errors to auth_required', async () => {
    const conn = connectFakeAcp(DOUBAO, (method) => {
      if (method === 'initialize') {
        return {
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'doubao', version: '2.41.1' },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            authMethods: [],
          },
        }
      }
      if (method === 'session/new') {
        return {
          error: {
            code: -32000,
            message: 'Authentication required: Run doubao login in a terminal and reconnect.',
          },
        }
      }
      return { result: {} }
    })

    try {
      const init = await conn.initialize('1.0.0')
      expect(init.authMethods).toEqual([])
      await expect(conn.newSession('/repo', { mcpServers: [] })).rejects.toMatchObject({
        kind: 'auth_required',
      })
    } finally {
      conn.close()
    }
  })
})

describe('GitLab Duo over ACP', () => {
  it('reads initialize capabilities, authMethods, and build/plan modes', async () => {
    const conn = connectFakeAcp(GITLAB_DUO, (method) => {
      if (method === 'initialize') {
        return {
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'gitlab-duo', title: 'GitLab Duo', version: '10.11.0' },
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { list: {}, resume: {}, close: {} },
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: false },
              auth: { logout: {} },
            },
            authMethods: [
              {
                id: 'local-credentials',
                name: 'Use local GitLab credentials',
                description:
                  'Run `glab auth login` in a terminal, or set the GITLAB_TOKEN environment variable, then retry.',
              },
            ],
          },
        }
      }
      if (method === 'session/new') {
        return {
          result: {
            sessionId: 'duo-s1',
            modes: {
              currentModeId: 'build',
              availableModes: [
                { id: 'build', name: 'Build' },
                { id: 'plan', name: 'Plan' },
              ],
            },
          },
        }
      }
      return { result: {} }
    })

    try {
      const init = await conn.initialize('1.0.0')
      expect(init.name).toBe('GitLab Duo')
      expect(init.version).toBe('10.11.0')
      expect(init.capabilities).toMatchObject({
        loadSession: true,
        listSessions: true,
        resumeSession: true,
        closeSession: true,
        mcpHttp: true,
        mcpSse: false,
        logout: true,
      })
      expect(init.authMethods).toMatchObject([
        { id: 'local-credentials', name: 'Use local GitLab credentials', type: 'agent' },
      ])

      const opened = await conn.newSession('/repo', { mcpServers: [] })
      expect(opened.config.find((o) => o.category === 'mode')).toMatchObject({
        value: 'build',
        choices: [
          { value: 'build', name: 'Build' },
          { value: 'plan', name: 'Plan' },
        ],
      })
    } finally {
      conn.close()
    }
  })

  it('maps signed-out session/new -32000 errors to auth_required', async () => {
    const conn = connectFakeAcp(GITLAB_DUO, (method) => {
      if (method === 'initialize') {
        return {
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'gitlab-duo', title: 'GitLab Duo', version: '10.11.0' },
            agentCapabilities: { loadSession: true },
            authMethods: [{ id: 'local-credentials', name: 'Use local GitLab credentials' }],
          },
        }
      }
      if (method === 'session/new') {
        return {
          error: {
            code: -32000,
            message:
              'Authentication required: Run `glab auth login` in a terminal, or set the GITLAB_TOKEN environment variable, then retry.',
          },
        }
      }
      return { result: {} }
    })

    try {
      await conn.initialize('1.0.0')
      await expect(conn.newSession('/repo', { mcpServers: [] })).rejects.toMatchObject({
        kind: 'auth_required',
      })
    } finally {
      conn.close()
    }
  })
})
