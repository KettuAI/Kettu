import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from './agent-options'
import type { AgentManager } from './agents'
import { Diagnostics } from './diagnostics'
import { settingsTargets, watchSettings } from './prepared'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager, type SessionEvents } from './sessions'
import { returnedFile, sessionsFile } from './storage'

interface PiModelSpec {
  value: string
  name: string
}

let dir: string
const cleanups: (() => void)[] = []
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-prepared-')))
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

const noopLog = (): void => {}
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// Lets macOS FSEvents flush prior writes and finish starting newly attached watchers.
const settleFs = (): Promise<void> => delay(150)

async function atomicReplace(file: string, content: string): Promise<void> {
  const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, content, 'utf8')
  await rename(temp, file)
}

function piConfig(
  models: readonly PiModelSpec[],
  modelValue: string,
  levelValue: string,
): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: modelValue,
      choices: models.map(({ value, name }) => ({ value, name })),
    },
    {
      id: 'thought_level',
      name: 'Thinking level',
      category: 'thought_level',
      type: 'select',
      value: levelValue,
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

async function createPreparedHarness(input: {
  agentId?: AgentId
  home: string
  repo: string
  env?: Record<string, string | undefined>
  chosen?: string | null
  readModels: () => Promise<readonly PiModelSpec[]>
}) {
  const agentId: AgentId = input.agentId ?? 'pi'
  const platform = process.platform as Platform
  const stateDir = path.join(dir, 'state')
  await mkdir(stateDir, { recursive: true })

  const options = new AgentOptionsStore({
    file: agentOptionsFile(stateDir, noopLog),
    changed: () => {},
  })
  await options.load()

  let seq = 0
  const sessionState = new Map<
    string,
    { models: readonly PiModelSpec[]; model: string; level: string }
  >()
  const summaries: SessionSummary[] = []
  const newSession = vi.fn(async () => {
    const models = await input.readModels()
    const sessionId = `pi-acp-${++seq}`
    const model = models[0]!.value
    const level = 'medium'
    sessionState.set(sessionId, { models, model, level })
    return { sessionId, config: piConfig(models, model, level) }
  })
  const setConfigOption = vi.fn(
    async (sessionId: string, optionId: string, value: string | boolean) => {
      const state = sessionState.get(sessionId)
      if (!state) throw new Error(`Unknown session ${sessionId}`)
      if (optionId === 'model') state.model = String(value)
      if (optionId === 'thought_level') state.level = String(value)
      return piConfig(state.models, state.model, state.level)
    },
  )
  const closeSession = vi.fn(async (sessionId: string) => {
    sessionState.delete(sessionId)
  })
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    newSession,
    setConfigOption,
    closeSession,
    prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
    cancel: async () => {},
  }
  const runtime = {
    agentId,
    init: {
      capabilities: {
        closeSession: true,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }
  const agents = {
    has: () => true,
    assertEnabled: () => {},
    name: () => 'Pi',
    isDisabled: () => false,
    signedIn: () => {},
    authRequired: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: string, config: unknown[]) => config,
    status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
    hasContext: () => false,
    refreshLimits: async () => {},
    whileOpening: (_id: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
  } as unknown as AgentManager

  const projects = {
    list: () => [],
    resolveDirectory: async (folder: string) => folder,
    add: async () => {},
  } as unknown as Projects

  const scratch = { contains: () => false } as unknown as ScratchFolders
  const events = new Proxy(
    {
      summary: (summary: SessionSummary) => {
        summaries.push(summary)
      },
    } as Partial<SessionEvents>,
    {
      get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
    },
  ) as SessionEvents

  const sessions = new SessionManager({
    platform,
    agents,
    projects,
    scratch,
    file: sessionsFile(stateDir, noopLog),
    returned: returnedFile(stateDir, noopLog),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(stateDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () => ({ startModes: {} }) as never,
    options,
    timings: { settingsDelayMs: 30 },
    settingsTargets: (id, folder) =>
      settingsTargets(id, folder, (name) => input.env?.[name], input.home, platform, input.chosen),
  })
  managers.push(sessions)
  await sessions.load()

  return { sessions, summaries, newSession, setConfigOption, closeSession, options }
}

describe('settingsTargets for Pi config files', () => {
  it('watches both settings.json and models.json in the default Pi config directory', () => {
    const posixTargets = settingsTargets(
      'pi',
      '/work/repo',
      () => undefined,
      '/Users/ada',
      'darwin',
    )
    expect(posixTargets).toEqual([
      { dir: '/Users/ada/.pi/agent', names: ['settings.json', 'models.json'] },
      { dir: '/work/repo', names: ['.pi'] },
      { dir: '/work/repo/.pi', names: ['settings.json'] },
    ])

    const winTargets = settingsTargets(
      'pi',
      'C:\\work\\repo',
      () => undefined,
      'C:\\Users\\ada',
      'win32',
    )
    expect(winTargets).toEqual([
      { dir: 'C:\\Users\\ada\\.pi\\agent', names: ['settings.json', 'models.json'] },
      { dir: 'C:\\work\\repo', names: ['.pi'] },
      { dir: 'C:\\work\\repo\\.pi', names: ['settings.json'] },
    ])
  })

  it('reuses PI_CODING_AGENT_DIR resolution for both settings.json and models.json', () => {
    const absolute = settingsTargets(
      'pi',
      '/work/repo',
      (name) => (name === 'PI_CODING_AGENT_DIR' ? '/opt/custom-pi' : undefined),
      '/Users/ada',
      'darwin',
    )
    expect(absolute[0]).toEqual({
      dir: '/opt/custom-pi',
      names: ['settings.json', 'models.json'],
    })

    const relative = settingsTargets(
      'pi',
      '/work/repo',
      (name) => (name === 'PI_CODING_AGENT_DIR' ? 'profiles/pi-alt' : undefined),
      '/Users/ada',
      'darwin',
    )
    expect(relative[0]).toEqual({
      dir: '/Users/ada/profiles/pi-alt',
      names: ['settings.json', 'models.json'],
    })
  })

  it('supports chosen custom config directories and isolated Pi instances', () => {
    const chosen = settingsTargets(
      'pi~work' as AgentId,
      '/work/repo',
      (name) => (name === 'PI_CODING_AGENT_DIR' ? '/ignored/env-pi' : undefined),
      '/Users/ada',
      'darwin',
      '/custom/isolated-pi',
    )
    expect(chosen[0]).toEqual({
      dir: '/custom/isolated-pi',
      names: ['settings.json', 'models.json'],
    })
  })

  it('does not add models.json to unrelated agents', () => {
    const claude = settingsTargets(
      'claude-code',
      '/work/repo',
      () => undefined,
      '/Users/ada',
      'darwin',
    )
    expect(claude[0]).toEqual({ dir: '/Users/ada/.claude', names: ['settings.json'] })

    const codex = settingsTargets('codex', '/work/repo', () => undefined, '/Users/ada', 'darwin')
    expect(codex[0]).toEqual({ dir: '/Users/ada/.codex', names: ['config.toml'] })
  })
})

describe('watchSettings for Pi models.json atomic replacement', () => {
  it('debounces atomic replacement of models.json and ignores unrelated files', async () => {
    const home = path.join(dir, 'home')
    const piDir = path.join(home, '.pi', 'agent')
    const repo = path.join(dir, 'repo')
    await mkdir(piDir, { recursive: true })
    await mkdir(repo, { recursive: true })
    await writeFile(path.join(piDir, 'models.json'), '{"providers":{}}', 'utf8')
    await settleFs()

    const onChanged = vi.fn()
    const targets = settingsTargets('pi', repo, () => undefined, home, process.platform as Platform)
    const unwatch = watchSettings(targets, onChanged, 40, noopLog)
    cleanups.push(unwatch)

    await writeFile(path.join(piDir, 'unrelated.json'), '{}', 'utf8')
    await delay(120)
    expect(onChanged).not.toHaveBeenCalled()

    await atomicReplace(path.join(piDir, 'models.json'), '{"providers":{"one":{}}}')
    await atomicReplace(path.join(piDir, 'models.json'), '{"providers":{"two":{}}}')

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })
})

describe('Pi prepared session invalidation on models.json atomic replacement', () => {
  it('replaces the prepared session immediately in the default Pi directory and keeps valid draft picks', async () => {
    const home = path.join(dir, 'home')
    const piDir = path.join(home, '.pi', 'agent')
    const repo = path.join(dir, 'repo')
    await mkdir(piDir, { recursive: true })
    await mkdir(repo, { recursive: true })

    let models: PiModelSpec[] = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/beta', name: 'Beta' },
    ]
    const modelsPath = path.join(piDir, 'models.json')
    await writeFile(modelsPath, JSON.stringify({ models }), 'utf8')
    await settleFs()

    const { sessions, summaries, newSession } = await createPreparedHarness({
      home,
      repo,
      readModels: async () => [...models],
    })

    const initial = await sessions.prepare({ agentId: 'pi', projectPath: repo }, 'win-1')
    expect(newSession).toHaveBeenCalledTimes(1)

    await sessions.setConfigOption(initial.id, 'model', 'provider/beta')
    await sessions.setConfigOption(initial.id, 'thought_level', 'high')
    await settleFs()

    models = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/beta', name: 'Beta' },
      { value: 'provider/gamma', name: 'Gamma' },
    ]
    await atomicReplace(modelsPath, JSON.stringify({ models }))

    await vi.waitFor(() => expect(newSession).toHaveBeenCalledTimes(2), { timeout: 3000 })
    await vi.waitFor(
      () => {
        const replaced = summaries.find(
          (summary) => summary.id !== initial.id && summary.prepared && summary.status === 'ready',
        )
        expect(replaced).toBeDefined()
        const modelOption = replaced!.prepared!.config.find((o) => o.id === 'model')
        const levelOption = replaced!.prepared!.config.find((o) => o.id === 'thought_level')
        expect(modelOption?.choices?.map((c) => c.value)).toEqual([
          'provider/alpha',
          'provider/beta',
          'provider/gamma',
        ])
        expect(modelOption?.value).toBe('provider/beta')
        expect(levelOption?.value).toBe('high')
        expect(replaced!.prepared!.notices).toEqual([])
      },
      { timeout: 3000 },
    )
  })

  it('falls back cleanly with a notice when atomic replacement removes the selected draft model', async () => {
    const home = path.join(dir, 'home')
    const piDir = path.join(home, '.pi', 'agent')
    const repo = path.join(dir, 'repo')
    await mkdir(piDir, { recursive: true })
    await mkdir(repo, { recursive: true })

    let models: PiModelSpec[] = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/beta', name: 'Beta' },
    ]
    const modelsPath = path.join(piDir, 'models.json')
    await writeFile(modelsPath, JSON.stringify({ models }), 'utf8')
    await settleFs()

    const { sessions, summaries, newSession } = await createPreparedHarness({
      home,
      repo,
      readModels: async () => [...models],
    })

    const initial = await sessions.prepare({ agentId: 'pi', projectPath: repo }, 'win-1')
    await sessions.setConfigOption(initial.id, 'model', 'provider/beta')
    await settleFs()

    models = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/gamma', name: 'Gamma' },
    ]
    await atomicReplace(modelsPath, JSON.stringify({ models }))

    await vi.waitFor(() => expect(newSession).toHaveBeenCalledTimes(2), { timeout: 3000 })
    await vi.waitFor(
      () => {
        const replaced = summaries.find(
          (summary) => summary.id !== initial.id && summary.prepared && summary.status === 'ready',
        )
        expect(replaced).toBeDefined()
        const modelOption = replaced!.prepared!.config.find((o) => o.id === 'model')
        expect(modelOption?.choices?.map((c) => c.value)).toEqual([
          'provider/alpha',
          'provider/gamma',
        ])
        expect(modelOption?.value).toBe('provider/alpha')
        expect(replaced!.prepared!.notices).toEqual([
          {
            reason: 'not_offered',
            optionId: 'model',
            category: 'model',
            option: 'Model',
            type: 'select',
            wanted: 'Beta',
            actual: 'Alpha',
          },
        ])
      },
      { timeout: 3000 },
    )
  })

  it('watches custom PI_CODING_AGENT_DIR and ignores changes in the default Pi directory', async () => {
    const home = path.join(dir, 'home')
    const defaultPiDir = path.join(home, '.pi', 'agent')
    const customPiDir = path.join(dir, 'custom-pi')
    const repo = path.join(dir, 'repo')
    await mkdir(defaultPiDir, { recursive: true })
    await mkdir(customPiDir, { recursive: true })
    await mkdir(repo, { recursive: true })

    let models: PiModelSpec[] = [{ value: 'provider/alpha', name: 'Alpha' }]
    await writeFile(path.join(defaultPiDir, 'models.json'), JSON.stringify({ models }), 'utf8')
    const customModelsPath = path.join(customPiDir, 'models.json')
    await writeFile(customModelsPath, JSON.stringify({ models }), 'utf8')
    await settleFs()

    const { sessions, summaries, newSession } = await createPreparedHarness({
      home,
      repo,
      env: { PI_CODING_AGENT_DIR: customPiDir },
      readModels: async () => [...models],
    })

    const initial = await sessions.prepare({ agentId: 'pi', projectPath: repo }, 'win-1')
    expect(newSession).toHaveBeenCalledTimes(1)

    // Updating the default directory must not invalidate a session using PI_CODING_AGENT_DIR.
    await atomicReplace(path.join(defaultPiDir, 'models.json'), JSON.stringify({ ignored: true }))
    await delay(120)
    expect(newSession).toHaveBeenCalledTimes(1)

    models = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/custom-new', name: 'Custom New' },
    ]
    await atomicReplace(customModelsPath, JSON.stringify({ models }))

    await vi.waitFor(() => expect(newSession).toHaveBeenCalledTimes(2), { timeout: 3000 })
    await vi.waitFor(
      () => {
        const replaced = summaries.find(
          (summary) => summary.id !== initial.id && summary.prepared && summary.status === 'ready',
        )
        expect(replaced).toBeDefined()
        const modelOption = replaced!.prepared!.config.find((o) => o.id === 'model')
        expect(modelOption?.choices?.map((c) => c.value)).toEqual([
          'provider/alpha',
          'provider/custom-new',
        ])
      },
      { timeout: 3000 },
    )
  })

  it('watches a chosen custom Pi config directory over PI_CODING_AGENT_DIR', async () => {
    const home = path.join(dir, 'home')
    const envPiDir = path.join(dir, 'env-pi')
    const chosenPiDir = path.join(dir, 'chosen-pi')
    const repo = path.join(dir, 'repo')
    await mkdir(envPiDir, { recursive: true })
    await mkdir(chosenPiDir, { recursive: true })
    await mkdir(repo, { recursive: true })

    let models: PiModelSpec[] = [{ value: 'provider/alpha', name: 'Alpha' }]
    await writeFile(path.join(envPiDir, 'models.json'), JSON.stringify({ models }), 'utf8')
    const chosenModelsPath = path.join(chosenPiDir, 'models.json')
    await writeFile(chosenModelsPath, JSON.stringify({ models }), 'utf8')
    await settleFs()

    const { sessions, summaries, newSession } = await createPreparedHarness({
      agentId: 'pi~custom' as AgentId,
      home,
      repo,
      env: { PI_CODING_AGENT_DIR: envPiDir },
      chosen: chosenPiDir,
      readModels: async () => [...models],
    })

    const initial = await sessions.prepare(
      { agentId: 'pi~custom' as AgentId, projectPath: repo },
      'win-1',
    )
    expect(newSession).toHaveBeenCalledTimes(1)

    await atomicReplace(path.join(envPiDir, 'models.json'), JSON.stringify({ ignored: true }))
    await delay(120)
    expect(newSession).toHaveBeenCalledTimes(1)

    models = [
      { value: 'provider/alpha', name: 'Alpha' },
      { value: 'provider/chosen-new', name: 'Chosen New' },
    ]
    await atomicReplace(chosenModelsPath, JSON.stringify({ models }))

    await vi.waitFor(() => expect(newSession).toHaveBeenCalledTimes(2), { timeout: 3000 })
    await vi.waitFor(
      () => {
        const replaced = summaries.find(
          (summary) => summary.id !== initial.id && summary.prepared && summary.status === 'ready',
        )
        expect(replaced).toBeDefined()
        const modelOption = replaced!.prepared!.config.find((o) => o.id === 'model')
        expect(modelOption?.choices?.map((c) => c.value)).toEqual([
          'provider/alpha',
          'provider/chosen-new',
        ])
      },
      { timeout: 3000 },
    )
  })
})
