import { act, cleanup, render } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredImportSession, SessionImportPreview } from '@shared/session-import'
import { SIDEBAR_PAGES } from '@shared/settings'
import { SIDEBAR_STYLES } from '@shared/sidebar-style'
import type { InstalledTheme } from '@shared/themes'
import { computerNodeId, deviceNodeId, relayNodeId } from '@shared/remote/topology'
import { poolNodeId } from '@shared/remote/topology-relays'
import { newSession } from '@renderer/app/actions'
import { Root } from '@renderer/app/root'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { RowEndContext } from '@renderer/features/shell/corner'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { ImportSessionsDialog } from '@renderer/features/sidebar/import-sessions'
import { OPEN_PAGE } from '@renderer/features/sidebar/sidebar-pages'
import { applyLanguage } from '@renderer/lib/i18n'
import { closeSessionImportDialog, openSessionImportDialog } from '@renderer/stores/session-import'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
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
      expect(document.querySelector('.topo-side')).toBeNull()
      act(() => useTopologyStore.setState({ details: true }))
      await settle()
      guard.expectNoCrash('App › Network topology › details')
      expect(document.querySelector('.topo-side')).not.toBeNull()
      for (const select of [
        deviceNodeId('phone'),
        relayNodeId('https://hz.relay.example'),
        poolNodeId('official'),
        poolNodeId('community'),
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

describe('A theme whose window background is a video', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function show(reduceMotion: 'system' | 'always', id: string) {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    // happy-dom has no video sizes to spy on.
    Object.defineProperties(HTMLVideoElement.prototype, {
      videoWidth: { value: 16, configurable: true },
      videoHeight: { value: 9, configurable: true },
    })
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) =>
      done(new Blob(['frame'])),
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:first-frame')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    // The videos a first frame is read from, which never enter the page.
    const readers: HTMLVideoElement[] = []
    const create = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: never) => {
      const element = create(tag, options)
      if (tag === 'video') readers.push(element as HTMLVideoElement)
      return element
    }) as typeof document.createElement)

    seedStores()
    const theme = {
      format: 2,
      name: id,
      backgrounds: { window: { src: 'assets/loop.mp4' } },
    }
    useThemesStore.setState({
      state: { installed: [{ id, theme } as unknown as InstalledTheme], chosen: id, failed: null },
      revision: 1,
    })
    motion(reduceMotion)
    const view = render(<ThemeRegionBackground region="window" />)
    const shown = {
      video: () => view.container.querySelector('video'),
      image: () => view.container.querySelector('img'),
      held: () => view.container.querySelector('canvas')?.style.display !== 'none',
    }
    // React makes the playing video through the same call, so only those outside the page count.
    const reading = () => readers.filter((video) => video.crossOrigin === 'anonymous')
    return { view, shown, reading, load, drawImage }
  }

  function hide(hidden: boolean): void {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
  }

  function motion(reduceMotion: 'system' | 'always'): void {
    act(() =>
      useSettingsStore.setState((s) => ({
        settings: { ...s.settings, appearance: { ...s.settings.appearance, reduceMotion } },
      })),
    )
  }

  it('shows the first frame, read once, instead of a video while motion is always reduced', async () => {
    const { view, shown, reading } = show('always', 'video-still')
    await settle()
    expect(shown.video()).toBeNull()
    expect(reading()).toHaveLength(1)
    act(() => void reading()[0]!.dispatchEvent(new Event('loadeddata')))
    await settle()
    expect(shown.image()?.src).toBe('blob:first-frame')
    expect(reading()[0]!.hasAttribute('src')).toBe(false)

    view.unmount()
    render(<ThemeRegionBackground region="window" />)
    await settle()
    expect(reading()).toHaveLength(1)

    // An updated theme has another video behind the same name.
    act(() => useThemesStore.setState({ revision: 2 }))
    await settle()
    expect(reading()).toHaveLength(2)

    // The setting takes effect at once, both ways.
    motion('system')
    expect(document.querySelector('video')).not.toBeNull()
    motion('always')
    expect(document.querySelector('video')).toBeNull()
  })

  it('does not try a video without a readable frame again', async () => {
    const { view, shown, reading } = show('always', 'video-broken')
    await settle()
    act(() => void reading()[0]!.dispatchEvent(new Event('error')))
    await settle()
    view.rerender(<ThemeRegionBackground region="window" />)
    await settle()
    expect(shown.image()).toBeNull()
    expect(shown.video()).toBeNull()
    expect(reading()).toHaveLength(1)
  })

  it('releases the video while the window is hidden and covers its return', async () => {
    const { shown, load, drawImage } = show('system', 'video-hidden')
    const video = shown.video()!
    expect(video.getAttribute('src')).toContain('loop.mp4')
    act(() => void video.dispatchEvent(new Event('playing')))

    hide(true)
    expect(shown.video()).toBeNull()
    expect(video.hasAttribute('src')).toBe(false)
    expect(load).toHaveBeenCalled()
    expect(drawImage).toHaveBeenCalledWith(video, 0, 0)
    expect(shown.held()).toBe(true)

    hide(false)
    expect(shown.video()).not.toBeNull()
    expect(shown.held()).toBe(true)
    act(() => void shown.video()!.dispatchEvent(new Event('playing')))
    expect(shown.held()).toBe(false)
  })
})
