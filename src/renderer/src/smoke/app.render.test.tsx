import { act, cleanup, render } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiscoveredImportSession, SessionImportPreview } from '@shared/session-import'
import { SIDEBAR_PAGES } from '@shared/settings'
import { SIDEBAR_STYLES } from '@shared/sidebar-style'
import { computerNodeId, deviceNodeId, relayNodeId } from '@shared/remote/topology'
import { newSession } from '@renderer/app/actions'
import { Root } from '@renderer/app/root'
import { RowEndContext } from '@renderer/features/shell/corner'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { ImportSessionsDialog } from '@renderer/features/sidebar/import-sessions'
import { OPEN_PAGE } from '@renderer/features/sidebar/sidebar-pages'
import { applyLanguage } from '@renderer/lib/i18n'
import { closeSessionImportDialog, openSessionImportDialog } from '@renderer/stores/session-import'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { closeSidePanel, toggleSidePane, useViewStore } from '@renderer/stores/view'
import { closeTopology, openTopology, useTopologyStore } from '@renderer/stores/topology'
import { mountGuard, seedStores, seedTopology, settle } from './fixtures'

afterEach(() => {
  closeSessionImportDialog()
  cleanup()
})

const RUNS = (['en', 'zh-CN'] as const).flatMap((locale) =>
  SIDEBAR_STYLES.map((style) => [locale, style] as const),
)

describe.each(RUNS)('App shell mounts every page (%s, %s sidebar)', (locale, style) => {
  it('opens New session and each page without a crash', async () => {
    applyLanguage(locale)
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        onboarding: { ...s.settings.onboarding, done: true },
        appearance: { ...s.settings.appearance, sidebarStyle: style },
      },
    }))
    newSession()

    const guard = mountGuard()
    try {
      render(<Root />, guard.rootOptions)
      await settle()
      guard.expectNoCrash('App › New session')
      for (const page of SIDEBAR_PAGES) {
        act(() => OPEN_PAGE[page]())
        await settle()
        guard.expectNoCrash(`App › ${page}`)
      }
      act(() => openSessionImportDialog({ scope: 'all' }))
      await settle()
      guard.expectNoCrash('App › Import sessions dialog')
      act(() => closeSessionImportDialog())
      await settle()
      seedTopology()
      act(() => openTopology())
      await settle()
      guard.expectNoCrash('App › Network topology')
      for (const select of [
        deviceNodeId('phone'),
        relayNodeId('https://hz.relay.example'),
        computerNodeId('studio'),
        deviceNodeId('old-tablet'),
      ]) {
        act(() => useTopologyStore.setState({ select }))
        await settle()
        guard.expectNoCrash(`App › Network topology › ${select}`)
      }
      act(() => useTopologyStore.setState({ scope: 'fleet', select: null, showStandby: true }))
      await settle()
      guard.expectNoCrash('App › Network topology › All computers')
      act(() => closeTopology())
      useRemoteStore.setState({ status: null })
      act(() => openTopology())
      await settle()
      guard.expectNoCrash('App › Network topology › empty')
      act(() => closeTopology())
      await settle()
    } finally {
      guard.restore()
    }
  })
})

describe('Side panel and the window buttons', () => {
  function RowEnd() {
    return <span data-row-end={useContext(RowEndContext)} />
  }

  // Windows and Linux draw the window's buttons at the title row's right end, so the main column
  // must keep clear of them from the first frame it is laid out at full width (#9318).
  it.each([false, true])('gives the row end back as a close starts (maximized: %s)', (max) => {
    seedStores()
    const { container } = render(
      <SidePanelArea projectPath="/Users/me/code/app" panel="running">
        <RowEnd />
      </SidePanelArea>,
    )
    const state = () => [
      container.querySelector<HTMLElement>('.kettu-pane-area')?.dataset['glide'],
      container.querySelector<HTMLElement>('[data-row-end]')?.dataset['rowEnd'],
    ]
    expect(state()).toEqual([undefined, 'true'])
    act(() => toggleSidePane('running', 'files', true))
    expect(state()).toEqual(['open', 'false'])
    act(() => useViewStore.setState({ sidePaneMaximized: max }))
    act(() => closeSidePanel('running'))
    expect(state()).toEqual(['close', 'true'])
    act(() => toggleSidePane('running', 'files', true))
    expect(state()).toEqual(['open', 'false'])
    act(() => closeSidePanel('running'))
    expect(state()).toEqual(['close', 'true'])
  })
})

const SAMPLE_SESSIONS: DiscoveredImportSession[] = [
  {
    dedupeKey: 'claude-code\0/Users/me/.claude\0s-oauth',
    harnessId: 'claude-code',
    agentId: 'claude-code',
    acpSessionId: 's-oauth',
    remoteSessionId: null,
    title: 'Refactor OAuth token refresh retry',
    firstPrompt: 'Add a single-flight lock for concurrent token refresh requests.',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
    model: 'Opus 4.5',
    messageCount: 11,
    cwd: '/Users/me/.t3/worktrees/app/feat-oauth',
    cwdExists: true,
    attributedProjectPath: '/Users/me/code/app',
    worktreePath: '/Users/me/.t3/worktrees/app/feat-oauth',
    worktreeBranch: 'feat/oauth',
    externalWorktree: true,
    configDir: '/Users/me/.claude',
    canonicalConfigDir: '/Users/me/.claude',
    unregisteredConfigDir: false,
    canRegisterConfigDir: false,
    tier: 'native',
    historyInOriginalTool: false,
    channel: 'disk',
    cache: { lastRequestAt: Date.now() - 120_000, ttl: 3_600_000 },
    held: false,
    imported: false,
    importedSessionId: null,
    importedProjectPath: null,
  },
  {
    dedupeKey: 'claude-code\0/Users/me/.claude\0s-held',
    harnessId: 'claude-code',
    agentId: 'claude-code',
    acpSessionId: 's-held',
    remoteSessionId: null,
    title: 'Linux file watcher limit test',
    firstPrompt: 'Add unit coverage for inotify watch limits.',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-21T10:15:00.000Z',
    model: 'Opus 4.5',
    messageCount: 4,
    cwd: '/Users/me/code/app',
    cwdExists: true,
    attributedProjectPath: '/Users/me/code/app',
    worktreePath: null,
    worktreeBranch: null,
    externalWorktree: false,
    configDir: '/Users/me/.claude',
    canonicalConfigDir: '/Users/me/.claude',
    unregisteredConfigDir: false,
    canRegisterConfigDir: false,
    tier: 'native',
    historyInOriginalTool: false,
    channel: 'disk',
    cache: null,
    held: true,
    imported: false,
    importedSessionId: null,
    importedProjectPath: null,
  },
  {
    dedupeKey: 'zcode\0/Users/me/.zcode\0s-zcode',
    harnessId: 'zcode',
    agentId: null,
    acpSessionId: 's-zcode',
    remoteSessionId: 'zc-991',
    title: 'Windows path casing audit',
    firstPrompt: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
    model: null,
    messageCount: null,
    cwd: '/Users/me/code/new-site',
    cwdExists: true,
    attributedProjectPath: '/Users/me/code/new-site',
    worktreePath: null,
    worktreeBranch: null,
    externalWorktree: false,
    configDir: '/Users/me/.zcode',
    canonicalConfigDir: '/Users/me/.zcode',
    unregisteredConfigDir: false,
    canRegisterConfigDir: false,
    tier: 'resumable',
    historyInOriginalTool: true,
    channel: 'disk',
    cache: null,
    held: false,
    imported: false,
    importedSessionId: null,
    importedProjectPath: null,
  },
]

const SAMPLE_PREVIEW: SessionImportPreview = {
  dedupeKey: SAMPLE_SESSIONS[0]!.dedupeKey,
  harnessId: 'claude-code',
  agentId: 'claude-code',
  nativeSessionId: 's-oauth',
  title: SAMPLE_SESSIONS[0]!.title,
  firstPrompt: SAMPLE_SESSIONS[0]!.firstPrompt,
  latestReply: 'Updated `refreshInFlight` single-flight queue in `auth/client.ts`.',
  recentTurns: [],
  turnCount: 11,
  messageCount: 22,
  createdAt: SAMPLE_SESSIONS[0]!.createdAt,
  updatedAt: SAMPLE_SESSIONS[0]!.updatedAt,
  model: 'Opus 4.5',
  cwd: SAMPLE_SESSIONS[0]!.cwd,
  cwdExists: true,
  attributedProjectPath: SAMPLE_SESSIONS[0]!.attributedProjectPath,
  worktreePath: SAMPLE_SESSIONS[0]!.worktreePath,
  worktreeBranch: SAMPLE_SESSIONS[0]!.worktreeBranch,
  externalWorktree: true,
  configDir: SAMPLE_SESSIONS[0]!.configDir,
  unregisteredConfigDir: false,
  canRegisterConfigDir: false,
  tier: 'native',
  historyInOriginalTool: false,
  remoteSessionId: null,
  cache: SAMPLE_SESSIONS[0]!.cache ?? null,
  held: false,
  imported: false,
  importedSessionId: null,
  importedProjectPath: null,
}

const DIALOG_RUNS = (['en', 'zh-CN'] as const).flatMap((locale) =>
  (['light', 'dark'] as const).map((theme) => [locale, theme] as const),
)

describe.each(DIALOG_RUNS)(
  'ImportSessionsDialog mounts across states (%s, %s theme)',
  (locale, theme) => {
    it('mounts populated and empty states without crashing', async () => {
      applyLanguage(locale)
      seedStores()
      document.documentElement.dataset.theme = theme

      const origKettu = window.kettu
      let mode: 'populated' | 'empty' = 'populated'
      const patched = new Proxy(origKettu as unknown as Record<PropertyKey, unknown>, {
        get(target, key) {
          if (key === 'agents') {
            return {
              request: (method: string) => {
                if (method === 'sessions.discoverImportable') {
                  return Promise.resolve({
                    sessions: mode === 'populated' ? SAMPLE_SESSIONS : [],
                    projects:
                      mode === 'populated'
                        ? [
                            {
                              path: '/Users/me/code/app',
                              registered: true,
                              exists: true,
                              sessionCount: 2,
                              importableCount: 1,
                              latestUpdatedAt: Date.now(),
                              worktrees: [],
                              harnesses: ['claude-code'],
                            },
                            {
                              path: '/Users/me/code/new-site',
                              registered: false,
                              exists: true,
                              sessionCount: 1,
                              importableCount: 1,
                              latestUpdatedAt: Date.now(),
                              worktrees: [],
                              harnesses: ['zcode'],
                            },
                          ]
                        : [],
                    unregisteredConfigDirs: [],
                    warnings: [],
                    total: mode === 'populated' ? SAMPLE_SESSIONS.length : 0,
                    nextCursor: null,
                  })
                }
                if (method === 'sessions.previewImportable') {
                  return Promise.resolve(SAMPLE_PREVIEW)
                }
                return new Promise<never>(() => {})
              },
            }
          }
          return target[key]
        },
      })
      Object.defineProperty(window, 'kettu', { value: patched, configurable: true })

      const guard = mountGuard()
      try {
        const view = render(
          <ImportSessionsDialog open requestId={1} initialScope="all" onOpenChange={() => {}} />,
          guard.rootOptions,
        )
        await settle()
        guard.expectNoCrash(`ImportSessionsDialog (${locale}, ${theme}) populated`)

        mode = 'empty'
        view.rerender(
          <ImportSessionsDialog open requestId={2} initialScope="all" onOpenChange={() => {}} />,
        )
        await settle()
        guard.expectNoCrash(`ImportSessionsDialog (${locale}, ${theme}) empty`)
      } finally {
        Object.defineProperty(window, 'kettu', { value: origKettu, configurable: true })
        delete document.documentElement.dataset.theme
        guard.restore()
      }
    })
  },
)
