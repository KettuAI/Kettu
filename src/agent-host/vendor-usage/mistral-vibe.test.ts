// Mistral Vibe 账号与套餐限额的 ACP `_account/read` 集成测试（#4542）。

import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { MISTRAL_VIBE } from '../agents/mistral-vibe'
import { AgentRequestError, type AgentConnection, type AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const INIT_321: AgentInit = {
  protocolVersion: 1,
  name: 'Mistral Vibe',
  version: '3.2.1',
  capabilities: {
    loadSession: true,
    listSessions: false,
    resumeSession: false,
    closeSession: true,
    deleteSession: false,
    forkSession: false,
    forkAtMessage: false,
    ownTitles: null,
    logout: false,
    steering: false,
    mcpHttp: false,
    mcpSse: false,
    mcpStdio: true,
    prompt: { image: false, audio: false, embeddedContext: true },
  },
  authMethods: [],
  raw: {},
}

async function createMistralManager(
  respond: (method: string, params: unknown) => unknown | Promise<unknown>,
) {
  const root = await tempFolder('kettu-mistral-limits-')
  const program = path.join(root, process.platform === 'win32' ? 'vibe-acp.cmd' : 'vibe-acp')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const asked: { method: string; params: unknown }[] = []
  const closedSessions: string[] = []
  const connection = {
    closed: new Promise<void>(() => {}),
    initialize: async () => INIT_321,
    newSession: async () => ({ sessionId: 'hidden-limits-1', config: [] }),
    closeSession: async (sessionId: string) => {
      closedSessions.push(sessionId)
    },
    request: async (method: string, params: unknown) => {
      asked.push({ method, params })
      return await respond(method, params)
    },
    authenticate: async () => {},
    close: () => {},
  } as unknown as AgentConnection
  const driver: ProcessDriver = { kind: 'process', connect: () => connection }
  const settled = new Promise<never>(() => {})
  const hostSettings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: { 'mistral-vibe': { enabled: true, binaryPath: program } },
    addedAgents: [],
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
  const agents = new AgentManager({
    catalog: [MISTRAL_VIBE],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => ({
        pid: null,
        startedAt: 0,
        exited: settled,
        hasExited: false,
        stop: async () => ({ code: 0, signal: null }),
        kill: async () => {},
        transport: {} as never,
        child: {} as never,
      }),
    },
    settings: () => hostSettings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: { acp: driver },
    probeCli: async () => ({ version: '3.2.1' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  return { agents, asked, closedSessions }
}

describe('Mistral Vibe `_account/read` plan limits (#4542)', () => {
  it('calls `_account/read`, parses 3.2.1 camelCase response, and closes the hidden session', async () => {
    const { agents, asked, closedSessions } = await createMistralManager((method) => {
      expect(method).toBe('_account/read')
      return {
        status: 'ready',
        plan: { kind: 'chat', name: 'INDIVIDUAL', title: 'Pro' },
        budget: {
          usagePercentage: 1.65,
          resetAt: '2027-01-01T00:00:00Z',
          paygEnabled: false,
        },
      }
    })

    await agents.refreshAccount('mistral-vibe', { force: true })

    expect(asked).toEqual([{ method: '_account/read', params: { sessionId: 'hidden-limits-1' } }])
    expect(closedSessions).toEqual(['hidden-limits-1'])
    const status = (await agents.list()).find((item) => item.id === 'mistral-vibe')
    expect(status?.signIn).toBe('signed-in')
    expect(status?.account).toEqual({ kind: 'account', label: 'Pro', email: null })
    expect(status?.limitsError).toBeUndefined()
    expect(status?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 1.65,
        resetsAt: Date.parse('2027-01-01T00:00:00Z'),
      }),
    ])
  })

  it('wraps -32601 Method not found into a friendly limits error and still closes the hidden session', async () => {
    const { agents, closedSessions } = await createMistralManager(() => {
      throw new AgentRequestError('agent_error', 'Method not found', -32601)
    })

    await expect(agents.refreshAccount('mistral-vibe', { force: true })).rejects.toThrow(
      /does not report plan limits/i,
    )
    expect(closedSessions).toEqual(['hidden-limits-1'])
    const status = (await agents.list()).find((item) => item.id === 'mistral-vibe')
    expect(status?.limitsError).toBeTruthy()
    expect(status?.limitsError).not.toMatch(/method not found/i)
  })
})
