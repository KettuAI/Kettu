// Callers that need an agent at the same time get one process, whatever the start waits for first.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { CODEX } from '../agents/codex'
import { CROW_CLI } from '../agents/crow-cli'
import type { AgentDefinition, Detection } from '../catalog'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { hostSettings } from '../../main/settings-schema'

const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Launch {
  command: string
  stopped: boolean
  closed: boolean
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened }
}

async function setUp(def: AgentDefinition = CODEX) {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-single-start-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const program = path.join(root, 'program')
  await writeFile(program, '')
  const platform = process.platform as 'darwin' | 'linux' | 'win32'
  const nodeRuntime = { command: process.execPath, env: {} }
  const launches: Launch[] = []
  const state = {
    settings: {
      ...hostSettings(DEFAULT_SETTINGS, 'en'),
      agents: { [def.id]: { enabled: true } },
    } as HostSettings,
    program,
    detections: 0,
    /** What each detection waits for. */
    detecting: Promise.resolve(),
    /** Why `initialize` fails, while it does. */
    failure: null as string | null,
  }
  const connect: ProcessDriver['connect'] = () => {
    const launch = launches.at(-1)!
    return {
      get isClosed() {
        return launch.closed
      },
      closed: new Promise<void>(() => {}),
      initialize: async (): Promise<AgentInit> => {
        if (state.failure) throw new Error(state.failure)
        return {
          name: def.name,
          version: '1.0.0',
          authMethods: [],
          capabilities: {},
        } as unknown as AgentInit
      },
      close: () => {
        launch.closed = true
      },
    } as unknown as AgentConnection
  }
  const driver: ProcessDriver = { kind: 'process', reads: {}, connect } as unknown as ProcessDriver
  const agents = new AgentManager({
    catalog: [def],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root, CODEX_HOME: path.join(root, '.codex') },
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
      launch: (_def, spec) => {
        let exit!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (exit = resolve))
        const launch: Launch = { command: spec.command, stopped: false, closed: false }
        launches.push(launch)
        const stop = async (): Promise<ExitInfo> => {
          const info = { code: 0, signal: null }
          await new Promise((resolve) => setTimeout(resolve, 5))
          launch.stopped = true
          exit(info)
          return info
        }
        return {
          pid: 5000 + launches.length,
          startedAt: Date.now(),
          exited,
          get hasExited() {
            return launch.stopped
          },
          stop,
          kill: async () => void (await stop()),
          transport: { kind: 'stdio', stdin: new PassThrough(), stdout: new PassThrough() },
          child: {} as SpawnedAgent['child'],
        }
      },
    },
    drivers: { 'codex-app-server': driver, 'acp-providers': driver },
    settings: () => state.settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async (): Promise<Detection> => {
      state.detections++
      const command = state.program
      await state.detecting
      return {
        state: 'available',
        spec: {
          command,
          args: [],
          env: {},
          shell: false,
          display: { command, args: [], env: {} },
        },
        adapter: null,
      }
    },
    probeCli: async () => ({ version: '1.0.0' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    busySessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  cleanups.push(() => agents.stopAll())
  const choose = (binaryPath: string): void => {
    state.settings = {
      ...state.settings,
      agents: { ...state.settings.agents, [def.id]: { enabled: true, binaryPath } },
    }
  }
  return { agents, launches, state, root, program, choose }
}

const messageOf = (start: Promise<unknown>): Promise<string | null> =>
  start.then(
    () => null,
    (error: Error) => `${error.constructor.name}: ${error.message}`,
  )

describe('AgentManager.ensureReady for callers at the same time', () => {
  it.each([CODEX, CROW_CLI])(
    'starts $name once while its detection has not finished',
    async (def) => {
      const { agents, launches, state } = await setUp(def)
      const detection = gate()
      state.detecting = detection.opened
      const starts = [agents.ensureReady(def.id), agents.ensureReady(def.id)]
      detection.open()
      const [first, second] = await Promise.all(starts)
      expect(launches).toHaveLength(1)
      expect(second).toBe(first)
      expect(agents.runtime(def.id)).toBe(first)
    },
  )

  it('starts the program picked in Settings once', async () => {
    const { agents, launches, state, program, choose } = await setUp()
    choose(program)
    const detection = gate()
    state.detecting = detection.opened
    const starts = [1, 2, 3].map(() => agents.ensureReady('codex'))
    detection.open()
    const runtimes = await Promise.all(starts)
    expect(launches).toHaveLength(1)
    expect(new Set(runtimes).size).toBe(1)
  })

  it('looks for a picked program that has gone, then starts once', async () => {
    const { agents, launches, state, root, program, choose } = await setUp()
    choose(program)
    await agents.detectAll()
    const before = state.detections
    await rm(program)
    state.program = path.join(root, 'moved')
    const [first, second] = await Promise.all([
      agents.ensureReady('codex'),
      agents.ensureReady('codex'),
    ])
    expect(state.detections).toBeGreaterThan(before)
    expect(launches.map((launch) => launch.command)).toEqual([state.program])
    expect(second).toBe(first)
  })

  it('gives every caller the error of the one start, and starts again after it', async () => {
    const { agents, launches, state } = await setUp()
    state.failure = 'broken'
    const errors = await Promise.all([
      messageOf(agents.ensureReady('codex')),
      messageOf(agents.ensureReady('codex')),
    ])
    expect(launches).toHaveLength(1)
    expect(errors[0]).toMatch(/^HostError: .*broken/)
    expect(errors[1]).toBe(errors[0])
    state.failure = null
    await agents.retry('codex')
    const [first, second] = await Promise.all([
      agents.ensureReady('codex'),
      agents.ensureReady('codex'),
    ])
    expect(launches).toHaveLength(2)
    expect(second).toBe(first)
  })

  it('replaces a process whose connection closed once', async () => {
    const { agents, launches } = await setUp()
    await agents.ensureReady('codex')
    launches[0]!.closed = true
    const [first, second] = await Promise.all([
      agents.ensureReady('codex'),
      agents.ensureReady('codex'),
    ])
    expect(launches.map((launch) => launch.stopped)).toEqual([true, false])
    expect(second).toBe(first)
  })

  it('waits for a stop in progress, then starts once', async () => {
    const { agents, launches } = await setUp()
    await agents.ensureReady('codex')
    const stopping = agents.stop('codex')
    const [first, second] = await Promise.all([
      agents.ensureReady('codex'),
      agents.ensureReady('codex'),
    ])
    await stopping
    expect(launches.map((launch) => launch.stopped)).toEqual([true, false])
    expect(second).toBe(first)
  })

  it('does not start an agent turned off while its picked program is looked for', async () => {
    const { agents, launches, state, root, program, choose } = await setUp()
    choose(program)
    await agents.detectAll()
    await rm(program)
    state.program = path.join(root, 'moved')
    const detection = gate()
    state.detecting = detection.opened
    const before = state.detections
    const start = messageOf(agents.ensureReady('codex'))
    while (state.detections === before) await new Promise((resolve) => setTimeout(resolve, 1))
    state.settings = { ...state.settings, disabledAgents: ['codex'] }
    detection.open()
    expect(await start).toMatch(/^HostError/)
    expect(launches).toHaveLength(0)
    // Turned on again, it starts: being turned off was no failed start.
    state.settings = { ...state.settings, disabledAgents: [] }
    await agents.ensureReady('codex')
    expect(launches).toHaveLength(1)
  })

  it('starts nothing once the host is quitting', async () => {
    const { agents, launches, state } = await setUp()
    const detection = gate()
    state.detecting = detection.opened
    const start = messageOf(agents.ensureReady('codex'))
    await agents.stopAll()
    detection.open()
    expect(await start).toMatch(/^HostError/)
    expect(launches).toHaveLength(0)
  })
})
