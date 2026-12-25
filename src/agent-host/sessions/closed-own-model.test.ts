// Closed session model choice from cached own options when the session's config is empty or
// lists only provider models (#11332).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { IdleRelease } from '../idle-release'
import type { Projects } from '../projects'
import type { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

const OPENCODE = 'opencode' as AgentId

let dir = ''
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-closed-own-model-'))
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

const cachedModelOption = (): ConfigOption => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'openai/gpt-5',
  choices: [
    { value: 'openai/gpt-5', name: 'GPT-5' },
    { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  ],
})

const cachedEffortOption = (): ConfigOption => ({
  id: 'effort',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  value: 'medium',
  choices: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
})

async function launch(storedConfig: ConfigOption[], savedRecordConfig?: Record<string, string>) {
  const workDir = await mkdtemp(path.join(dir, 'case-'))
  let activeModel = 'openai/gpt-5'
  let activeMode = 'default'
  const liveConfig = (): ConfigOption[] => [
    { ...cachedModelOption(), value: activeModel },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: activeMode,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ]
  const prompts: { model: string; mode: string }[] = []
  const resumes = vi.fn()
  const setConfigCalls: { optionId: string; value: string | boolean }[] = []
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    newSession: async () => ({ sessionId: 'acp-new', config: liveConfig(), commands: [] }),
    resumeSession: async () => {
      resumes()
      activeModel = 'openai/gpt-5'
      activeMode = 'default'
      return { config: liveConfig(), commands: [] }
    },
    setConfigOption: async (_id: string, optionId: string, value: string | boolean) => {
      setConfigCalls.push({ optionId, value })
      if (optionId === 'model' && typeof value === 'string') activeModel = value
      if (optionId === 'mode' && typeof value === 'string') activeMode = value
      return liveConfig()
    },
    closeSession: async () => {},
    cancel: async () => {},
    prompt: async () => {
      prompts.push({ model: activeModel, mode: activeMode })
      return { stopReason: 'end_turn', tokens: null, models: [] }
    },
  }
  const runtime = {
    agentId: OPENCODE,
    init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
    connection,
  }
  const agents = {
    has: () => true,
    name: () => 'OpenCode',
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    whileOpening: (_id: string, start: Promise<unknown>) => start,
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    restoreConfig: (_id: string, stored: unknown) => stored,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager
  const log = () => {}
  const threads = new ThreadStore({
    file: path.join(workDir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const sessionId = 'closed-opencode'
  await threads.write(sessionId, {
    head: { agentId: OPENCODE, acpSessionId: 'acp-1' },
    session: {
      title: 'Closed OpenCode',
      config: storedConfig,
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
          id: 'u-1',
          at: 1,
          content: [{ type: 'text', text: 'first turn' }],
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'agent',
          id: 'a-1',
          markdown: 'reply',
          attachments: [],
          streaming: false,
        },
      },
    ],
    replace: true,
  })
  const file = sessionsFile(workDir, log)
  file.save({
    version: 1,
    sessions: [
      {
        id: sessionId,
        agentId: OPENCODE,
        acpSessionId: 'acp-1',
        projectPath: workDir,
        title: 'Closed OpenCode',
        createdAt: 1,
        updatedAt: 1,
        lastViewedAt: 1,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
        provider: { providerId: 'deepseek', protocol: 'anthropic', model: 'v4' },
        ...(savedRecordConfig ? { config: savedRecordConfig } : {}),
      },
    ],
  })
  await file.flush()

  const options = new AgentOptionsStore({
    file: agentOptionsFile(workDir, log),
    changed: () => {},
  })
  await options.load()
  options.started(OPENCODE, [cachedModelOption(), cachedEffortOption()], workDir)
  const project = { path: workDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    options,
    agentProviders: {
      getConfig: () => ({ bindings: [] }),
      isProviderClearedSync: () => false,
      library: { getProviderSync: (id: string) => ({ id, name: id.toUpperCase(), models: [] }) },
      getProvider: async (id: string) => ({ id, name: id.toUpperCase(), models: [] }),
      resolveBoundProviderForModelSync: () => null,
      canPassThroughBareModelSync: () => false,
      sessionLaunch: async () => undefined,
    } as unknown as AgentProviderManager,
    projects: {
      list: () => [project],
      find: () => project,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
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
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    idleRelease: {
      rule: () => ({ now: true, inView: 0, outOfView: 0, limit: 0 }),
      memoryState: () => 'critical',
      setActive: () => {},
      notify: () => {},
      guard: { holds: () => false, seen: () => false, noteRead: () => {}, resumed: () => false },
    } as unknown as IdleRelease,
  })
  await sessions.load()
  stops.push(async () => {
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
  })
  const { live } = sessions as unknown as { live: Map<string, object> }
  const drop = async (id: string) => {
    const inner = sessions as unknown as { release(entry: object, why: string): void }
    const entry = live.get(id)
    if (entry) {
      inner.release(entry, 'test')
      await expect.poll(() => live.has(id)).toBe(false)
    }
  }
  return { sessionId, sessions, prompts, resumes, setConfigCalls, drop }
}

describe('closed session cached own model (#11332)', () => {
  it('takes the cached own model for a closed non-Codex session with empty config and starts the next prompt with it', async () => {
    const { sessionId, sessions, prompts, resumes, drop } = await launch([], { mode: 'plan' })

    await sessions.setProvider(sessionId, null, true)
    await sessions.setConfigOption(sessionId, 'model', 'anthropic/claude-sonnet-4')
    expect(resumes).not.toHaveBeenCalled()

    await drop(sessionId)
    const opened = await sessions.open(sessionId)
    expect(opened.session.config.find((o) => o.id === 'model')?.value).toBe(
      'anthropic/claude-sonnet-4',
    )

    await sessions.prompt(sessionId, [{ type: 'text', text: 'continue' }])
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts[0]).toEqual({ model: 'anthropic/claude-sonnet-4', mode: 'plan' })
  })

  it('refuses unknown model values and non-model options on a closed session with empty or provider-only config', async () => {
    const { sessionId, sessions } = await launch([])

    await sessions.setProvider(sessionId, null, true)
    await expect(sessions.setConfigOption(sessionId, 'model', 'no-such-model')).rejects.toThrow(
      HostError,
    )
    await expect(sessions.setConfigOption(sessionId, 'effort', 'high')).rejects.toThrow(HostError)

    const providerOnly: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'kettu_deepseek/v4',
      choices: [{ value: 'kettu_deepseek/v4', name: 'DeepSeek V4' }],
    }
    const second = await launch([providerOnly])
    // Still on the provider: a model of the own account is not one of its models.
    await expect(
      second.sessions.setConfigOption(second.sessionId, 'model', 'anthropic/claude-sonnet-4'),
    ).rejects.toThrow(HostError)
    await second.sessions.setProvider(second.sessionId, null, true)
    await expect(
      second.sessions.setConfigOption(second.sessionId, 'model', 'no-such-model'),
    ).rejects.toThrow(HostError)
    await second.sessions.setConfigOption(second.sessionId, 'model', 'anthropic/claude-sonnet-4')
    expect(second.resumes).not.toHaveBeenCalled()
    await second.sessions.prompt(second.sessionId, [{ type: 'text', text: 'use own' }])
    await expect.poll(() => second.prompts.length).toBe(1)
    expect(second.prompts[0]?.model).toBe('anthropic/claude-sonnet-4')
  })
})
