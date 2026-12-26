// Behavioral coverage for model catalog scoping and limit-rejection dispatch between
// SessionManager and AgentManager, using temp dirs and fake runtimes without spawning agents.

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEX } from '../agents/codex'
import { CURSOR } from '../agents/cursor'
import type { AgentDefinition, Detection } from '../catalog'
import { AgentRequestError, type SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { EnvironmentService } from '../shell-env'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { VendorUsage } from '../vendor-usage/common'
import { parseCursorUsage } from '../vendor-usage/cursor'
import type { SessionEvents } from './deps'

let dir = ''
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-capability-dispatch-'))
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

function makeSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {
      codex: { enabled: true },
      antigravity: { enabled: true },
      'claude-code': { enabled: true },
      cursor: { enabled: true },
    },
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
    sessionTitles: false,
    promptSuggestions: false,
    continueAfterLimit: false,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...overrides,
  }
}

function modelConfig(selected: string, models: readonly string[]): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: selected,
      choices: models.map((value) => ({ value, name: value })),
    },
  ]
}

async function createAgentManager(options: {
  catalog: readonly AgentDefinition[]
  settings: () => HostSettings
}): Promise<AgentManager> {
  const root = await mkdtemp(path.join(dir, 'agents-'))
  const program = path.join(root, process.platform === 'win32' ? 'agent.cmd' : 'agent')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const detection: Detection = {
    state: 'available',
    spec: {
      command: program,
      args: ['acp'],
      env: {},
      shell: false,
      display: { command: program, args: ['acp'], env: {} },
    },
    adapter: null,
  }
  const agents = new AgentManager({
    catalog: options.catalog,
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
      launch: () => {
        throw new Error('Test must not spawn real agent processes')
      },
    },
    settings: options.settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async () => detection,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  stops.push(async () => {
    await agents.stopAll()
  })
  return agents
}

async function createSessionHarness(options: {
  agents: AgentManager
  settings: HostSettings
  now: () => number
  seed?: Array<{
    id: string
    agentId: AgentId
    projectPath: string
    selectedModel: string
    models: readonly string[]
  }>
}) {
  const workDir = await mkdtemp(path.join(dir, 'sessions-'))
  const log = (): void => {}
  const threads = new ThreadStore({
    file: path.join(workDir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const records = []
  for (const item of options.seed ?? []) {
    await threads.write(item.id, {
      head: { agentId: item.agentId, acpSessionId: `acp-${item.id}` },
      session: {
        title: item.id,
        config: modelConfig(item.selectedModel, item.models),
        commands: [],
        usage: null,
        subagent: null,
        context: null,
        sideChat: null,
        speed: null,
        lastRequest: null,
      },
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'user',
            id: `u-${item.id}`,
            at: 1,
            content: [{ type: 'text', text: 'hello' }],
          },
        },
        {
          pos: 1,
          entry: {
            kind: 'agent',
            id: `a-${item.id}`,
            markdown: 'hi',
            attachments: [],
            streaming: false,
          },
        },
      ],
      replace: true,
    })
    records.push({
      id: item.id,
      agentId: item.agentId,
      acpSessionId: `acp-${item.id}`,
      projectPath: item.projectPath,
      title: item.id,
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      origin: 'user' as const,
      description: null,
      branch: null,
    })
  }
  const file = sessionsFile(workDir, log)
  file.save({ version: 1, sessions: records })
  await file.flush()

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(workDir, log),
    changed: () => {},
    now: options.now,
  })
  await optionsStore.load()

  const projectsByPath = new Map<
    string,
    { path: string; name: string; addedAt: number; lastOpenedAt: number }
  >()
  const sessions = new SessionManager({
    platform: process.platform === 'win32' ? 'win32' : process.platform,
    agents: options.agents,
    options: optionsStore,
    projects: {
      list: () => [...projectsByPath.values()],
      find: (p: string) => projectsByPath.get(p) ?? null,
      resolveDirectory: async (folder: string) => folder,
      add: async (folder: string) => {
        projectsByPath.set(folder, {
          path: folder,
          name: path.basename(folder),
          addedAt: 1,
          lastOpenedAt: 1,
        })
      },
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(workDir, log),
    portOpen: () => false,
    threads,
    reportsDir: path.join(workDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => options.settings,
    now: options.now,
  })
  await sessions.load()
  stops.push(async () => {
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
  })
  return { sessions, optionsStore }
}

describe('model catalog scope across folders', () => {
  it('merges cached options across folders for agent-scoped harnesses and isolates folder-scoped ones', async () => {
    const repoA = path.join(dir, 'repo-a')
    const repoB = path.join(dir, 'repo-b')
    const codexWorkConfig = path.join(dir, 'codex-work-config')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    await mkdir(codexWorkConfig, { recursive: true })

    const codexWork = 'codex~work' as AgentId
    const settings = makeSettings({
      addedAgents: [
        { id: codexWork, name: 'Codex Work', configDir: codexWorkConfig, created: false },
      ],
    })
    const agents = await createAgentManager({
      catalog: [CODEX, ANTIGRAVITY, CLAUDE_CODE],
      settings: () => settings,
    })

    const clock = 1_765_000_000_000
    const { sessions, optionsStore } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
      seed: [
        {
          id: 'codex-b',
          agentId: 'codex',
          projectPath: repoB,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
        {
          id: 'codex-work-b',
          agentId: codexWork,
          projectPath: repoB,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
        {
          id: 'agy-b',
          agentId: 'antigravity',
          projectPath: repoB,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
        {
          id: 'claude-a',
          agentId: 'claude-code',
          projectPath: repoA,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
        {
          id: 'claude-b',
          agentId: 'claude-code',
          projectPath: repoB,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
      ],
    })

    // Seed options with a recorded folder default for repoA so folder-scoped harnesses only match repoA.
    const fresh = modelConfig('m-new', ['m-old', 'm-new'])
    optionsStore.started('codex', fresh, repoA)
    optionsStore.started(codexWork, fresh, repoA)
    optionsStore.started('antigravity', fresh, repoA)
    optionsStore.started('claude-code', fresh, repoA)

    const modelsOf = async (id: string) =>
      (await sessions.open(id)).session.config
        .find((option) => option.category === 'model')
        ?.choices?.map((choice) => choice.value)

    expect(await modelsOf('codex-b')).toEqual(['m-old', 'm-new'])
    expect(await modelsOf('codex-work-b')).toEqual(['m-old', 'm-new'])
    expect(await modelsOf('agy-b')).toEqual(['m-old', 'm-new'])
    expect(await modelsOf('claude-a')).toEqual(['m-old', 'm-new'])
    expect(await modelsOf('claude-b')).toEqual(['m-old'])
  })

  it('propagates refreshModels across folders only for agent-scoped harnesses', async () => {
    const repoA = path.join(dir, 'refresh-repo-a')
    const repoB = path.join(dir, 'refresh-repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })

    const settings = makeSettings()
    const agents = await createAgentManager({
      catalog: [CODEX, ANTIGRAVITY, CLAUDE_CODE],
      settings: () => settings,
    })

    const readCalls: Array<{ agentId: AgentId; folder: string }> = []
    vi.spyOn(agents, 'hasStaleConfigOptions').mockResolvedValue(false)
    vi.spyOn(agents, 'readConfig').mockImplementation(async (agentId, folder) => {
      readCalls.push({ agentId, folder })
      return modelConfig('m-1', ['m-1', `m-${path.basename(folder)}`])
    })

    const clock = 1_765_000_100_000
    const { sessions } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
      seed: [
        {
          id: 'codex-a',
          agentId: 'codex',
          projectPath: repoA,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'codex-b',
          agentId: 'codex',
          projectPath: repoB,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'agy-a',
          agentId: 'antigravity',
          projectPath: repoA,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'agy-b',
          agentId: 'antigravity',
          projectPath: repoB,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'claude-a1',
          agentId: 'claude-code',
          projectPath: repoA,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'claude-a2',
          agentId: 'claude-code',
          projectPath: repoA,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'claude-b',
          agentId: 'claude-code',
          projectPath: repoB,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
      ],
    })

    const modelsOf = async (id: string) =>
      (await sessions.open(id)).session.config
        .find((option) => option.category === 'model')
        ?.choices?.map((choice) => choice.value)

    // Codex: refreshing repoA updates repoB and reuses the 60s scope cache.
    await sessions.refreshModels('codex-a')
    expect(readCalls).toEqual([{ agentId: 'codex', folder: repoA }])
    expect(await modelsOf('codex-b')).toEqual(['m-1', 'm-refresh-repo-a'])
    await sessions.refreshModels('codex-b')
    expect(readCalls).toHaveLength(1)

    // Antigravity: refreshing repoA updates repoB and reuses the 60s scope cache.
    await sessions.refreshModels('agy-a')
    expect(readCalls).toHaveLength(2)
    expect(await modelsOf('agy-b')).toEqual(['m-1', 'm-refresh-repo-a'])
    await sessions.refreshModels('agy-b')
    expect(readCalls).toHaveLength(2)

    // Claude Code: refreshing repoA updates sibling in repoA only; repoB requires its own refresh.
    await sessions.refreshModels('claude-a1')
    expect(readCalls).toHaveLength(3)
    expect(await modelsOf('claude-a2')).toEqual(['m-1', 'm-refresh-repo-a'])
    await sessions.refreshModels('claude-a2')
    expect(readCalls).toHaveLength(3)

    expect(await modelsOf('claude-b')).toEqual(['m-1'])
    await sessions.refreshModels('claude-b')
    expect(readCalls).toHaveLength(4)
    expect(await modelsOf('claude-b')).toEqual(['m-1', 'm-refresh-repo-b'])
  })

  it('honors modelCatalogScope declared on any AgentDefinition without harness-id hardcoding', async () => {
    const repoA = path.join(dir, 'custom-repo-a')
    const repoB = path.join(dir, 'custom-repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })

    const agentScopedClaude: AgentDefinition = { ...CLAUDE_CODE, modelCatalogScope: 'agent' }
    const settings = makeSettings()
    const agents = await createAgentManager({
      catalog: [agentScopedClaude],
      settings: () => settings,
    })

    const clock = 1_765_000_150_000
    const { sessions, optionsStore } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
      seed: [
        {
          id: 'custom-b',
          agentId: 'claude-code',
          projectPath: repoB,
          selectedModel: 'm-old',
          models: ['m-old'],
        },
      ],
    })
    optionsStore.started('claude-code', modelConfig('m-new', ['m-old', 'm-new']), repoA)

    const snap = await sessions.open('custom-b')
    expect(
      snap.session.config
        .find((option) => option.category === 'model')
        ?.choices?.map((choice) => choice.value),
    ).toEqual(['m-old', 'm-new'])
  })
})

describe('limit-rejection notifications across failure and reply paths', () => {
  function seedExtraUsageLimits(agents: AgentManager, baseNow: number): void {
    const resetsAt = baseNow + 7 * 86_400_000
    agents.setLimit('codex', {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: baseNow,
    })
    agents.noteCodexTurnSucceeded('codex', {
      model: { id: 'model', name: 'Model', category: 'model', type: 'select', value: 'gpt-5.4' },
      turnStartedAt: baseNow + 100,
      now: baseNow + 200,
    })

    const inner = agents as unknown as {
      slots: Map<string, unknown>
      usageLimits: { applyVendorUsage(slot: unknown, usage: VendorUsage, now: number): void }
    }
    inner.usageLimits.applyVendorUsage(
      inner.slots.get('cursor'),
      parseCursorUsage(
        {
          billingCycleEnd: String(resetsAt),
          planUsage: { autoPercentUsed: 100, apiPercentUsed: 100, totalPercentUsed: 60 },
          autoBucketModels: ['default'],
        },
        { planInfo: { planName: 'Team' } },
        baseNow,
      )!,
      baseNow,
    )
    agents.noteCursorTurnSucceeded('cursor', {
      model: { id: 'model', name: 'Model', category: 'model', type: 'select', value: 'gpt-5.4' },
      turnStartedAt: baseNow + 100,
      now: baseNow + 200,
    })

    agents.setLimit('claude-code', {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      extraUsage: true,
      observedAt: baseNow + 200,
    })
  }

  function hasExtraUsage(agents: AgentManager, agentId: AgentId): boolean {
    return agents.status(agentId).limits.some((limit) => limit.extraUsage === true)
  }

  it('revokes extra usage on prompt failure for Codex and Cursor without touching other harnesses', async () => {
    const repo = path.join(dir, 'repo-prompt-fail')
    await mkdir(repo, { recursive: true })
    const settings = makeSettings()
    const agents = await createAgentManager({
      catalog: [CODEX, CURSOR, CLAUDE_CODE],
      settings: () => settings,
    })

    const baseNow = 1_765_000_200_000
    let clock = baseNow + 1_000
    seedExtraUsageLimits(agents, baseNow)
    expect(hasExtraUsage(agents, 'codex')).toBe(true)
    expect(hasExtraUsage(agents, 'cursor')).toBe(true)
    expect(hasExtraUsage(agents, 'claude-code')).toBe(true)

    let nextAcp = 0
    vi.spyOn(agents, 'ensureReady').mockImplementation(async (agentId) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        newSession: async () => ({
          sessionId: `acp-${++nextAcp}`,
          config: modelConfig('m-1', ['m-1']),
          commands: [],
        }),
        closeSession: async () => {},
        cancel: async () => {},
        prompt: async () => {
          throw new AgentRequestError('agent_error', 'You have reached your usage limit', null, {
            codexErrorInfo: 'usageLimitExceeded',
          })
        },
      }
      return {
        agentId,
        init: { capabilities: { closeSession: true }, agentInfo: null },
        connection,
      } as unknown as Awaited<ReturnType<AgentManager['ensureReady']>>
    })

    const { sessions } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
    })

    for (const [agentId, expectedReason] of [
      ['codex', 'limit'],
      ['cursor', 'limit'],
      ['claude-code', 'failed'],
    ] as const) {
      clock += 1_000
      const created = await sessions.create({
        agentId,
        projectPath: repo,
        prompt: [{ type: 'text', text: 'run' }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(created.id).lastTurn?.reason).toBe(expectedReason)
      })
    }

    expect(hasExtraUsage(agents, 'codex')).toBe(false)
    expect(hasExtraUsage(agents, 'cursor')).toBe(false)
    expect(hasExtraUsage(agents, 'claude-code')).toBe(true)
  })

  it('revokes extra usage on connect failure for Codex and Cursor without touching other harnesses', async () => {
    const repo = path.join(dir, 'repo-connect-fail')
    await mkdir(repo, { recursive: true })
    const settings = makeSettings()
    const agents = await createAgentManager({
      catalog: [CODEX, CURSOR, CLAUDE_CODE],
      settings: () => settings,
    })

    const baseNow = 1_765_000_300_000
    let clock = baseNow + 1_000
    seedExtraUsageLimits(agents, baseNow)
    expect(hasExtraUsage(agents, 'codex')).toBe(true)
    expect(hasExtraUsage(agents, 'cursor')).toBe(true)
    expect(hasExtraUsage(agents, 'claude-code')).toBe(true)

    vi.spyOn(agents, 'ensureReady').mockImplementation(async () => {
      throw new AgentRequestError('agent_error', 'You have reached your usage limit', null, {
        codexErrorInfo: 'usageLimitExceeded',
      })
    })

    const { sessions } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
      seed: [
        {
          id: 'detached-codex',
          agentId: 'codex',
          projectPath: repo,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'detached-cursor',
          agentId: 'cursor',
          projectPath: repo,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
        {
          id: 'detached-claude',
          agentId: 'claude-code',
          projectPath: repo,
          selectedModel: 'm-1',
          models: ['m-1'],
        },
      ],
    })

    for (const [sessionId, expectedReason] of [
      ['detached-codex', 'limit'],
      ['detached-cursor', 'limit'],
      ['detached-claude', 'failed'],
    ] as const) {
      clock += 1_000
      await sessions.prompt(sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() => {
        expect(sessions.summary(sessionId).lastTurn?.reason).toBe(expectedReason)
      })
    }

    expect(hasExtraUsage(agents, 'codex')).toBe(false)
    expect(hasExtraUsage(agents, 'cursor')).toBe(false)
    expect(hasExtraUsage(agents, 'claude-code')).toBe(true)
  })

  it('revokes Cursor extra usage when a normal end_turn reply reports a limit refusal', async () => {
    const repo = path.join(dir, 'repo-cursor-end-turn')
    await mkdir(repo, { recursive: true })
    const settings = makeSettings()
    const agents = await createAgentManager({
      catalog: [CURSOR],
      settings: () => settings,
    })

    const baseNow = 1_765_000_400_000
    const clock = baseNow + 1_000
    seedExtraUsageLimits(agents, baseNow)
    expect(hasExtraUsage(agents, 'cursor')).toBe(true)

    const targets = new Map<string, SessionTarget>()
    vi.spyOn(agents, 'ensureReady').mockImplementation(async (agentId) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: (acpId: string, target: SessionTarget) => {
          targets.set(acpId, target)
        },
        unregister: (acpId: string) => {
          targets.delete(acpId)
        },
        reopen: () => {},
        newSession: async () => ({
          sessionId: 'acp-cursor-1',
          config: modelConfig('gpt-5.4', ['gpt-5.4']),
          commands: [],
        }),
        closeSession: async () => {},
        cancel: async () => {},
        prompt: async (acpId: string) => {
          targets.get(acpId)?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-limited',
                  markdown: 'Upgrade your plan to continue',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as const, tokens: null, models: [] }
        },
      }
      return {
        agentId,
        init: { capabilities: { closeSession: true }, agentInfo: null },
        connection,
      } as unknown as Awaited<ReturnType<AgentManager['ensureReady']>>
    })

    const { sessions } = await createSessionHarness({
      agents,
      settings,
      now: () => clock,
    })

    const created = await sessions.create({
      agentId: 'cursor',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'run' }],
    })
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).lastTurn?.reason).toBe('end_turn')
    })

    expect(hasExtraUsage(agents, 'cursor')).toBe(false)
  })
})
