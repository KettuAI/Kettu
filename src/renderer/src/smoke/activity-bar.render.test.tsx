import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ActivityBar } from '@renderer/features/sidebar/activity-bar'
import { useSidebarNav } from '@renderer/features/sidebar/sidebar-nav'
import { newSession } from '@renderer/app/actions'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  openBot,
  openMarketplace,
  openOverview,
  openSession,
  openSettings,
  useViewStore,
} from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => {
  cleanup()
  useAgentInboxStore.setState({ byId: {}, hosts: {}, loadedHosts: {}, loaded: false })
})

function setupActivityEnv(locale: 'en' | 'zh-CN' = 'en') {
  applyLanguage(locale)
  seedStores()
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      onboarding: { ...s.settings.onboarding, done: true },
      appearance: { ...s.settings.appearance, sidebarStyle: 'activity' },
    },
  }))
  useViewStore.setState({
    sidebarCollapsed: false,
    sidebarDrawer: false,
    sidebarPeek: null,
    lastViewedSession: null,
    settings: { open: false, section: null, item: null },
  })
}

function renderActivityBar() {
  const guard = mountGuard()
  const rendered = render(
    <TooltipProvider delay={0}>
      <ActivityBar />
    </TooltipProvider>,
    guard.rootOptions,
  )
  return { ...rendered, guard }
}

/** Resets every seeded session and Bot to quiet idle state for isolated signal-tier assertions. */
function quietAllSessionsAndBots() {
  useSessionsStore.setState((s) => ({
    byId: Object.fromEntries(
      Object.entries(s.byId).map(([id, item]) => [
        id,
        {
          ...item,
          status: 'ready' as const,
          phase: null,
          attention: 'none' as const,
          permissionCount: 0,
          directPermissionCount: 0,
          stillRunning: null,
          workPending: undefined,
        },
      ]),
    ),
  }))
  useBotsStore.setState((s) => ({
    byId: Object.fromEntries(
      Object.entries(s.byId).map(([id, item]) => [
        id,
        {
          ...item,
          status: 'idle' as const,
          needsYouCount: 0,
          activeCount: 0,
          unread: false,
        },
      ]),
    ),
  }))
}

describe('ActivityBar Sessions button', () => {
  it('places Sessions right after New session before pages and handles all 4 clicks + fallback', async () => {
    setupActivityEnv('en')

    const { container, guard } = renderActivityBar()
    try {
      await settle()
      const session = useSessionsStore.getState().byId['pinned']!
      const bot = useBotsStore.getState().byId['release-bot']!
      expect(session).toBeDefined()
      expect(bot).toBeDefined()

      const items = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-ab-item]')).map(
        (el) => el.dataset.abItem,
      )
      expect(items[0]).toBe('newSession')
      expect(items[1]).toBe('sessions')
      // Inbox is hidden while there are no messages; seeding one brings `overview` right after Sessions.
      expect(items[2]).toBe('artifacts')
      expect(items).not.toContain('overview')

      act(() => {
        useAgentInboxStore.setState({
          byId: {
            'ab-msg-1': {
              id: 'ab-msg-1',
              sessionId: session.id,
              kind: 'report',
              renderKind: 'report',
              title: 'First message arrived',
              taskTitle: 'Session',
              createdAt: Date.now(),
              updatedAt: Date.now(),
              unread: true,
              status: 'open',
            },
          },
          hosts: { 'ab-msg-1': null },
          loadedHosts: { local: true },
          loaded: true,
        })
      })
      await settle()
      const itemsWithInbox = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-ab-item]'),
      ).map((el) => el.dataset.abItem)
      expect(itemsWithInbox[2]).toBe('overview')

      const sessionsBtn = container.querySelector<HTMLButtonElement>('[data-ab-item="sessions"]')!
      expect(sessionsBtn.hasAttribute('data-page')).toBe(false)

      // Fallback when no session was opened yet: on Overview + collapsed -> opens panel only.
      act(() => {
        openOverview()
        useViewStore.setState({ sidebarCollapsed: true, lastViewedSession: null })
      })
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBeNull()
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)
      expect(useViewStore.getState().main.kind).toBe('overview')

      // View a session -> Sessions is lit, no page is lit alongside it.
      act(() => openSession(session.id, session.projectPath))
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBe('page')
      expect(container.querySelectorAll('[data-page][aria-current="page"]')).toHaveLength(0)

      // Case 4: Main = session, Panel = Open -> collapses panel.
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(true)
      expect(useViewStore.getState().main.kind).toBe('session')

      // Case 3: Main = session, Panel = Collapsed -> opens panel.
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)
      expect(useViewStore.getState().main.kind).toBe('session')

      // Case 1: Main = page, Panel = Open -> returns to last viewed session; panel stays open.
      act(() => openMarketplace())
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBeNull()
      expect(sessionsBtn.getAttribute('aria-label')).toContain('Back to')
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: session.id })
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)

      // Case 2: Main = New session, Panel = Collapsed -> opens panel AND returns to last Bot.
      act(() => openBot(bot.id))
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBe('page')
      act(() => {
        newSession()
        useViewStore.setState({ sidebarCollapsed: true })
      })
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBeNull()
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)
      expect(useViewStore.getState().main).toEqual({ kind: 'bot', botId: bot.id })

      // Fallback after last viewed session is archived -> only opens panel, main stays on page.
      act(() => {
        openSession(session.id, session.projectPath)
      })
      await settle()
      act(() => {
        useSessionsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [session.id]: { ...s.byId[session.id]!, archivedAt: Date.now() },
          },
        }))
        openMarketplace()
        useViewStore.setState({ sidebarCollapsed: true })
      })
      await settle()
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)
      expect(useViewStore.getState().main.kind).toBe('marketplace')

      // Fallback after last viewed session is deleted -> only opens panel, main stays on page.
      const finished = useSessionsStore.getState().byId['finished']!
      act(() => openSession(finished.id, finished.projectPath))
      await settle()
      act(() => {
        const rest = { ...useSessionsStore.getState().byId }
        delete rest[finished.id]
        useSessionsStore.setState({ byId: rest })
        openOverview()
        useViewStore.setState({ sidebarCollapsed: true })
      })
      await settle()
      act(() => {
        fireEvent.click(sessionsBtn)
      })
      await settle()
      expect(useViewStore.getState().sidebarCollapsed).toBe(false)
      expect(useViewStore.getState().main.kind).toBe('overview')

      // Not lit while Settings is open over a session.
      act(() => {
        openBot(bot.id)
        openSettings('appearance')
      })
      await settle()
      expect(sessionsBtn.getAttribute('aria-current')).toBeNull()

      guard.expectNoCrash('ActivityBar Sessions click flows')
    } finally {
      guard.restore()
    }
  })

  it('shows collapsed-only signal dot priority, localized labels (zh-CN & en), and keyboard nav', async () => {
    setupActivityEnv('zh-CN')

    const { container, guard } = renderActivityBar()
    try {
      await settle()
      const session = useSessionsStore.getState().byId['pinned']!
      const bot = useBotsStore.getState().byId['release-bot']!
      expect(session).toBeDefined()
      expect(bot).toBeDefined()

      // Isolate signals, then seed 2 waiting items on Bot.
      act(() => {
        quietAllSessionsAndBots()
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [bot.id]: { ...s.byId[bot.id]!, needsYouCount: 2, status: 'needs_you' },
          },
        }))
        openBot(bot.id)
        useViewStore.setState({ sidebarCollapsed: false })
      })
      await settle()

      const sessionsBtn = container.querySelector<HTMLButtonElement>('[data-ab-item="sessions"]')!
      // Panel open -> no dot, zh-CN hide tooltip label.
      expect(sessionsBtn.querySelector('.kettu-ab-dot')).toBeNull()
      expect(sessionsBtn.getAttribute('aria-label')).toContain('收起会话列表')

      // Panel collapsed -> fox dot + zh-CN waiting label (no numeric pill).
      act(() => useViewStore.setState({ sidebarCollapsed: true }))
      await settle()
      expect(sessionsBtn.querySelector('.kettu-ab-badge')).toBeNull()
      expect(sessionsBtn.querySelector('.kettu-ab-dot')?.getAttribute('data-tone')).toBe('fox')
      expect(sessionsBtn.getAttribute('aria-label')).toContain('显示会话列表 · 2 件等你处理')

      // Clear waiting, set error + running + unread -> error danger dot wins.
      act(() => {
        quietAllSessionsAndBots()
        useSessionsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [session.id]: { ...s.byId[session.id]!, status: 'failed', attention: 'error' },
            ['running']: { ...s.byId['running']!, status: 'running', phase: 'working' },
            ['finished']: { ...s.byId['finished']!, attention: 'unread' },
          },
        }))
      })
      await settle()
      expect(sessionsBtn.querySelector('.kettu-ab-dot')?.getAttribute('data-tone')).toBe('danger')

      // Clear error, keep running + unread -> blue dot; a run alone shows no mark.
      act(() => {
        useSessionsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [session.id]: { ...s.byId[session.id]!, status: 'ready', attention: 'none' },
          },
        }))
      })
      await settle()
      expect(sessionsBtn.querySelector('.kettu-ab-dot')?.getAttribute('data-tone')).toBe('blue')
      expect(sessionsBtn.querySelector('[data-turn-dots]')).toBeNull()

      // Clear unread, keep running -> no mark.
      act(() => {
        useSessionsStore.setState((s) => ({
          byId: { ...s.byId, ['finished']: { ...s.byId['finished']!, attention: 'none' } },
        }))
      })
      await settle()
      expect(sessionsBtn.querySelector('.kettu-ab-dot, [data-turn-dots]')).toBeNull()

      // Arrow keys move from New session -> Sessions -> first page, and back.
      const newBtn = container.querySelector<HTMLButtonElement>('[data-ab-item="newSession"]')!
      const nav = container.querySelector<HTMLElement>('.kettu-ab-bar')!
      act(() => {
        newBtn.focus()
        fireEvent.keyDown(nav, { key: 'ArrowDown' })
      })
      expect(document.activeElement).toBe(sessionsBtn)
      act(() => {
        fireEvent.keyDown(nav, { key: 'ArrowDown' })
      })
      expect((document.activeElement as HTMLElement | null)?.dataset.abItem).toBe('artifacts')
      act(() => {
        fireEvent.keyDown(nav, { key: 'ArrowUp' })
      })
      expect(document.activeElement).toBe(sessionsBtn)

      // Switch to English and check singular/plural waiting labels.
      act(() => {
        applyLanguage('en')
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [bot.id]: { ...s.byId[bot.id]!, needsYouCount: 1, status: 'needs_you' },
          },
        }))
      })
      await settle()
      expect(sessionsBtn.getAttribute('aria-label')).toContain('Show session list · 1 needs you')

      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [bot.id]: { ...s.byId[bot.id]!, needsYouCount: 3, status: 'needs_you' },
          },
        }))
      })
      await settle()
      expect(sessionsBtn.getAttribute('aria-label')).toContain('Show session list · 3 need you')

      guard.expectNoCrash('ActivityBar Sessions signals & keyboard')
    } finally {
      guard.restore()
    }
  })

  it('reflects rebound newSession shortcut in ActivityBar and Classic sidebar nav (#11859)', async () => {
    setupActivityEnv('en')
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        shortcuts: { ...s.settings.shortcuts, overrides: { newSession: 'F1' } },
      },
    }))

    function ClassicNavEndProbe() {
      const { nav } = useSidebarNav()
      const item = nav?.find((entry) => entry.id === 'newSession')
      return <div data-testid="classic-new-session-end">{item?.end}</div>
    }

    const { container, guard } = renderActivityBar()
    const classic = render(<ClassicNavEndProbe />)
    try {
      await settle()
      const newBtn = container.querySelector<HTMLButtonElement>('[data-ab-item="newSession"]')!
      expect(newBtn.getAttribute('aria-label')).toBe('New session F1')
      expect(newBtn.getAttribute('aria-label')).not.toContain('⌘N')
      expect(newBtn.getAttribute('aria-label')).not.toContain('Ctrl+N')
      expect(newBtn.getAttribute('aria-keyshortcuts')).toBe('F1')

      const classicEnd = classic.getByTestId('classic-new-session-end')
      expect(classicEnd.textContent).toBe('F1')

      guard.expectNoCrash('New session rebound shortcut')
    } finally {
      classic.unmount()
      useSettingsStore.setState((s) => ({
        settings: { ...s.settings, shortcuts: { ...s.settings.shortcuts, overrides: {} } },
      }))
      guard.restore()
    }
  })
})
