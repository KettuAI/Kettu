import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { HostRequest } from '@renderer/lib/host'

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
      platform: 'win32',
      client: 'desktop',
      systemLocale: 'en',
      hostPlatform: () => 'linux',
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
      marketplace: {
        setKeys: vi.fn(() => neverSettle),
        setAgentEnv: vi.fn(() => neverSettle),
      },
    },
  })
}

function makeClaudeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    isDefault: true,
    registered: true,
    uninstalled: false,
    uninstallCommand: null,
    hidden: false,
    disabled: false,
    apiKey: { set: false, providers: true },
    state: 'available',
    version: '2.1.332',
    package: {
      name: '@anthropic-ai/claude-agent-sdk',
      version: '0.3.314',
      installed: false,
      isSdk: true,
    },
    release: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: { kind: 'gateway', label: 'Custom model gateway', email: null },
    limits: [],
    detail: null,
    reason: null,
    installNotice: null,
    installUrl: null,
    progress: [],
    launchCommand: '@anthropic-ai/claude-agent-sdk',
    binaryOverride: null,
    binaryCommand: null,
    program: null,
    unusedProgram: null,
    binaryPath: null,
    update: null,
    updateCheckedAt: 1_000,
    automatic: null,
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: {
      command: 'claude',
      installed: {
        path: '/usr/local/bin/claude',
        version: '2.1.332',
        variable: null,
        problem: null,
      },
      method: 'script',
      update: null,
      checkable: true,
    },
    configDir: null,
    kettuServer: { runs: true, active: null },
    skills: true,
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      reports: true,
      context: true,
      liveContext: true,
      account: true,
      mcpHttp: true,
      prompt: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  }
}

let modules: {
  createAgentsStore: typeof import('@renderer/stores/agents').createAgentsStore
  LOCAL_SCOPE: typeof import('@renderer/stores/host-scope').LOCAL_SCOPE
  HostScopeContext: typeof import('@renderer/stores/host-scope').HostScopeContext
  section: typeof import('./agents-section')
  TooltipProvider: typeof import('@renderer/components/ui/tooltip').TooltipProvider
}

beforeAll(async () => {
  stubGlobals()
  const { i18n } = await import('@renderer/lib/i18n')
  await i18n.changeLanguage('en')
  const { createAgentsStore } = await import('@renderer/stores/agents')
  const { LOCAL_SCOPE, HostScopeContext } = await import('@renderer/stores/host-scope')
  const section = await import('./agents-section')
  const { TooltipProvider } = await import('@renderer/components/ui/tooltip')
  modules = { createAgentsStore, LOCAL_SCOPE, HostScopeContext, section, TooltipProvider }
}, 20_000)

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function renderAgentPage(status: AgentStatus, hostId: string | null = 'ssh-remote-1') {
  const { createAgentsStore, LOCAL_SCOPE, HostScopeContext, section, TooltipProvider } = modules
  const request = vi.fn(async () => [status]) as unknown as HostRequest
  const rawAgentsStore = createAgentsStore(request)
  rawAgentsStore.getState().setAll([status])
  const useAgentsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawAgentsStore.getState>) => T) =>
      selector(rawAgentsStore.getState()),
    rawAgentsStore,
  ) as unknown as typeof rawAgentsStore
  const rawSettingsStore = create(() => ({
    settings: DEFAULT_SETTINGS,
    loaded: true,
    update: vi.fn(async () => {}),
  }))
  const useSettingsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawSettingsStore.getState>) => T) =>
      selector(rawSettingsStore.getState()),
    rawSettingsStore,
  ) as unknown as typeof LOCAL_SCOPE.useSettingsStore
  const scope = {
    ...LOCAL_SCOPE,
    hostId,
    request,
    useAgentsStore,
    useSettingsStore,
  }
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        HostScopeContext.Provider,
        { value: scope },
        createElement(section.AgentPage, { agentId: status.id }),
      ),
    ),
  )
}

describe('Settings › Agents › Claude Code custom model gateway UI (#3456)', () => {
  it('shows Custom model gateway and omits Plan usage when account kind is gateway', () => {
    const html = renderAgentPage(makeClaudeStatus())
    expect(html).toContain('Custom model gateway')
    expect(html).not.toContain('Plan usage')
    expect(html).not.toContain('Check plan limits')
  })

  it('keeps Plan usage visible for a regular subscription account', () => {
    const html = renderAgentPage(
      makeClaudeStatus({
        account: { kind: 'account', label: 'Claude Max', email: 'ada@example.com' },
      }),
    )
    expect(html).toContain('Claude Max')
    expect(html).toContain('Plan usage')
  })
})
