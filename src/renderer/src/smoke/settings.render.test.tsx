import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CATALOG,
  presentRows,
  SETTINGS_SECTIONS,
  settingsPlace,
  type CatalogContext,
  type SettingId,
} from '@shared/settings-catalog'
import { applyLanguage } from '@renderer/lib/i18n'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SettingsContent } from '@renderer/features/settings/settings-page'
import { openHostSettings } from '@renderer/features/settings/host-sections'
import { useClientParts, useSettingsSections } from '@renderer/features/settings/pages'
import { hostScope, useSettingsHostStore } from '@renderer/stores/host-scope'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { hostSettingsPart } from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useProjectsStore } from '@renderer/stores/projects'
import { useProjectSettings } from '@renderer/features/project-settings/project-settings-model'
import { receiveSshVault } from '@renderer/stores/ssh-vault'
import {
  openHarnessSettings,
  openSettings,
  openSettingsItem,
  openSettingsRow,
  useViewStore,
  type SettingsPart,
} from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

/** The ids of every Settings section, as the section list shows them. */
function SectionIds({ onIds }: { onIds: (ids: SettingsPart[]) => void }) {
  const groups = useSettingsSections(useClientParts())
  onIds(groups.flat().map((section) => section.id))
  return null
}

describe.each(['en', 'zh-CN'] as const)('Settings mounts every section (%s)', (locale) => {
  it('opens each of the 25 sections and legacy aliases without a crash', async () => {
    applyLanguage(locale)
    seedStores()

    let ids: SettingsPart[] = []
    const probe = render(<SectionIds onIds={(found) => (ids = found)} />)
    probe.unmount()
    expect(ids).toEqual([...SETTINGS_SECTIONS])
    expect(ids).toHaveLength(25)

    // Opened as the section list opens one, starting from the first so no earlier run's choice
    // carries over.
    openSettings(ids[0])

    const guard = mountGuard()
    try {
      render(<SettingsContent />, guard.rootOptions)
      for (const id of ids) {
        act(() => openSettings(id))
        await settle()
        guard.expectNoCrash(`Settings › ${id}`)
      }
      for (const [alias, expectedSection, expectedRow] of [
        ['usage', 'storage', 'from-computer'],
        ['migration', 'storage', 'migration-orca'],
      ] as const) {
        act(() => openSettings(alias))
        await settle()
        guard.expectNoCrash(`Settings alias › ${alias}`)
        expect(useViewStore.getState().settings.section).toBe(expectedSection)
        expect(document.querySelector(`[data-setting-row="${expectedRow}"]`)).not.toBeNull()
      }
      act(() => openSettingsRow('workflows', null, 'workflow-auto'))
      await settle()
      guard.expectNoCrash('Settings › workflows › workflow-auto')
      expect(useViewStore.getState().settings.section).toBe('workflows')
      expect(document.querySelector('[data-setting-row="workflow-auto"]')).not.toBeNull()
      for (const sub of [
        'always-allow-sites',
        'always-allow-devices',
        'always-allow-apps',
        'blocked-apps',
        'always-allow-artifacts',
        'always-allow-project-config',
      ] as const) {
        act(() => openSettingsItem('permissions', sub))
        await settle()
        guard.expectNoCrash(`Settings › permissions › ${sub}`)
      }
      act(() => openSettingsRow('devtools', null, 'font-family'))
      await settle()
      expect(useViewStore.getState().settings.section).toBe('appearance')
      expect(document.querySelector('[data-setting-row="font-family"]')).not.toBeNull()
      expect(document.querySelectorAll('[data-font-preview-role]')).toHaveLength(4)
      act(() => openSettingsRow('hosts', null, 'relay-nodes'))
      await settle()
      expect(useViewStore.getState().settings.section).toBe('remote')
      act(() => openSettingsRow('browser', null, 'remembered-sites'))
      await settle()
      expect(useViewStore.getState().settings.section).toBe('permissions')
      expect(useViewStore.getState().settings.item).toBe('always-allow-sites')
      for (const sub of ['audit'] as const) {
        act(() => openSettingsItem('ssh-servers', sub))
        await settle()
        guard.expectNoCrash(`Settings › ssh-servers › ${sub}`)
      }
    } finally {
      guard.restore()
    }
  })
})

describe.each(['en', 'zh-CN'] as const)('SSH servers opens its Add dialog (%s)', (locale) => {
  it('opens Add server without a crash', async () => {
    applyLanguage(locale)
    seedStores()
    receiveSshVault(null, { enabled: true, servers: [], credentials: [], plainTextSecrets: false })
    openSettings('ssh-servers')

    const guard = mountGuard()
    try {
      const view = render(<SettingsContent />, guard.rootOptions)
      await settle()
      const trigger = view.baseElement.querySelector('[data-ssh-add-trigger]')
      expect(trigger).not.toBeNull()
      act(() => {
        fireEvent.click(trigger!)
      })
      await settle()
      expect(view.baseElement.querySelector('[data-ssh-add-dialog]')).not.toBeNull()
      guard.expectNoCrash('Settings › SSH servers › Add server')
    } finally {
      guard.restore()
    }
  })
})

describe.each(['en', 'zh-CN'] as const)(
  'Settings pages with select-or-type number fields (%s)',
  (locale) => {
    it('opens Appearance, Agents, Workflows, and Developer tools and toggles their number-field menus without crashing', async () => {
      applyLanguage(locale)
      seedStores()
      openSettings('appearance')

      const guard = mountGuard()
      try {
        const view = render(<SettingsContent />, guard.rootOptions)
        const expectedBySection = [
          ['appearance', ['ui-size', 'zoom', 'text-size', 'code-size', 'terminal-size']],
          ['agents', ['started-working', 'started-reports', 'started-unarchived']],
          ['workflows', ['workflow-steps']],
          ['bots', ['bots-max-concurrent']],
          ['devtools', ['autofix-max-failures']],
        ] as const

        for (const [section, fieldIds] of expectedBySection) {
          act(() => openSettings(section))
          await settle()
          guard.expectNoCrash(`Settings › ${section}`)
          for (const fieldId of fieldIds) {
            const root = view.baseElement.querySelector(`[data-number-field="${fieldId}"]`)
            expect(root, `${section} › ${fieldId}`).not.toBeNull()
            const toggle = root!.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')
            expect(toggle, `${section} › ${fieldId} chevron`).not.toBeNull()
            act(() => {
              fireEvent.click(toggle!)
            })
            await settle()
            const options = view.baseElement.querySelectorAll('[role="listbox"] [role="option"]')
            expect(options.length, `${section} › ${fieldId} options`).toBeGreaterThan(0)
            expect(options.length, `${section} › ${fieldId} max 10 presets`).toBeLessThanOrEqual(10)
            act(() => {
              fireEvent.click(toggle!)
            })
            await settle()
            guard.expectNoCrash(`Settings › ${section} › ${fieldId}`)
          }
        }
      } finally {
        guard.restore()
      }
    })
  },
)

/** Catalog rows the seeded computer does not list, since each waits for a state it is not in. */
const CONDITIONAL_ROWS: ReadonlySet<SettingId> = new Set<SettingId>([
  'general.auto-expand-depth',
  'general.marketplace-catalog',
  'conversation.restore-attachments-on-cancel',
  'appearance.sidebar-remoteDesktop',
  'appearance.sidebar-plugin-pages',
  'appearance.toolbar-plugin-buttons',
  'account.devices',
  'account.storage',
  'account.points',
  'account.subscription',
  'hosts.auto-update-ssh-daemons',
  'hosts.relay-nodes',
  'browser.external-connection',
  'browser.isolate-tabs',
  'browser.auto-close-tabs',
  'browser.idle-detach',
  'browser.remembered-sites',
  'browser.image-sites',
  'computer-use.allow-remote-agent-automation',
  'computer-use.pause-on-use',
  'computer-use.stop-shortcut',
  'memory.entries',
  'roles.marketplace',
  'sharing.kettu-storage',
  'sharing.cloudflare',
  'advanced.scratch-session-subdirs',
  // Name a whole list, whose rows are its items.
  'agents.agents',
  'harnesses.installed',
  'providers.discovered',
])

/** Sync and remote access list most of their rows only once they are on. */
const isConditional = (id: SettingId): boolean =>
  CONDITIONAL_ROWS.has(id) || id.startsWith('sync.') || id.startsWith('remote.')

/** Every row each section holds, those only search finds included. */
function SectionRows({ onRows }: { onRows: (rows: Set<string>) => void }) {
  const sections = useSettingsSections(useClientParts()).flat()
  onRows(new Set(sections.flatMap((s) => s.rows.map((row) => `${s.id}/${row.id}`))))
  return null
}

const SOURCES = import.meta.glob<string>('../{app,components,features,stores}/**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
})
const ROW_LINK =
  /open(?:Host)?SettingsRow\(\s*(?:[\w.]+,\s*)?'([\w-]+)',\s*null,\s*'([\w-]+)',?\s*\)/g

describe('Settings links', () => {
  it('point the catalog and every fixed link at a row its section has', () => {
    seedStores()
    let rows = new Set<string>()
    render(<SectionRows onRows={(found) => (rows = found)} />).unmount()

    const at = (section: string, row: string) =>
      `${settingsPlace(section as SettingsPart, null).section}/${row}`
    const ctx: CatalogContext = {
      platform: 'darwin',
      desktop: true,
      cloud: true,
      agents: [],
      harnesses: [],
      modes: {},
      plugins: [],
    }
    const lost = presentRows(ctx)
      .filter(({ id }) => !isConditional(id))
      .filter(({ id }) => !rows.has(at(CATALOG[id].section, CATALOG[id].row)))
      .map(({ id }) => id)
    expect(lost).toEqual([])

    const known = new Set([
      ...rows,
      ...(Object.keys(CATALOG) as SettingId[])
        .filter(isConditional)
        .map((id) => at(CATALOG[id].section, CATALOG[id].row)),
      // Drawn by the relay's card, once there are two relays to choose from.
      'remote/webhook-relay',
    ])
    const links = Object.entries(SOURCES).flatMap(([file, source]) =>
      [...source.matchAll(ROW_LINK)].map((match) => ({ file, target: at(match[1]!, match[2]!) })),
    )
    expect(links.length).toBeGreaterThan(10)
    expect(links.filter(({ target }) => !known.has(target))).toEqual([])
  })

  it('takes former places of moved rows to where they are now', async () => {
    seedStores()
    openSettings('general')
    const guard = mountGuard()
    try {
      render(<SettingsContent />, guard.rootOptions)
      for (const [from, row, section, item, shown] of [
        ['browser', 'proxy', 'advanced', null, 'browser-proxy'],
        ['workflows', 'bots-manage', 'bots', null, 'bots-manage'],
        [
          'workflows',
          'auto-archive-finished-bot-work',
          'bots',
          null,
          'auto-archive-finished-bot-work',
        ],
        ['workflows', 'workflow-custom-models', 'agents', 'codex', 'workflow-custom-models'],
        ['agents', 'workflow-custom-models', 'agents', 'codex', 'workflow-custom-models'],
        ['computer-use', 'no-allowed-apps', 'permissions', null, 'always-allow-apps'],
        ['permissions', 'page-permissions', 'permissions', null, 'always-allow-artifacts'],
      ] as const) {
        act(() => openSettingsRow(from, null, row))
        await settle()
        guard.expectNoCrash(`Settings link › ${from} › ${row}`)
        expect(useViewStore.getState().settings).toMatchObject({ section, item })
        expect(document.querySelector(`[data-setting-row="${shown}"]`), row).not.toBeNull()
      }
    } finally {
      guard.restore()
    }
  })

  it('shows Restart Kettu in Advanced on this computer, finds it by search, and hides it for another computer', async () => {
    applyLanguage('en')
    seedStores()
    useSettingsHostStore.setState({ hostId: null })
    const restartSpy = vi.fn(async () => {})
    const originalApp = window.kettu.app
    Object.defineProperty(window.kettu, 'app', {
      value: new Proxy(originalApp, {
        get(target, key) {
          if (key === 'restart') return restartSpy
          return Reflect.get(target, key)
        },
      }),
      configurable: true,
    })
    openSettings('advanced')

    const guard = mountGuard()
    try {
      const view = render(<SettingsContent />, guard.rootOptions)
      await settle()
      const row = view.baseElement.querySelector('[data-setting-row="restart"]')
      expect(row).not.toBeNull()
      const button = row!.querySelector('button')
      expect(button).not.toBeNull()
      act(() => {
        fireEvent.click(button!)
      })
      await settle()
      expect(restartSpy).toHaveBeenCalledTimes(1)

      // Searching finds Restart Kettu in both English and Chinese.
      const search = view.baseElement.querySelector<HTMLInputElement>(
        '.kettu-settings__search input',
      )
      expect(search).not.toBeNull()
      act(() => {
        fireEvent.change(search!, { target: { value: 'restart' } })
      })
      await settle()
      expect(view.baseElement.textContent).toContain('Restart Kettu')

      applyLanguage('zh-CN')
      act(() => {
        fireEvent.change(search!, { target: { value: '重启' } })
      })
      await settle()
      expect(view.baseElement.textContent).toContain('重启 Kettu')

      // Viewing another computer's settings hides Restart Kettu (in both page and search).
      act(() => {
        fireEvent.change(search!, { target: { value: '' } })
        useSettingsHostStore.setState({ hostId: 'studio' })
        openSettings('advanced')
      })
      await settle()
      expect(view.baseElement.querySelector('[data-setting-row="restart"]')).toBeNull()
      act(() => {
        fireEvent.change(search!, { target: { value: '重启' } })
      })
      await settle()
      expect(view.baseElement.textContent).not.toContain('重启 Kettu')
    } finally {
      Object.defineProperty(window.kettu, 'app', {
        value: originalApp,
        configurable: true,
      })
      useSettingsHostStore.setState({ hostId: null })
      guard.restore()
    }
  })

  it('scopes Conversation host settings and thinking translation agents to the selected remote host (#11494)', async () => {
    applyLanguage('en')
    seedStores()
    const studioHostId = 'studio'
    const remotePart = {
      ...hostSettingsPart(DEFAULT_SETTINGS),
      general: {
        ...hostSettingsPart(DEFAULT_SETTINGS).general,
        sessionTitles: false,
      },
    }
    const remotePatches: unknown[] = []
    const originalAgents = window.kettu.agents
    const originalHosts = window.kettu.hosts
    const agentsProxy = new Proxy(originalAgents, {
      get(target, key) {
        if (key === 'request') {
          return async (method: string) => {
            if (method === 'agents.lightAgents') return { agents: [] }
            return new Promise(() => {})
          }
        }
        return Reflect.get(target, key)
      },
    })
    const hostsProxy = new Proxy(originalHosts, {
      get(target, key) {
        if (key === 'request') {
          return async (hostId: string, method: string, params?: Record<string, unknown>) => {
            if (hostId !== studioHostId) return new Promise(() => {})
            if (method === 'settings.get') return remotePart
            if (method === 'settings.update') {
              remotePatches.push(params?.patch)
              return {
                ...remotePart,
                general: {
                  ...remotePart.general,
                  ...((params?.patch as { general?: Record<string, unknown> } | undefined)
                    ?.general ?? {}),
                },
              }
            }
            if (method === 'agents.lightAgents') {
              return { agents: [{ agentId: 'opencode', name: 'OpenCode' }] }
            }
            if (method === 'host.info')
              return { version: '0.1.109', sharing: false, updates: false }
            return new Promise(() => {})
          }
        }
        return Reflect.get(target, key)
      },
    })
    Object.defineProperty(window.kettu, 'agents', { value: agentsProxy, configurable: true })
    Object.defineProperty(window.kettu, 'hosts', { value: hostsProxy, configurable: true })

    useAgentOptionsStore.setState({
      hosts: {
        [studioHostId]: {
          opencode: {
            agentId: 'opencode',
            config: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: 'gpt-5-mini',
                choices: [{ value: 'gpt-5-mini', name: 'GPT-5 mini' }],
              },
            ],
            remembered: {},
            levels: {},
            pinned: [],
            observedAt: 1,
          },
        },
      },
    })
    useAgentProvidersStore.setState({
      byHost: {
        [studioHostId]: { providers: [], configs: {}, loaded: true, loading: false },
      },
    })

    // Pre-populate studio scope settings as loaded with sessionTitles=false so localize-upstream-titles reflects studio.
    const studioScope = hostScope(studioHostId)
    studioScope.useSettingsStore.setState((s) => ({
      ...s,
      loaded: true,
      error: null,
      settings: {
        ...s.settings,
        general: { ...s.settings.general, sessionTitles: false },
      },
    }))

    openSettings('conversation')
    openHostSettings(studioHostId)

    const guard = mountGuard()
    try {
      const view = render(<SettingsContent />, guard.rootOptions)
      await settle()

      // Switching HostPicker while on Conversation must stay on Conversation.
      expect(useViewStore.getState().settings.section).toBe('conversation')
      expect(useSettingsHostStore.getState().hostId).toBe(studioHostId)
      expect(view.baseElement.textContent).toContain('apply to Studio')

      // Thinking translation model dropdown loads remote host lightAgents (OpenCode), not local [].
      const translationTrigger = view.baseElement.querySelector<HTMLButtonElement>(
        '[data-setting-row="thinking-translation-model"] button[aria-haspopup="menu"]',
      )
      expect(translationTrigger).not.toBeNull()
      act(() => {
        fireEvent.click(translationTrigger!)
      })
      await settle()
      expect(view.baseElement.textContent).toContain('OpenCode')

      // Auto-translate thoughts must NOT report "No agent can translate thinking" when studio has OpenCode.
      const autoTranslateRow = view.baseElement.querySelector(
        '[data-setting-row="auto-translate-thoughts"]',
      )
      expect(autoTranslateRow).not.toBeNull()
      expect(autoTranslateRow!.textContent).not.toContain('No agent can translate thinking')

      // Localize upstream titles switch reflects studio's sessionTitles=false (disabled).
      const localizeSwitch = view.baseElement.querySelector<HTMLButtonElement>(
        '[data-setting-row="localize-upstream-titles"] [role="switch"]',
      )
      expect(localizeSwitch?.disabled).toBe(true)

      // Toggling prompt-suggestions updates studio (remote), not only local.
      const promptSuggestionsSwitch = view.baseElement.querySelector<HTMLButtonElement>(
        '[data-setting-row="prompt-suggestions"] [role="switch"]',
      )
      expect(promptSuggestionsSwitch).not.toBeNull()
      act(() => {
        fireEvent.click(promptSuggestionsSwitch!)
      })
      await settle()
      expect(remotePatches).toContainEqual({ general: { promptSuggestions: false } })

      guard.expectNoCrash('Settings › Conversation on remote host')
    } finally {
      Object.defineProperty(window.kettu, 'agents', { value: originalAgents, configurable: true })
      Object.defineProperty(window.kettu, 'hosts', { value: originalHosts, configurable: true })
      useSettingsHostStore.setState({ hostId: null })
      guard.restore()
    }
  })

  it('indexes the per-project Bots current-branch pointer in Settings search and opens Project settings > Worktrees (#12668)', async () => {
    seedStores()
    useSettingsHostStore.setState({ hostId: null })
    useProjectSettings.setState({ shown: null })
    useProjectsStore.setState({
      projects: [
        {
          path: '/work/demo',
          name: 'demo',
          missing: false,
          lastOpenedAt: 1,
          repositories: [{ path: '/work/demo', name: 'demo', source: 'root', git: true }],
        },
      ],
    })
    useViewStore.setState({ projectPath: '/work/demo' })
    openSettings('general')

    const guard = mountGuard()
    try {
      applyLanguage('en')
      const view = render(<SettingsContent />, guard.rootOptions)
      await settle()
      const search = view.baseElement.querySelector<HTMLInputElement>(
        '.kettu-settings__search input',
      )
      expect(search).not.toBeNull()

      for (const query of ['current branch', 'worktree', 'project worktree', 'bot']) {
        act(() => {
          fireEvent.change(search!, { target: { value: query } })
        })
        await settle()
        const names = [...view.baseElement.querySelectorAll('.k-result b')].map(
          (el) => el.textContent,
        )
        expect(names, `en query "${query}"`).toContain('Let Bots work on the current branch')
      }

      applyLanguage('zh-CN')
      for (const query of ['当前分支', 'worktree', '项目工作树', 'Bot']) {
        act(() => {
          fireEvent.change(search!, { target: { value: query } })
        })
        await settle()
        const names = [...view.baseElement.querySelectorAll('.k-result b')].map(
          (el) => el.textContent,
        )
        expect(names, `zh-CN query "${query}"`).toContain('允许 Bot 直接改当前分支')
      }

      // Clicking the search result jumps to Developer tools › Worktrees where the pointer opens Project settings › Worktrees.
      const matchButton = [
        ...view.baseElement.querySelectorAll<HTMLButtonElement>('.k-result'),
      ].find((btn) => btn.textContent?.includes('允许 Bot 直接改当前分支'))
      expect(matchButton).not.toBeNull()
      act(() => {
        fireEvent.click(matchButton!)
      })
      await settle()
      expect(useViewStore.getState().settings.section).toBe('devtools')
      const row = view.baseElement.querySelector('[data-setting-row="bots-on-current-branch"]')
      expect(row).not.toBeNull()
      const openBtn = row!.querySelector('button')
      expect(openBtn).not.toBeNull()
      act(() => {
        fireEvent.click(openBtn!)
      })
      await settle()
      expect(useViewStore.getState().settings.open).toBe(false)
      expect(useProjectSettings.getState().shown).toEqual({ path: '/work/demo', page: 'worktrees' })
      guard.expectNoCrash('Settings › search › bots-on-current-branch')
    } finally {
      useProjectSettings.setState({ shown: null })
      guard.restore()
    }
  })

  it.each(['en', 'zh-CN'] as const)(
    'mounts Settings › Harnesses and agent marks for Doubao CLI and GitLab Duo (%s)',
    async (locale) => {
      applyLanguage(locale)
      seedStores()
      const base = useAgentsStore.getState().byId['claude-code']!
      const doubao = {
        ...base,
        id: 'doubao' as const,
        harnessId: 'doubao' as const,
        harnessName: 'Doubao CLI',
        name: 'Doubao CLI',
        launchCommand: 'doubao acp serve',
        state: 'not-installed' as const,
      }
      const gitlabDuo = {
        ...base,
        id: 'gitlab-duo' as const,
        harnessId: 'gitlab-duo' as const,
        harnessName: 'GitLab Duo',
        name: 'GitLab Duo',
        launchCommand: 'duo acp',
        state: 'not-installed' as const,
      }
      useAgentsStore.setState((s) => ({
        byId: { ...s.byId, doubao, 'gitlab-duo': gitlabDuo },
        order: [...s.order, 'doubao', 'gitlab-duo'],
      }))
      openSettings('harnesses')

      const guard = mountGuard()
      try {
        render(
          <>
            <AgentMark agent="doubao" size={16} />
            <AgentMark agent="doubao" size={16} mono />
            <AgentMark agent="gitlab-duo" size={16} />
            <AgentMark agent="gitlab-duo" size={16} mono />
            <SettingsContent />
          </>,
          guard.rootOptions,
        )
        await settle()
        guard.expectNoCrash(`Settings › harnesses (${locale})`)
        for (const id of ['doubao', 'gitlab-duo'] as const) {
          act(() => openSettingsItem('harnesses', id))
          await settle()
          guard.expectNoCrash(`Settings › harnesses › ${id} (${locale})`)
        }
      } finally {
        guard.restore()
      }
    },
  )
})

describe.each(['en', 'zh-CN'] as const)(
  'Settings › Harnesses › DeepSeek Harness mounts cleanly (%s)',
  (locale) => {
    it('renders profile, active plugins, other-profile plugins, and warnings without crashing', async () => {
      applyLanguage(locale)
      seedStores()
      const deepseekStatus = {
        ...Object.values(useAgentsStore.getState().byId)[0]!,
        id: 'deepseek' as const,
        harnessId: 'deepseek' as const,
        name: 'DeepSeek Harness',
        harnessName: 'DeepSeek Harness',
        version: '0.4.0-rc.1',
        protocol: 'dsh-sdk' as const,
      }
      useAgentsStore.setState((state) => ({
        byId: { ...state.byId, deepseek: deepseekStatus },
        order: state.order.includes('deepseek') ? state.order : [...state.order, 'deepseek'],
        details: {
          ...state.details,
          deepseek: {
            cliVersion: null,
            config: [],
            dsh: {
              profile: 'sdk-preset',
              supportsPresets: true,
              homeExists: true,
              profileExists: true,
              activePlugins: [
                {
                  name: 'dsh-rea',
                  version: '0.5.1',
                  title: 'DSH REA',
                  description: 'MCP tool collection',
                  status: 'enabled',
                  source: 'bundle',
                },
                {
                  name: '@local/custom-ui',
                  version: '1.0.0',
                  title: null,
                  description: 'Custom panel plugin',
                  status: 'disabled',
                  source: 'bundle',
                  hasClientUi: true,
                },
              ],
              otherProfilePlugins: [
                {
                  name: 'dsh-pure',
                  version: '1.2.0',
                  title: 'DSH Pure',
                  description: 'Custom modes and session panel',
                  profiles: ['desktop', 'web'],
                  enabledInOther: true,
                  hasClientUi: true,
                },
              ],
              otherProfiles: ['desktop', 'web'],
              warnings: [
                {
                  plugin: 'dsh-broken',
                  kind: 'incompatible',
                  message: 'Plugin dsh-broken@0.1.0 is incompatible with dsh 0.4.0-rc.1',
                  source: 'runtime',
                },
              ],
              scannedAt: Date.now(),
            },
          },
        },
      }))

      openHarnessSettings('deepseek')
      const guard = mountGuard()
      try {
        render(<SettingsContent />, guard.rootOptions)
        await settle()
        guard.expectNoCrash(`Settings › Harnesses › DeepSeek Harness (${locale})`)
      } finally {
        guard.restore()
      }
    })
  },
)
