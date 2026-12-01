import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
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
      marketplace: {
        setKeys: vi.fn(() => neverSettle),
        setAgentEnv: vi.fn(() => neverSettle),
      },
    },
  })
}

function makeAgyStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'antigravity',
    name: 'Google Antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    isDefault: true,
    registered: true,
    uninstalled: false,
    uninstallCommand: null,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'available',
    version: '1.5.20',
    package: null,
    release: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'Google AI Pro', email: 'me@example.com' },
    limits: [
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 20,
        resetsAt: Date.now() + 60 * 60_000,
        state: 'ok',
        observedAt: Date.now() - 60_000,
      },
    ],
    detail: null,
    reason: null,
    installNotice: null,
    installUrl: null,
    progress: [],
    launchCommand: 'agy acp',
    binaryOverride: null,
    binaryCommand: 'agy',
    program: { command: 'agy', onPath: true },
    unusedProgram: null,
    binaryPath: '/usr/local/bin/agy',
    update: null,
    updateCheckedAt: 1_000,
    automatic: null,
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: null },
    skills: true,
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: true,
      context: true,
      liveContext: true,
      account: false,
      mcpHttp: true,
      prompt: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  }
}

let modules: {
  i18n: typeof import('@renderer/lib/i18n').i18n
  createAgentsStore: typeof import('@renderer/stores/agents').createAgentsStore
  LOCAL_SCOPE: typeof import('@renderer/stores/host-scope').LOCAL_SCOPE
  HostScopeContext: typeof import('@renderer/stores/host-scope').HostScopeContext
  AgentPage: typeof import('./agents-section').AgentPage
  UsageGroup: typeof import('./agent-parts').UsageGroup
  TooltipProvider: typeof import('@renderer/components/ui/tooltip').TooltipProvider
}

beforeAll(async () => {
  stubGlobals()
  const { i18n } = await import('@renderer/lib/i18n')
  await i18n.changeLanguage('zh-CN')
  const { createAgentsStore } = await import('@renderer/stores/agents')
  const { LOCAL_SCOPE, HostScopeContext } = await import('@renderer/stores/host-scope')
  const { AgentPage } = await import('./agents-section')
  const { UsageGroup } = await import('./agent-parts')
  const { TooltipProvider } = await import('@renderer/components/ui/tooltip')
  modules = {
    i18n,
    createAgentsStore,
    LOCAL_SCOPE,
    HostScopeContext,
    AgentPage,
    UsageGroup,
    TooltipProvider,
  }
}, 20_000)

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeScope(status: AgentStatus, settings: SettingsFile = DEFAULT_SETTINGS) {
  const { createAgentsStore, LOCAL_SCOPE } = modules
  const request = vi.fn(async () => [status]) as unknown as HostRequest
  const rawAgentsStore = createAgentsStore(request)
  rawAgentsStore.getState().setAll([status])
  const useAgentsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawAgentsStore.getState>) => T) =>
      selector(rawAgentsStore.getState()),
    rawAgentsStore,
  ) as unknown as typeof rawAgentsStore
  const rawSettingsStore = create(() => ({
    settings,
    loaded: true,
    update: vi.fn(async () => {}),
  }))
  const useSettingsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawSettingsStore.getState>) => T) =>
      selector(rawSettingsStore.getState()),
    rawSettingsStore,
  ) as unknown as typeof LOCAL_SCOPE.useSettingsStore
  return {
    ...LOCAL_SCOPE,
    hostId: null,
    request,
    useAgentsStore,
    useSettingsStore,
  }
}

function renderUsage(status: AgentStatus, settings: SettingsFile = DEFAULT_SETTINGS) {
  const { HostScopeContext, UsageGroup, TooltipProvider } = modules
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        HostScopeContext.Provider,
        { value: makeScope(status, settings) },
        createElement(UsageGroup, { status, reading: false, running: false }),
      ),
    ),
  )
}

function renderAgentPage(status: AgentStatus, settings: SettingsFile = DEFAULT_SETTINGS) {
  const { HostScopeContext, AgentPage, TooltipProvider } = modules
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        HostScopeContext.Provider,
        { value: makeScope(status, settings) },
        createElement(AgentPage, { agentId: status.id }),
      ),
    ),
  )
}

describe('Settings › Agents › Antigravity plan-limits and account UI', () => {
  it('renders quota rows directly without the retired toggle or risk badge', async () => {
    await modules.i18n.changeLanguage('zh-CN')
    const zhHtml = renderUsage(makeAgyStatus())
    expect(zhHtml).not.toContain('读取套餐限额')
    expect(zhHtml).not.toContain('有风险')
    expect(zhHtml).not.toContain('role="switch"')
    expect(zhHtml).not.toContain('agy -p /usage')
    expect(zhHtml).toContain('20%')

    await modules.i18n.changeLanguage('en')
    const enHtml = renderUsage(makeAgyStatus())
    expect(enHtml).not.toContain('Read plan limits')
    expect(enHtml).not.toContain('Risky')
    expect(enHtml).not.toContain('role="switch"')
    expect(enHtml).toContain('20%')
  })

  it('shows console-managed guidance when signed in with API key credentials', async () => {
    await modules.i18n.changeLanguage('en')
    const html = renderUsage(
      makeAgyStatus({
        limits: [],
        limitsReason: 'console-managed',
        capabilities: { ...makeAgyStatus().capabilities, reports: false },
      }),
    )
    expect(html).not.toContain('Read plan limits')
    expect(html).toContain('Google AI Studio')
  })

  it('renders Account email without placeholder avatar, inline env key row, and destructive sign-out button', async () => {
    await modules.i18n.changeLanguage('en')
    const html = renderAgentPage(
      makeAgyStatus({
        authMethods: [
          {
            id: 'gemini-api-key',
            name: 'Gemini API key',
            type: 'env',
            envVars: [{ name: 'GEMINI_API_KEY', optional: true, set: false }],
          },
        ],
      }),
    )
    expect(html).toContain('me@example.com')
    expect(html).not.toContain('k-agy-avatar')
    expect(html).toContain('placeholder="GEMINI_API_KEY"')
    expect(html).toContain('ui-sg-input k-input k-mono')
    expect(html).not.toContain('kettu-sd__stack')
    expect(html).toMatch(/data-variant="destructive"[^>]*>.*Sign out/)
  })
})
