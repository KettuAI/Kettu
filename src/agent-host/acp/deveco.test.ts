// DevEco Code over ACP: what holds a folder's own config until the user allows it, and the
// signed-out state, which it never refuses a session for. The replies are those of deveco 0.3.1.

import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { DEVECO } from '../agents/deveco'
import type { HostedContext } from '../driver'
import type { Env } from '../find-command'
import { ACP_FOLDERS_DRIVER } from './driver'

const MODELS = [
  { value: 'deepseek/deepseek-v4-pro', name: 'DeepSeek/DeepSeek V4 Pro' },
  { value: 'deepseek/deepseek-flash', name: 'DeepSeek/DeepSeek V4.1 Flash' },
]
const MODES = ['build', 'goal', 'plan', 'ask'].map((value) => ({ value, name: value }))

function start(models: typeof MODELS, userEnv: Env = {}) {
  const spawned: { args: readonly string[]; env: Env }[] = []
  const context = {
    def: DEVECO,
    hooks: { agentId: 'deveco', traffic: () => {}, log: () => {}, event: () => {} },
    spec: {
      command: 'deveco',
      args: ['acp'],
      env: DEVECO.env,
      display: { command: 'deveco', args: ['acp'] },
    },
    env: { HOME: '/home/user', ...userEnv },
    platform: 'darwin',
    folderConfigOff: DEVECO.folderConfigOff,
    spawn: (opts: { args: readonly string[]; env: Env }) => {
      spawned.push({ args: opts.args, env: opts.env })
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let buf = ''
      stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line) as { id?: number | string; method?: string }
          if (msg.id === undefined || msg.method === undefined) continue
          const result =
            msg.method === 'initialize'
              ? {
                  protocolVersion: 1,
                  agentInfo: { name: 'DevEco Code', version: '0.3.1' },
                  agentCapabilities: { loadSession: true },
                  authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }],
                }
              : msg.method === 'session/new'
                ? {
                    sessionId: `s-${spawned.length}`,
                    configOptions: [
                      {
                        id: 'model',
                        name: 'Model',
                        category: 'model',
                        type: 'select',
                        currentValue: models[0]?.value ?? 'unknown/unknown',
                        options: models,
                      },
                      {
                        id: 'mode',
                        name: 'Session Mode',
                        category: 'mode',
                        type: 'select',
                        currentValue: 'build',
                        options: MODES,
                      },
                    ],
                  }
                : {}
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
        }
      })
      return { stdin, stdout, pid: 3000 + spawned.length }
    },
  } as unknown as HostedContext
  return { connection: ACP_FOLDERS_DRIVER.connect(context), spawned }
}

describe('DevEco Code over ACP', () => {
  it("keeps a folder's own config off until the user allows the folder", async () => {
    const { connection, spawned } = start(MODELS, { DEVECO_HOME: '/Applications/DevEco' })
    try {
      await connection.initialize('1.0.0')
      await connection.newSession('/repo', { mcpServers: [] })
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.env.DEVECO_DISABLE_PROJECT_CONFIG).toBe('1')

      await connection.newSession('/repo', { mcpServers: [], projectTrusted: true })
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.env.DEVECO_DISABLE_PROJECT_CONFIG).toBeUndefined()

      for (const { args, env } of spawned) {
        expect(args).toEqual(['acp'])
        expect(env.DEVECO_DISABLE_AUTOUPDATE).toBe('1')
        // The user's own DevEco Studio passes through, and the agreement is theirs to accept.
        expect(env.DEVECO_HOME).toBe('/Applications/DevEco')
        expect(env).not.toHaveProperty('DEVECO_ALWAYS_ACCEPT_AGREEMENT')
      }
    } finally {
      connection.close()
    }
  })

  it('takes its models and modes from the session it opens', async () => {
    const { connection } = start(MODELS)
    try {
      await connection.initialize('1.0.0')
      const { config } = await connection.newSession('/repo', { mcpServers: [] })
      const shown = JSON.stringify(config)
      for (const { value } of [...MODELS, ...MODES]) expect(shown).toContain(value)
    } finally {
      connection.close()
    }
  })

  it('asks for the sign-in when a session opens with no model', async () => {
    const { connection } = start([])
    try {
      await connection.initialize('1.0.0')
      await expect(connection.newSession('/repo', { mcpServers: [] })).rejects.toMatchObject({
        kind: 'auth_required',
      })
    } finally {
      connection.close()
    }
  })
})
