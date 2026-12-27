// A kept model list of an agent that no file and no check of its own covers, over a fake ACP agent.

import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { AgentOptionsStore, hasModelOption, type AgentOptionsFile } from '../agent-options'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { KIMI } from '../agents/kimi'
import { QODER } from '../agents/qoder'
import type { AgentDriver } from '../driver'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import type { JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const modelOption = (models: readonly string[]) => ({
  type: 'select' as const,
  id: 'model',
  name: 'Model',
  category: 'model' as const,
  currentValue: models[0]!,
  options: models.map((value) => ({ value, name: value })),
})

/** An agent with a list kept `age` ago, which does not run. */
async function setup(id: 'qoder' | 'kimi' = 'qoder', { deletes = true, age = 6 * DAY } = {}) {
  const dir = await tempFolder('kettu-stale-lists-')
  const vendor = {
    models: ['auto', 'lite', 'kmodel'],
    fail: null as null | 'offline' | 'signed-out' | 'start' | 'no-models',
  }
  const seen = { launches: 0, opened: [] as string[], deleted: [] as string[] }
  let saved: AgentOptionsFile = {
    version: 1,
    agents: {
      [id]: {
        agentId: id,
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'auto',
            choices: ['auto', 'lite'].map((value) => ({ value, name: value })),
          },
        ],
        levels: {},
        remembered: { model: 'lite' },
        pinned: ['lite'],
        observedAt: Date.now() - age,
      },
    } as AgentOptionsFile['agents'],
  }
  const store = new AgentOptionsStore({
    file: {
      load: async () => saved,
      save: (next: AgentOptionsFile) => {
        saved = next
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>,
    changed: () => {},
  })
  await store.load()

  const app = () =>
    agent({ name: id })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: id, version: '1.2.3' },
        agentCapabilities: {
          sessionCapabilities: { close: {}, list: {}, ...(deletes ? { delete: {} } : {}) },
        },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        if (vendor.fail === 'offline') throw new RequestError(-32603, 'fetch failed')
        if (vendor.fail === 'signed-out') throw RequestError.authRequired()
        const sessionId = `s-${seen.opened.length + 1}`
        seen.opened.push(sessionId)
        return {
          sessionId,
          configOptions: vendor.fail === 'no-models' ? [] : [modelOption(vendor.models)],
        }
      })
      .onRequest(methods.agent.session.delete, ({ params }) => {
        seen.deleted.push(params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.close, () => ({}))
  const driver: AgentDriver = {
    kind: 'process',
    connect: (_transport, { def, hooks }) => {
      if (vendor.fail === 'start') throw new Error('did not start')
      return AcpConnection.connect(inProcessTransport(app()), {
        ...hooks,
        agentId: def.id,
        name: def.name,
      })
    },
  }
  const settings = {
    ...DEFAULT_SETTINGS,
    initialSetupDone: true,
    agents: { [id]: { enabled: true } },
  } as unknown as HostSettings
  const program = path.join(dir, id)
  const agents = new AgentManager({
    catalog: [id === 'qoder' ? QODER : KIMI],
    platform: process.platform === 'win32' ? 'win32' : process.platform,
    nodeRuntime: { command: process.execPath, env: {} },
    appVersion: '0.1.100',
    env: new EnvironmentService({
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: dir, HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: process.execPath }),
    }),
    diagnostics: new Diagnostics(),
    detect: async () => ({
      state: 'available',
      spec: {
        command: program,
        args: ['--acp'],
        env: {},
        shell: false,
        display: { command: program, args: ['--acp'], env: {} },
      },
      adapter: null,
      cli: { path: program, version: '1.2.3', variable: null, problem: null },
    }),
    launcher: {
      launch: (): SpawnedAgent => {
        seen.launches++
        let end!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (end = resolve))
        const stop = async (): Promise<ExitInfo> => {
          end({ code: 0, signal: null })
          return exited
        }
        return {
          pid: 9_000 + seen.launches,
          startedAt: Date.now(),
          transport: {},
          child: {},
          exited,
          hasExited: false,
          stop,
          kill: async () => void (await stop()),
        } as unknown as SpawnedAgent
      },
    },
    drivers: { acp: driver, 'acp-providers': driver, 'acp-folders': driver },
    settings: () => settings,
    reportsDir: path.join(dir, 'reports'),
    adaptersDir: dir,
    probeCli: async () => ({ version: '1.2.3' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: (agentId: AgentId) => store.known(agentId),
    optionsMeta: (agentId: AgentId) => {
      const entry = store.get(agentId)
      return entry
        ? {
            observedAt: entry.observedAt,
            configFingerprint: store.configFingerprint(agentId),
            hasModelOption: hasModelOption(entry.config),
            config: entry.config,
          }
        : null
    },
    optionsFingerprintSeen: (agentId, mark) => store.setConfigFingerprint(agentId, mark),
    optionsSeen: (agentId, config, folder, levels, speeds, options) => {
      store.started(agentId, config, folder, levels, speeds, options)
    },
    configChanged: () => {},
  }
  cleanup.push(() => agents.stopAll())

  const modelsIn = (options: ReturnType<typeof store.get> | undefined) =>
    options?.config.find((option) => option.category === 'model')?.choices?.map((c) => c.value)
  return {
    agents,
    program,
    vendor,
    seen,
    store,
    kept: () => modelsIn(store.get(id)),
    saved: () => modelsIn(saved.agents[id]),
    /** What `list_agents` does before it answers from the store. */
    listAgents: async () => {
      if (await agents.hasStaleConfigOptions(id)) await agents.readFirstOptions(id).catch(() => {})
    },
    /** The look the app takes by itself every half an hour, for `ms`; the starts it led to. */
    watch: async (ms: number) => {
      const before = seen.launches
      for (let passed = 0; passed < ms; passed += 30 * MINUTE) {
        vi.setSystemTime(Date.now() + 30 * MINUTE)
        await agents.refreshStaleConfigOptions()
        await agents.readOptions(id)
        if (agents.runtime(id)) await agents.stop(id)
      }
      return seen.launches - before
    },
  }
}

const cleanup: (() => Promise<void>)[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  vi.useRealTimers()
})

describe('a model list kept for days', () => {
  it.each(['qoder', 'kimi'] as const)(
    'of %s is read again in the background, in memory and on disk',
    async (id) => {
      const run = await setup(id)
      await run.agents.detectAll()
      await run.agents.refreshStaleConfigOptions()
      await vi.waitFor(() => expect(run.kept()).toEqual(['auto', 'lite', 'kmodel']))
      expect(run.saved()).toEqual(['auto', 'lite', 'kmodel'])
      // The session it was read in is gone from the agent.
      await vi.waitFor(() => expect(run.seen.deleted).toEqual(run.seen.opened))
      expect(await run.agents.hasStaleConfigOptions(id)).toBe(false)
    },
  )

  it('is current in the answer of list_agents, and after a refresh by hand', async () => {
    const run = await setup()
    await run.listAgents()
    expect(run.kept()).toEqual(['auto', 'lite', 'kmodel'])
    expect(run.saved()).toEqual(run.kept())
    run.vendor.models = [...run.vendor.models, 'newest']
    vi.setSystemTime(Date.now() + MINUTE)
    expect(await run.agents.refreshOptions('qoder')).toBe('read')
    expect(run.kept()).toContain('newest')
    expect(run.saved()).toEqual(run.kept())
  })

  it("is read again once the agent's program was replaced, and not before", async () => {
    const run = await setup()
    await writeFile(run.program, 'one')
    await run.listAgents()
    run.vendor.models = [...run.vendor.models, 'newest']
    const { launches } = run.seen
    await run.agents.refreshStaleConfigOptions()
    expect(await run.agents.hasStaleConfigOptions('qoder')).toBe(false)
    expect(run.seen.launches).toBe(launches)

    await writeFile(run.program, 'another version')
    await run.agents.refreshStaleConfigOptions()
    await vi.waitFor(() => expect(run.kept()).toContain('newest'))
    expect(await run.agents.hasStaleConfigOptions('qoder')).toBe(false)
  })

  it("keeps the user's own model and pins when the vendor's default changes", async () => {
    const run = await setup()
    await run.listAgents()
    run.vendor.models = ['kmodel', 'auto', 'lite']
    vi.setSystemTime(Date.now() + 7 * HOUR)
    await run.listAgents()
    expect(run.store.get('qoder')).toMatchObject({
      remembered: { model: 'lite' },
      pinned: ['lite'],
    })
  })

  it('stays when the agent opens no session it can take back', async () => {
    const run = await setup('qoder', { deletes: false })
    await run.listAgents()
    expect(run.seen.opened).toEqual([])
    expect(run.kept()).toEqual(['auto', 'lite'])
    // Nor is it started again to find that out.
    expect(await run.watch(DAY)).toBe(0)
  })
})

describe('after a read that failed', () => {
  it.each(['offline', 'start', 'no-models'] as const)(
    'waits longer each time (%s), and reads once it can',
    async (fail) => {
      const run = await setup()
      run.vendor.fail = fail
      await run.listAgents()
      expect(run.agents.status('qoder').state).not.toBe('failed')
      expect(await run.agents.hasStaleConfigOptions('qoder')).toBe(false)
      expect(run.kept()).toEqual(['auto', 'lite'])
      if (run.agents.runtime('qoder')) await run.agents.stop('qoder')
      // A day without an answer: at first soon again, then no more often than a list expires.
      expect(await run.watch(DAY)).toBeLessThanOrEqual(8)
      run.vendor.fail = null
      expect(await run.watch(6 * HOUR + 30 * MINUTE)).toBeGreaterThan(0)
      expect(run.kept()).toEqual(['auto', 'lite', 'kmodel'])
    },
  )

  it('does not start an agent that is signed out again', async () => {
    const run = await setup()
    run.vendor.fail = 'signed-out'
    await run.listAgents()
    expect(run.agents.status('qoder').signIn).toBe('required')
    if (run.agents.runtime('qoder')) await run.agents.stop('qoder')
    expect(await run.watch(DAY)).toBe(0)
  })
})

it('never starts an agent that no list is kept for', async () => {
  const run = await setup()
  Object.assign(run.agents.hooks, { optionsKnown: () => false, optionsMeta: () => null })
  expect(await run.watch(DAY)).toBe(0)
})
