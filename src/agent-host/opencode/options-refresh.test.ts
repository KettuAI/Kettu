import { chmod, mkdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import { AgentManager } from '../agents'
import { OPENCODE } from '../agents/opencode'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { HostedContext, HostedDriver } from '../driver'
import { pathKey } from '../paths'
import { settingsTargets } from '../prepared'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { SessionTools } from '../session-tools'
import { EnvironmentService } from '../shell-env'
import { returnedFile, sessionsFile, type JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'
import { OpenCodeFolders } from './folders'
import type { RunningServer } from './server'
import { CWD, FakeServer } from './testing'

const PLATFORM = process.platform as Platform

interface ModelChoice {
  value: string
  name: string
}

function modelConfig(choices: readonly ModelChoice[]): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: choices[0]!.value,
      choices: choices.map(({ value, name }) => ({ value, name })),
    },
  ]
}

function makeSettings(program: string): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { opencode: { enabled: true, binaryPath: program } },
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
}

const managers: AgentManager[] = []
const sessionManagers: SessionManager[] = []
const openFolders: OpenCodeFolders[] = []

afterEach(async () => {
  for (const folders of openFolders.splice(0)) folders.close()
  for (const sm of sessionManagers.splice(0)) {
    sm.shutdown()
    await sm.flush()
  }
  for (const mgr of managers.splice(0)) await mgr.stopAll()
})

interface FakeOpenCodeEnv {
  root: string
  home: string
  configDir: string
  agents: AgentManager
  options: AgentOptionsStore
  savedFiles: AgentOptionsFile[]
  setLiveSessions: (live: number, active?: number) => void
  counts: () => {
    starts: number
    stops: number
    newSessions: number
    removedHidden: number
  }
}

async function createOpenCodeEnv(input: {
  home?: string
  env?: Record<string, string | undefined>
  initialOptionsFile?: AgentOptionsFile
  /** Models loaded when an OpenCode process starts (simulates process-startup config caching). */
  loadModelsAtStart: () => Promise<ModelChoice[]>
  /** Optional dynamic models returned by an already-running process on session/new. */
  loadModelsOnSession?: (processModels: ModelChoice[]) => Promise<ModelChoice[]>
}): Promise<FakeOpenCodeEnv> {
  const root = await tempFolder('kettu-opencode-refresh-')
  const home = input.home ?? path.join(root, 'home')
  const configDir = path.join(home, '.config', 'opencode')
  await mkdir(configDir, { recursive: true })
  const program = path.join(root, PLATFORM === 'win32' ? 'opencode.cmd' : 'opencode')
  await writeFile(program, '')
  await chmod(program, 0o755)

  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings(program)
  const savedFiles: AgentOptionsFile[] = []
  const file = {
    load: async (): Promise<AgentOptionsFile> =>
      input.initialOptionsFile
        ? structuredClone(input.initialOptionsFile)
        : { version: 1, agents: {} },
    save: (data: AgentOptionsFile) => savedFiles.push(structuredClone(data)),
    flush: async () => {},
  } as unknown as JsonFile<AgentOptionsFile>
  const options = new AgentOptionsStore({ file, changed: () => {} })
  await options.load()

  let starts = 0
  let stops = 0
  let newSessions = 0
  let removedHidden = 0
  let sessionSeq = 0
  let liveCount = 0
  let activeCount = 0

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: () => {
      let resolveClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      let isClosed = false
      let startupModels: ModelChoice[] = []
      const connection = {
        closed,
        get isClosed() {
          return isClosed
        },
        unpromptedSessions: true,
        hiddenSessions: true,
        close: () => {
          if (isClosed) return
          isClosed = true
          stops += 1
          resolveClosed()
        },
        initialize: async () => {
          starts += 1
          startupModels = await input.loadModelsAtStart()
          return {
            version: '2.4.2',
            capabilities: {
              loadSession: false,
              listSessions: false,
              resumeSession: false,
              closeSession: true,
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
          newSessions += 1
          const models = input.loadModelsOnSession
            ? await input.loadModelsOnSession(startupModels)
            : startupModels
          return {
            sessionId: `oc-${++sessionSeq}`,
            config: modelConfig(models),
          }
        },
        closeSession: async () => {},
        removeHidden: async () => {
          removedHidden += 1
        },
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        rootOf: (id: string) => id,
      } as unknown as AgentConnection
      return connection
    },
  }

  const agents = new AgentManager({
    catalog: [OPENCODE],
    platform: PLATFORM,
    nodeRuntime,
    appVersion: '0.0.0-test',
    homeDir: home,
    env: new EnvironmentService({
      platform: PLATFORM,
      nodeRuntime,
      baseEnv: { PATH: '', ...(input.env ?? {}) },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: null }),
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
    drivers: { 'opencode-server': driver },
    probeCli: async () => ({ version: '2.4.2' }),
    fetchLatest: async () => {
      throw new Error('offline')
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    ...agents.hooks,
    liveSessions: () => liveCount,
    activeSessions: () => activeCount,
    optionsKnown: (id) => options.known(id),
    optionsMeta: (id) => {
      const entry = options.get(id)
      if (!entry) return null
      return {
        observedAt: entry.observedAt,
        configFingerprint: options.configFingerprint(id),
      }
    },
    optionsFingerprintSeen: (id, fp) => {
      options.setConfigFingerprint(id, fp)
    },
    optionsSeen: (id, config, folder) => {
      options.started(id, config, pathKey(folder, PLATFORM))
    },
  }
  managers.push(agents)
  await agents.list()

  return {
    root,
    home,
    configDir,
    agents,
    options,
    savedFiles,
    setLiveSessions: (live, active = live) => {
      liveCount = live
      activeCount = active
    },
    counts: () => ({ starts, stops, newSessions, removedHidden }),
  }
}

async function readModelsFromFile(file: string): Promise<ModelChoice[]> {
  const { readFile } = await import('node:fs/promises')
  const raw = await readFile(file, 'utf8').catch(() => null)
  const base: ModelChoice[] = [{ value: 'builtin/default', name: 'Default' }]
  if (!raw) return base
  const parsed = JSON.parse(raw) as {
    provider?: Record<string, { models?: Record<string, { name?: string }> }>
  }
  for (const [providerId, provider] of Object.entries(parsed.provider ?? {})) {
    for (const [modelId, model] of Object.entries(provider.models ?? {})) {
      base.push({ value: `${providerId}/${modelId}`, name: model.name ?? modelId })
    }
  }
  return base
}

function modelIds(options: AgentOptionsStore): string[] {
  const opt = options.get('opencode')?.config.find((item) => item.category === 'model')
  return opt?.choices?.map((choice) => choice.value) ?? []
}

describe('OpenCode model cache auto-refresh on config changes (#4012)', () => {
  it('starts a stopped OpenCode runtime when opencode.json changes and stays idle when unchanged', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.json')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    // Initial cache read populates built-in model, then runtime stops (simulating idle exit).
    await env.agents.readFirstOptions('opencode')
    expect(modelIds(env.options)).toEqual(['builtin/default'])
    await env.agents.stop('opencode')
    expect(env.counts()).toEqual({ starts: 1, stops: 1, newSessions: 1, removedHidden: 1 })

    // Unchanged config does NOT start OpenCode on readOptions.
    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(false)
    await env.agents.readOptions('opencode')
    expect(env.counts().starts).toBe(1)

    // User adds a custom provider with models to opencode.json.
    await writeFile(
      configFile,
      JSON.stringify({
        provider: {
          custom: {
            models: {
              'model-a': { name: 'Model A' },
              'model-b': { name: 'Model B' },
            },
          },
        },
      }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await env.agents.readOptions('opencode')

    expect(env.counts().starts).toBe(2)
    expect(modelIds(env.options)).toEqual(['builtin/default', 'custom/model-a', 'custom/model-b'])
    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(false)
  })

  it('restarts a running idle OpenCode runtime when opencode.jsonc changes', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.jsonc')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    await env.agents.readFirstOptions('opencode')
    expect(modelIds(env.options)).toEqual(['builtin/default'])
    expect(env.counts().starts).toBe(1)
    expect(env.counts().stops).toBe(0)

    // Unchanged config reuses the running runtime without restarting.
    await env.agents.readOptions('opencode')
    expect(env.counts().starts).toBe(1)
    expect(env.counts().stops).toBe(0)

    // Edit opencode.jsonc atomically while OpenCode is running and idle.
    const tmp = `${configFile}.tmp`
    await writeFile(
      tmp,
      JSON.stringify({
        provider: {
          local: {
            models: { 'qwen-custom': { name: 'Qwen Custom' } },
          },
        },
      }),
      'utf8',
    )
    await rename(tmp, configFile)

    await env.agents.readOptions('opencode')

    expect(env.counts().stops).toBe(1)
    expect(env.counts().starts).toBe(2)
    expect(modelIds(env.options)).toEqual(['builtin/default', 'local/qwen-custom'])
  })

  it('does not disrupt active user sessions on config edit and refreshes once idle', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.json')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    await env.agents.readFirstOptions('opencode')
    expect(env.counts().starts).toBe(1)

    // Simulate an active user session running on OpenCode.
    env.setLiveSessions(1, 1)

    await writeFile(
      configFile,
      JSON.stringify({
        provider: {
          acme: { models: { 'acme-1': { name: 'Acme 1' } } },
        },
      }),
      'utf8',
    )

    // First readOptions probes without stopping the active process.
    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await env.agents.readOptions('opencode')
    expect(env.counts().stops).toBe(0)
    expect(env.counts().starts).toBe(1)
    expect(env.counts().newSessions).toBe(2)
    // Repeated checks while the same edit is pending and active sessions stay open do not spam probes.
    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(false)

    // Once the active session finishes, sessionsChanged flushes the pending restart and refreshes models.
    env.setLiveSessions(0, 0)
    env.agents.sessionsChanged('opencode')

    await vi.waitFor(
      () => {
        expect(env.counts().stops).toBe(1)
        expect(env.counts().starts).toBe(2)
        expect(modelIds(env.options)).toEqual(['builtin/default', 'acme/acme-1'])
      },
      { timeout: 3000 },
    )
  })

  it('refreshes via readFirstOptions even when options are already cached if OPENCODE_CONFIG changed', async () => {
    const customDir = await tempFolder('kettu-opencode-custom-cfg-')
    const customFile = path.join(customDir, 'my-opencode.json')
    await writeFile(customFile, JSON.stringify({ provider: {} }), 'utf8')

    const env = await createOpenCodeEnv({
      env: { OPENCODE_CONFIG: customFile },
      loadModelsAtStart: () => readModelsFromFile(customFile),
    })

    await env.agents.readFirstOptions('opencode')
    expect(modelIds(env.options)).toEqual(['builtin/default'])

    await writeFile(
      customFile,
      JSON.stringify({
        provider: {
          corp: { models: { 'corp-pro': { name: 'Corp Pro' } } },
        },
      }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await env.agents.readFirstOptions('opencode')

    expect(env.counts().stops).toBe(1)
    expect(env.counts().starts).toBe(2)
    expect(modelIds(env.options)).toEqual(['builtin/default', 'corp/corp-pro'])
  })

  it('detects edits made while Kettu was closed using persisted fingerprints and legacy observedAt fallback', async () => {
    const sharedHome = await tempFolder('kettu-opencode-restart-home-')
    const configDir = path.join(sharedHome, '.config', 'opencode')
    await mkdir(configDir, { recursive: true })
    const configFile = path.join(configDir, 'opencode.json')
    await writeFile(
      configFile,
      JSON.stringify({
        provider: { old: { models: { 'old-1': { name: 'Old 1' } } } },
      }),
      'utf8',
    )

    // Run 1: observe initial options and persist configFingerprints.
    const run1 = await createOpenCodeEnv({
      home: sharedHome,
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    await run1.agents.readFirstOptions('opencode')
    expect(modelIds(run1.options)).toEqual(['builtin/default', 'old/old-1'])
    const saved = run1.savedFiles.at(-1)!
    expect(saved.configFingerprints?.opencode).toBeTruthy()
    await run1.agents.stopAll()

    // While host is closed, user deletes opencode.json (no newer mtime, only persisted fingerprint catches it).
    await rm(configFile)

    // Run 2: reloads saved AgentOptionsFile with persisted configFingerprint -> detects removal!
    const run2 = await createOpenCodeEnv({
      home: sharedHome,
      initialOptionsFile: saved,
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    expect(await run2.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await run2.agents.readOptions('opencode')
    expect(modelIds(run2.options)).toEqual(['builtin/default'])
    await run2.agents.stopAll()

    // Run 3: legacy agent-options.json (no configFingerprints) where opencode.json was edited after observedAt.
    const pastObservedAt = Date.now() - 60_000
    const legacyFile: AgentOptionsFile = {
      version: 1,
      agents: {
        opencode: {
          agentId: 'opencode',
          config: modelConfig([{ value: 'builtin/default', name: 'Default' }]),
          levels: {},
          remembered: {},
          observedAt: pastObservedAt,
        },
      },
    }
    await writeFile(
      configFile,
      JSON.stringify({
        provider: { fresh: { models: { 'fresh-1': { name: 'Fresh 1' } } } },
      }),
      'utf8',
    )
    const futureSec = Math.floor(Date.now() / 1000) + 10
    await utimes(configFile, futureSec, futureSec)

    const run3 = await createOpenCodeEnv({
      home: sharedHome,
      initialOptionsFile: legacyFile,
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    expect(await run3.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await run3.agents.readOptions('opencode')
    expect(modelIds(run3.options)).toEqual(['builtin/default', 'fresh/fresh-1'])
  })

  it('replaces a held prepared session and restarts idle OpenCode when opencode.json changes', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.json')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    const repo = path.join(env.root, 'repo')
    const stateDir = path.join(env.root, 'state')
    await mkdir(repo, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const projects = {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects
    const scratch = { contains: () => false } as unknown as ScratchFolders
    const events = new Proxy({} as Partial<SessionEvents>, {
      get: () => () => {},
    }) as SessionEvents

    const sessions = new SessionManager({
      platform: PLATFORM,
      agents: env.agents,
      projects,
      scratch,
      file: sessionsFile(stateDir, () => {}),
      returned: returnedFile(stateDir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(stateDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      options: env.options,
      settingsTargets: (id, folder) =>
        settingsTargets(id, folder, () => undefined, env.home, PLATFORM),
    })
    sessionManagers.push(sessions)
    await sessions.load()

    const first = await sessions.prepare({ agentId: 'opencode', projectPath: repo }, 'win-1')
    expect(
      first.prepared?.config.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['builtin/default'])
    expect(env.counts().starts).toBe(1)

    // Modify opencode.json and call prepare again (even without replace: true).
    await writeFile(
      configFile,
      JSON.stringify({
        provider: {
          custom: { models: { 'm-new': { name: 'M New' } } },
        },
      }),
      'utf8',
    )

    const second = await sessions.prepare({ agentId: 'opencode', projectPath: repo }, 'win-1')
    expect(second.id).not.toBe(first.id)
    expect(env.counts().stops).toBe(1)
    expect(env.counts().starts).toBe(2)
    expect(
      second.prepared?.config.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['builtin/default', 'custom/m-new'])
    expect(modelIds(env.options)).toEqual(['builtin/default', 'custom/m-new'])
  })

  it('refreshes stale OpenCode options automatically during list_agents', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.json')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    await env.agents.readFirstOptions('opencode')
    expect(modelIds(env.options)).toEqual(['builtin/default'])

    // Edit opencode.json with new custom models.
    await writeFile(
      configFile,
      JSON.stringify({
        provider: {
          custom: { models: { 'x-1': { name: 'X 1' }, 'x-2': { name: 'X 2' } } },
        },
      }),
      'utf8',
    )

    const tools = new SessionTools({
      info: () => ({ id: 'caller', agentId: 'claude-code', projectPath: env.root }),
      list: () => [],
      listAll: () => [],
      lastReply: () => null,
      rename: () => {},
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: () => {},
      markRead: () => ({ cleared: false, attention: 'none', when: 'now' }),
      start: async () => '',
      carried: () => ({}),
      agentOptions: (id: AgentId) => env.options.get(id),
      optionsStale: (id: AgentId) => env.agents.hasStaleConfigOptions(id),
      readOptions: (id: AgentId) => env.agents.readFirstOptions(id),
      choices: async () => ({ model: null, effort: null }),
      held: () => false,
      send: async () => ({ delivered: 'queued' }),
      stop: async () => ({ stopped: true, cascaded: 0 }),
      beginStop: () => ({ stopId: '' }),
      finishStop: () => {},
      cancelStop: () => {},
      dropPendingReports: () => {},
      started: () => [],
      usages: () => new Map(),
      limits: () => ({ maxSessions: 10, maxDepth: 3, perDay: 10 }),
      name: () => 'caller',
      agentName: () => 'Claude Code',
      agentLabel: (id: AgentId) => id,
      agents: () => env.agents.statuses(),
      roles: () => [],
      role: () => null,
      history: () => [],
      mode: () => null,
      starterRank: () => null,
      modes: async () => [],
      defaultMode: () => null,
    } as unknown as ConstructorParameters<typeof SessionTools>[0])

    const answer = await tools.call({ sessionId: 'caller', project: env.root }, 'list_agents', {
      agent: 'opencode',
    })
    const structured = answer.structuredContent as {
      agents: { id: string; models?: { id: string }[] }[]
    }
    expect(structured.agents[0]?.models?.map((m) => m.id)).toEqual([
      'builtin/default',
      'custom/x-1',
      'custom/x-2',
    ])
  })

  it('auto-refreshes cached models in the background when startOpenCodeConfigWatch observes opencode.json edits', async () => {
    let configFile = ''
    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(configFile),
    })
    configFile = path.join(env.configDir, 'opencode.json')
    await writeFile(configFile, JSON.stringify({ provider: {} }), 'utf8')

    await env.agents.readFirstOptions('opencode')
    await env.agents.stop('opencode')
    expect(modelIds(env.options)).toEqual(['builtin/default'])

    env.agents.startOpenCodeConfigWatch()
    // Let OS directory watcher attach before replacing the config file.
    await new Promise((resolve) => setTimeout(resolve, 150))

    const tmp = `${configFile}.tmp`
    await writeFile(
      tmp,
      JSON.stringify({
        provider: {
          watched: { models: { 'auto-1': { name: 'Auto 1' } } },
        },
      }),
      'utf8',
    )
    await rename(tmp, configFile)

    await vi.waitFor(
      () => {
        expect(modelIds(env.options)).toEqual(['builtin/default', 'watched/auto-1'])
      },
      { timeout: 4000 },
    )
  })

  it('invalidates cached folder offers in OpenCodeFolders immediately', async () => {
    const server = new FakeServer()
    const context = {
      def: { id: 'opencode', name: 'OpenCode' },
      env: { PATH: '/usr/bin' },
      hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
    } as unknown as HostedContext
    const folders = new OpenCodeFolders(context, async () => {
      const running: RunningServer = {
        api: server.api,
        version: '2.4.2',
        exited: new Promise(() => {}),
        stop: () => {},
      }
      return running
    })
    openFolders.push(folders)
    await folders.initialize('0.0.0')

    const first = await folders.newSession(CWD, {})
    const firstModels = first.config
      .find((o) => o.category === 'model')
      ?.choices?.map((c) => c.value)
    expect(firstModels).not.toContain('custom/new-model')

    // Add a model on the server side within OFFER_TTL_MS and invalidate cached offers.
    server.on('GET', /^\/api\/model\?/, () => ({
      data: [
        { id: 'deepseek-flash', providerID: 'deepseek', name: 'DeepSeek Flash' },
        { id: 'new-model', providerID: 'custom', name: 'New Model' },
      ],
    }))
    folders.invalidateOffers(CWD)

    const second = await folders.newSession(CWD, {})
    const secondModels = second.config
      .find((o) => o.category === 'model')
      ?.choices?.map((c) => c.value)
    expect(secondModels).toContain('custom/new-model')
  })

  it('detects project-level opencode.json changes when refreshing options for that folder', async () => {
    const repo = await tempFolder('kettu-opencode-project-')
    const projectConfig = path.join(repo, 'opencode.json')
    await writeFile(projectConfig, JSON.stringify({ provider: {} }), 'utf8')

    const env = await createOpenCodeEnv({
      loadModelsAtStart: () => readModelsFromFile(projectConfig),
    })

    await env.agents.readConfig('opencode', repo)
    expect(modelIds(env.options)).toEqual(['builtin/default'])
    expect(env.counts().starts).toBe(1)

    // Unchanged project config does not trigger staleness.
    expect(await env.agents.hasStaleConfigOptions('opencode', repo)).toBe(false)

    // Editing the project opencode.json invalidates options for that folder and restarts idle OpenCode.
    await writeFile(
      projectConfig,
      JSON.stringify({
        provider: {
          repoProvider: { models: { 'repo-m1': { name: 'Repo M1' } } },
        },
      }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('opencode', repo)).toBe(true)
    await env.agents.readOptions('opencode', repo)

    expect(env.counts().stops).toBe(1)
    expect(env.counts().starts).toBe(2)
    expect(modelIds(env.options)).toEqual(['builtin/default', 'repoProvider/repo-m1'])
  })
})
