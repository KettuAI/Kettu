import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver } from '../driver'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

const PREFIX = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
const CLAUDE_EXE = `${PREFIX}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`
const NODE = 'C:\\Program Files\\nodejs\\node.exe'
const NPM = 'C:\\Program Files\\nodejs\\npm.cmd'

it("updates npm's claude.exe on Windows, and not while a session works with it (#10734)", async () => {
  const root = await tempFolder('kettu-claude-npm-windows-')
  const nodeRuntime = { command: NODE, env: {} }
  const ran: { program: string; args: readonly string[] }[] = []
  let version = '2.1.333'
  let live = 1
  let busy = 1
  let closed = false
  let closedBeforeNpm = false
  const driver: AgentDriver = {
    kind: 'hosted',
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        initialize: async () => ({
          name: 'Claude Code',
          version,
          capabilities: {
            loadSession: false,
            listSessions: false,
            resumeSession: false,
            closeSession: false,
            deleteSession: false,
            forkSession: false,
            forkAtMessage: false,
            ownTitles: null,
            logout: false,
            steering: false,
            mcpHttp: false,
            mcpSse: false,
            mcpStdio: false,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
          authMethods: [],
          raw: null,
        }),
        close: () => {
          closed = true
        },
      }) as unknown as AgentConnection,
  }
  const settings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { 'claude-code': { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    usage: { fromComputer: false },
  } as unknown as HostSettings
  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform: 'win32',
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform: 'win32',
      nodeRuntime,
      baseEnv: { PATH: '', USERPROFILE: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '22.19.0', npmPath: NPM, nodePath: NODE }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('Claude Code runs in the host')
      },
    },
    drivers: { 'claude-sdk': driver },
    settings: () => settings,
    homeDir: root,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async () => ({
      state: 'available',
      spec: {
        command: NODE,
        args: [],
        env: {},
        display: { command: NODE, args: [], env: {} },
        shell: false,
        cli: CLAUDE_EXE,
      },
      adapter: null,
      cli: { path: CLAUDE_EXE, version, variable: null, problem: null },
    }),
    fetchLatest: async (options) => ({
      adapterVersion: options.package === '@anthropic-ai/claude-code' ? '2.1.358' : '0.3.314',
      cliVersion: null,
    }),
    fetchRegistry: async () => new Map(),
    runProgram: async (run) => {
      const answer = {
        signal: null,
        output: new TextRing(1024),
        stdout: '',
        timedOut: false,
        aborted: false,
      }
      // Claude Code's own questions, such as `auth status`, get no answer.
      if (run.program !== NPM) return { ...answer, code: 1 }
      ran.push({ program: run.program, args: run.args })
      closedBeforeNpm = closed
      version = '2.1.358'
      return { ...answer, code: 0 }
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  onTestFinished(() => agents.stopAll())
  agents.hooks = {
    liveSessions: () => live,
    busySessions: () => busy,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {
      live = 0
    },
    optionsKnown: () => false,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  await agents.list()
  await agents.checkUpdates()
  await vi.waitFor(() =>
    expect(agents.status('claude-code').cli?.update).toEqual({
      version: '2.1.358',
      command: `npm install -g --prefix ${PREFIX} '@anthropic-ai/claude-code@latest'`,
    }),
  )
  expect(agents.status('claude-code').cli?.manual).toBeUndefined()
  await agents.ensureReady('claude-code')

  await expect(agents.updateCli('claude-code')).rejects.toThrow(
    'Close the sessions that use Claude Code first',
  )
  expect(ran).toEqual([])
  expect(closed).toBe(false)

  busy = 0
  await agents.updateCli('claude-code')
  expect(ran).toHaveLength(1)
  expect(closedBeforeNpm).toBe(true)
  expect(ran[0]?.args).toContain('@anthropic-ai/claude-code@latest')
  expect(agents.status('claude-code').cli?.installed?.version).toBe('2.1.358')
  expect(agents.status('claude-code').cli?.update).toBeNull()
})
