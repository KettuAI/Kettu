import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption } from '@shared/thread'
import { AgentManager } from '../agents'
import { PI } from '../agents/pi'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { HostedDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const MODEL_CONFIG: ConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'openai/gpt-5',
    choices: [{ value: 'openai/gpt-5', name: 'GPT-5' }],
  },
]

const managers: AgentManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) await mgr.stopAll()
})

async function createManager(hooks: {
  onInitialize?: () => Promise<void>
  onNewSession?: () => Promise<void>
}) {
  const root = await tempFolder('kettu-read-first-')
  const program = path.join(root, process.platform === 'win32' ? 'pi.cmd' : 'pi')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: { pi: { enabled: true, binaryPath: program } },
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

  let sessionSeq = 0
  let newSessionCalls = 0
  let removedHiddenCalls = 0
  const driver: HostedDriver = {
    kind: 'hosted',
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        unpromptedSessions: true,
        hiddenSessions: true,
        close: () => {},
        initialize: async () => {
          await hooks.onInitialize?.()
          return {
            version: '1.0.0',
            capabilities: {
              loadSession: false,
              listSessions: false,
              resumeSession: false,
              closeSession: false,
              deleteSession: false,
              forkSession: false,
              forkAtMessage: false,
              ownTitles: false,
              logout: false,
              authStatus: false,
              steering: false,
              additionalDirectories: false,
              mcpHttp: false,
              mcpSse: false,
              mcpStdio: true,
              prompt: { image: false, audio: false, embeddedContext: false },
            },
            authMethods: [],
            raw: null,
          }
        },
        newSession: async () => {
          newSessionCalls += 1
          await hooks.onNewSession?.()
          return {
            sessionId: `hidden-${++sessionSeq}`,
            config: MODEL_CONFIG,
          }
        },
        removeHidden: async () => {
          removedHiddenCalls += 1
        },
      }) as unknown as AgentConnection,
  }

  let known = false
  const seen: ConfigOption[][] = []
  const agents = new AgentManager({
    catalog: [PI],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '' },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '24.0.0',
        npmPath: null,
        nodePath: null,
      }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('hosted driver does not use launcher')
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: { 'pi-rpc': driver },
    probeCli: async () => ({ version: '1.0.0' }),
    fetchLatest: async () => {
      throw new Error('offline')
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    ...agents.hooks,
    optionsKnown: () => known,
    optionsSeen: (_agentId, config) => {
      known = true
      seen.push(config)
    },
  }
  managers.push(agents)
  await agents.list()
  return {
    agents,
    counts: () => ({ newSessionCalls, removedHiddenCalls, seenCount: seen.length }),
    markKnown: () => {
      known = true
    },
  }
}

describe('AgentManager.readFirstOptions', () => {
  it('coalesces concurrent first-options reads into a single hidden session probe', async () => {
    let release!: () => void
    let entered = 0
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const env = await createManager({
      onNewSession: async () => {
        entered += 1
        await gate
      },
    })

    const first = env.agents.readFirstOptions('pi')
    const second = env.agents.readFirstOptions('pi')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(entered).toBe(1)

    release()
    await Promise.all([first, second])

    expect(env.counts()).toEqual({ newSessionCalls: 1, removedHiddenCalls: 1, seenCount: 1 })
  })

  it('skips opening a hidden session when options become known while starting the agent', async () => {
    let releaseInit!: () => void
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve
    })
    const env = await createManager({
      onInitialize: async () => {
        await initGate
      },
    })

    const probe = env.agents.readFirstOptions('pi')
    await new Promise((resolve) => setTimeout(resolve, 20))
    env.markKnown()
    releaseInit()
    await probe

    expect(env.counts()).toEqual({ newSessionCalls: 0, removedHiddenCalls: 0, seenCount: 0 })
  })
})
