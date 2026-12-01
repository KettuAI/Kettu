import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import enUsage from '@shared/locales/en/usage.json'
import zhUsage from '@shared/locales/zh-CN/usage.json'
import { DEFAULT_SETTINGS } from '@shared/settings'

const NOW = 1_764_000_000_000
const HOUR = 3_600_000

let activeLocale: 'en' | 'zh-CN' = 'en'

function lookup(key: string, params?: Record<string, unknown>): string {
  const catalog = (activeLocale === 'zh-CN' ? zhUsage : enUsage) as unknown as Record<
    string,
    unknown
  >
  const count = typeof params?.count === 'number' ? params.count : undefined
  const candidates =
    count !== undefined
      ? activeLocale === 'zh-CN'
        ? [`${key}_other`, key]
        : [count === 1 ? `${key}_one` : `${key}_other`, `${key}_other`, key]
      : [key]
  for (const candidate of candidates) {
    const value = candidate.split('.').reduce<unknown>((cur, part) => {
      if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
        return (cur as Record<string, unknown>)[part]
      }
      return undefined
    }, catalog)
    if (typeof value === 'string') {
      return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? ''))
    }
  }
  return key
}

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create: ((...args: unknown[]) => {
      const result = (actual.create as (...a: unknown[]) => unknown)(...args)
      if (typeof result === 'function') {
        const hook = result as ((...a: unknown[]) => unknown) & {
          getState?: () => unknown
        }
        if (hook.getState) {
          return (selector?: (s: unknown) => unknown) =>
            selector ? selector(hook.getState!()) : hook.getState!()
        }
        return (...innerArgs: unknown[]) => {
          const store = (result as (...a: unknown[]) => unknown)(...innerArgs) as ((
            selector?: (s: unknown) => unknown,
          ) => unknown) & {
            getState: () => unknown
            setState: (...a: unknown[]) => unknown
            subscribe: (...a: unknown[]) => unknown
            getInitialState: () => unknown
          }
          const bound = (selector?: (s: unknown) => unknown) =>
            selector ? selector(store.getState()) : store.getState()
          return Object.assign(bound, store)
        }
      }
      return result
    }) as typeof actual.create,
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (rawKey: string, params?: Record<string, unknown>) => {
      const colon = rawKey.indexOf(':')
      const key = colon >= 0 ? rawKey.slice(colon + 1) : rawKey
      return lookup(key, params)
    },
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => activeLocale,
  i18n: { t: (key: string) => key },
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => createElement('svg'),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span'),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => createElement('span'),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({
    render,
    children,
  }: {
    render: ReactElement<Record<string, unknown>>
    children?: ReactNode
  }) =>
    isValidElement<Record<string, unknown>>(render)
      ? createElement(render.type, render.props, children)
      : createElement('div', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-tooltip-content': '' }, children),
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  HoverCardTrigger: ({
    render,
    children,
  }: {
    render: ReactElement<Record<string, unknown>>
    children?: ReactNode
  }) =>
    isValidElement<Record<string, unknown>>(render)
      ? createElement(render.type, render.props, children)
      : createElement('div', null, children),
  HoverCardContent: () => null,
}))

vi.mock('@renderer/features/session/composer/host-info', () => ({
  useHostInfo: () => ({ platform: 'darwin' }),
}))

vi.mock('@renderer/features/settings/remote-parts', () => ({
  HostIcon: () => createElement('span'),
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => String(error),
  host: vi.fn(),
  hostAt: vi.fn(),
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWeb: false,
  platform: 'darwin',
}))

vi.mock('@renderer/lib/storage', () => ({
  readJson: <T>(_key: string, fallback: T): T => fallback,
  writeJson: () => undefined,
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => NOW,
}))

import { useAgentsStore } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { PlanLimits } from './plan-limits'

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour_gemini',
    label: '5-hour - Gemini',
    usedPercent: 24,
    resetsAt: NOW + 3 * HOUR,
    observedAt: NOW - 60_000,
    state: 'ok',
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    name: 'Google Antigravity',
    isDefault: true,
    registered: true,
    disabled: false,
    hidden: false,
    apiKey: null,
    state: 'available',
    version: '1.5.20',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'Google AI Ultra', email: 'me@example.com' },
    limits: [makeLimit()],
    balances: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'agy acp',
    binaryOverride: null,
    binaryCommand: 'agy',
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: null },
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
      prompt: null,
    },
    ...overrides,
  }
}

function seedHostAgents(hostId: string | null, agents: AgentStatus[]) {
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]))
  const order = agents.map((a) => a.id)
  if (hostId === null) {
    useAgentsStore.setState({ byId, order, loaded: true })
  } else {
    const hosts = { ...useAgentsStore.getState().hosts, [hostId]: { byId, order } }
    useAgentsStore.setState({ hosts })
  }
}

beforeEach(() => {
  activeLocale = 'en'
  useAgentsStore.setState({ byId: {}, order: [], hosts: {}, loaded: true })
  useHostsStore.setState({ status: { hosts: [] }, kept: [] } as unknown as ReturnType<
    typeof useHostsStore.getState
  >)
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS, loaded: true })
  useViewStore.setState({ hostFilter: null, hostOrder: [] })
})

describe('PlanLimits header notice copy (#3444)', () => {
  it('omits contradictory not-reported notice when multi-host cards already show Antigravity', () => {
    seedHostAgents(null, [
      makeAgent({ id: 'antigravity', name: 'Google Antigravity' }),
      makeAgent({
        id: 'antigravity~2nd',
        name: 'Antigravity 2nd',
        isDefault: false,
        account: { kind: 'account', label: 'Google AI Pro', email: 'second@example.com' },
      }),
    ])
    seedHostAgents('host-win', [
      makeAgent({
        id: 'antigravity',
        name: 'Google Antigravity',
        account: null,
        limits: [],
        limitsReason: 'vendor-disallows',
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
      makeAgent({
        id: 'antigravity~win2nd',
        name: 'Antigravity 2nd',
        isDefault: false,
        account: null,
        limits: [],
        limitsReason: 'vendor-disallows',
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
    ])
    useHostsStore.setState({
      status: {
        hosts: [
          {
            id: 'host-win',
            name: 'Windows PC',
            connection: 'connected',
          },
        ],
      },
      kept: [],
    } as unknown as ReturnType<typeof useHostsStore.getState>)

    const html = renderToStaticMarkup(
      createElement(PlanLimits, {
        used: {
          '': ['antigravity', 'antigravity~2nd'],
          'host-win': ['antigravity', 'antigravity~win2nd'],
        },
      }),
    )
    expect(html).toContain('Google Antigravity')
    expect(html).toContain('Antigravity 2nd')
    expect(html).not.toContain('report plan usage')
    expect(html).not.toContain('reading is off')
  })

  it('shows accurate turned-off copy instead of not-reported when user disables Antigravity limits', () => {
    seedHostAgents(null, [
      makeAgent({
        id: 'antigravity',
        name: 'Google Antigravity',
        limits: [],
        limitsOff: true,
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
    ])

    activeLocale = 'en'
    const enHtml = renderToStaticMarkup(
      createElement(PlanLimits, { used: { '': ['antigravity'] } }),
    )
    expect(enHtml).toContain(enUsage.limits.limitsOff.replace('{{name}}', 'Google Antigravity'))
    expect(enHtml).not.toContain('report plan usage')

    activeLocale = 'zh-CN'
    const zhHtml = renderToStaticMarkup(
      createElement(PlanLimits, { used: { '': ['antigravity'] } }),
    )
    expect(zhHtml).toContain(zhUsage.limits.limitsOff.replace('{{name}}', 'Google Antigravity'))
    expect(zhHtml).not.toContain(
      zhUsage.limits.notReported_other.replace('{{name}}', 'Google Antigravity'),
    )
  })

  it('uses settings antigravityLimitsOff fallback when an older host omits limitsOff on status', () => {
    seedHostAgents(null, [
      makeAgent({
        id: 'antigravity',
        name: 'Google Antigravity',
        limits: [],
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
    ])
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        usage: { ...DEFAULT_SETTINGS.usage, antigravityLimitsOff: ['antigravity'] },
      },
      loaded: true,
    })

    const html = renderToStaticMarkup(createElement(PlanLimits, { used: { '': ['antigravity'] } }))
    expect(html).toContain(enUsage.limits.limitsOff.replace('{{name}}', 'Google Antigravity'))
    expect(html).not.toContain('report plan usage')
  })

  it('keeps genuinely unsupported harnesses under limits.notReported and separates turned-off agents', () => {
    seedHostAgents(null, [
      makeAgent({
        id: 'gemini',
        harnessId: 'gemini',
        harnessName: 'Gemini CLI',
        name: 'Gemini CLI',
        limits: [],
        limitsReason: 'vendor-disallows',
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
      makeAgent({
        id: 'antigravity',
        name: 'Google Antigravity',
        limits: [],
        limitsOff: true,
        capabilities: { ...makeAgent().capabilities, reports: false },
      }),
    ])

    activeLocale = 'en'
    const enHtml = renderToStaticMarkup(
      createElement(PlanLimits, { used: { '': ['gemini', 'antigravity'] } }),
    )
    expect(enHtml).toContain(enUsage.limits.notReported_one.replace('{{name}}', 'Gemini CLI'))
    expect(enHtml).toContain(enUsage.limits.limitsOff.replace('{{name}}', 'Google Antigravity'))
    expect(enHtml).not.toContain('Google Antigravity don')
    expect(enHtml).not.toContain('Google Antigravity doesn')

    activeLocale = 'zh-CN'
    const zhHtml = renderToStaticMarkup(
      createElement(PlanLimits, { used: { '': ['gemini', 'antigravity'] } }),
    )
    expect(zhHtml).toContain(zhUsage.limits.notReported_other.replace('{{name}}', 'Gemini CLI'))
    expect(zhHtml).toContain(zhUsage.limits.limitsOff.replace('{{name}}', 'Google Antigravity'))
  })
})
