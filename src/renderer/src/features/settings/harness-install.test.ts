import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { AgentsStoreHook } from '@renderer/stores/agents'
import type { SettingsHook } from './harness-install'

function stubGlobals() {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  const neverSettle = new Promise(() => {})
  vi.stubGlobal('window', {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      systemLocale: 'en',
      hostPlatform: () => 'darwin',
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: vi.fn(() => neverSettle),
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(() => neverSettle),
        update: vi.fn(() => neverSettle),
        onChanged: () => () => {},
      },
    },
  })
}

function uvxStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'minion',
    name: 'Minion Code',
    harnessId: 'minion',
    harnessName: 'Minion Code',
    isDefault: true,
    registered: false,
    uninstalled: false,
    uninstallCommand: 'uv cache clean minion-code',
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'not-installed',
    version: null,
    package: null,
    release: null,
    signIn: 'unknown',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: 'Minion Code is not installed. Install it in Settings › Harnesses.',
    reason: { kind: 'not-installed' },
    installNotice: null,
    installUrl: 'https://docs.astral.sh/uv/',
    progress: [],
    launchCommand: 'uvx minion-code==0.1.45 acp',
    binaryOverride: null,
    binaryCommand: null,
    program: { command: 'minion-code', onPath: false },
    unusedProgram: null,
    binaryPath: null,
    update: null,
    updateCheckedAt: null,
    automatic: { on: true, moved: null, back: false, follows: 'registry' },
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: null },
    skills: false,
    capabilities: {
      loadSession: false,
      listSessions: false,
      resumeSession: false,
      closeSession: false,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

describe('uvx harness installation state and retry routing', () => {
  let harnessProblem: typeof import('@renderer/features/agents/harness-problem')
  let harnessInstall: typeof import('./harness-install')

  beforeAll(async () => {
    vi.resetModules()
    stubGlobals()
    harnessProblem = await import('@renderer/features/agents/harness-problem')
    harnessInstall = await import('./harness-install')
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('treats an uninstalled uvx harness as missing, not installed by Kettu', () => {
    const status = uvxStatus()
    expect(harnessProblem.programHere(status)).toBe(false)
    expect(harnessProblem.programCopy(status)).toBeNull()
    expect(harnessInstall.installKind(status)).toBe('setup')
  })

  it('returns copy as the retry route for a failed uvx install task', () => {
    expect(
      harnessInstall.installRoute({
        kind: 'install',
        state: 'failed',
        command: 'uvx --from minion-code==0.1.45 python --version',
        method: null,
        error: 'network error',
        progress: [],
      }),
    ).toBe('copy')
    expect(
      harnessInstall.installRoute({
        kind: 'install',
        state: 'failed',
        command: 'npm i -g foo',
        method: 'npm',
        error: 'failed',
        progress: [],
      }),
    ).toBe('npm')
    expect(
      harnessInstall.installRoute({
        kind: 'update',
        state: 'failed',
        command: 'uvx --from minion-code==0.1.46 python --version',
        method: null,
        error: 'failed',
        progress: [],
      }),
    ).toBeNull()
  })

  it('installs a uvx harness through the copy route and registers its default agent', async () => {
    let current = uvxStatus()
    const install = vi.fn(async () => {
      current = uvxStatus({
        state: 'available',
        version: '0.1.45',
        release: { version: '0.1.45', registry: true },
        detail: null,
        reason: null,
      })
      agentsStore.setState({ byId: { minion: current } })
    })
    const check = vi.fn(async () => {})
    const agentsStore = create(() => ({
      order: ['minion' as const],
      byId: { minion: current } as Record<string, AgentStatus>,
      taskErrors: {} as Record<string, { kind: 'install' | 'update'; message: string }>,
      install,
      check,
    })) as unknown as AgentsStoreHook

    const update = vi.fn(async () => {})
    const settings: SettingsFile = { ...DEFAULT_SETTINGS }
    const settingsStore: SettingsHook = {
      getState: () => ({ settings, update }),
    }

    await harnessInstall.startInstall(agentsStore, settingsStore, 'minion', 'copy')
    expect(install).toHaveBeenCalledWith('minion')
    expect(update).toHaveBeenCalledWith({
      agents: { minion: { enabled: true } },
      general: { defaultAgent: 'minion' },
    })
  })
})
