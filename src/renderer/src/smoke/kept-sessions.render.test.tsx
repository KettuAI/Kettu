// Kept-session slot isolation, LRU/lifecycle eviction, Composer preservation across visits,
// rapid openSession ordering, and post-paint deferred file-index refreshes.

import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { undoDepth } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PermissionOption, ThreadEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { lazyPart, useReadyValue } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { useBotFirstSendHandoff } from '@renderer/features/bots/use-bot-first-send-handoff'
import { clearDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { loadMarkdown } from '@renderer/features/session/markdown/preload'
import { MainArea } from '@renderer/features/shell/main-area'
import { applyLanguage } from '@renderer/lib/i18n'
import { POST_PAINT_IDLE_DELAY_MS } from '@renderer/lib/idle-defer'
import { useBotsStore } from '@renderer/stores/bots'
import { useFilesStore } from '@renderer/stores/files'
import {
  addPendingSession,
  clearPendingSessions,
  failPendingSession,
  removePendingSession,
} from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  newSessionAt,
  newSessionPanel,
  openNewSession,
  openRoutines,
  openSession,
  showCreatedSession,
  THIS_COMPUTER,
  useViewStore,
} from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const PROJECT = '/Users/me/code/app'
const REMOTE_HOST = 'host-remote'
const REMOTE_PROJECT = `kettu-host:${REMOTE_HOST}:/srv/remote-app`
const OPTIONS: PermissionOption[] = [
  { id: 'yes', name: 'Allow', kind: 'allow_once' },
  { id: 'no', name: 'Deny', kind: 'reject_once' },
]

function makeReplica(
  id: string,
  projectPath: string,
  options?: { running?: boolean; waitingPermission?: boolean },
) {
  const running = options?.running ?? false
  const waitingPermission = options?.waitingPermission ?? false
  const entries: ThreadEntry[] = [
    {
      kind: 'user',
      id: `${id}-u1`,
      content: [{ type: 'text', text: `Prompt in ${id}` }],
      sentAt: 1,
    } as ThreadEntry,
    {
      kind: 'agent',
      id: `${id}-a1`,
      markdown: `Reply in ${id}`,
      attachments: [],
      streaming: running,
    } as ThreadEntry,
  ]
  if (waitingPermission) {
    entries.push({
      kind: 'tool',
      id: `${id}-perm`,
      title: `run ${id}`,
      toolKind: 'execute',
      status: 'pending',
      locations: [],
      content: [],
      rawInput: `run ${id}`,
      permission: { requestId: `req-${id}`, options: OPTIONS, risk: 'safe' },
      permissionResult: null,
    } as ThreadEntry)
  }
  return {
    status: 'ready' as const,
    error: null,
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    plan: null,
    state: {
      order: entries.map((e) => e.id),
      byId: Object.fromEntries(entries.map((e) => [e.id, e])),
      session: {
        id,
        agentId: 'claude-code' as const,
        projectPath,
        status: waitingPermission
          ? ('awaiting_permission' as const)
          : running
            ? ('running' as const)
            : ('ready' as const),
        origin: 'user' as const,
        parentId: null,
        title: `Session ${id}`,
        commands: [],
        config: [],
        queue: [],
        turnStartedAt: running || waitingPermission ? 1 : null,
      },
    },
  }
}

function seedSession(
  id: string,
  projectPath: string,
  options?: { running?: boolean; waitingPermission?: boolean },
) {
  const base = useSessionsStore.getState().byId['pinned']!
  useSessionsStore.getState().upsertMany([
    {
      ...base,
      id,
      projectPath,
      title: `Session ${id}`,
      status: options?.waitingPermission
        ? 'awaiting_permission'
        : options?.running
          ? 'running'
          : 'ready',
      permissionCount: options?.waitingPermission ? 1 : 0,
      archivedAt: null,
      pinnedAt: null,
    },
  ])
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [id]: makeReplica(id, projectPath, options) as never,
    },
  }))
}

const { kettu } = window
let requests: { method: string; params: unknown }[] = []

beforeEach(async () => {
  applyLanguage('en')
  requests = []
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200)
  const request = (method: string, params: unknown) => {
    requests.push({ method, params })
    if (method === 'files.list') {
      return Promise.resolve({
        paths: ['README.md'],
        folders: [],
        ignored: [],
        ignoredFolders: [],
        truncated: false,
      })
    }
    if (method === 'permissions.respond' || method === 'sessions.cancel') {
      return Promise.resolve(undefined)
    }
    return new Promise(() => {})
  }
  Object.defineProperty(window, 'kettu', {
    configurable: true,
    value: new Proxy(kettu, {
      get: (known, key) => (key === 'agents' ? { request } : Reflect.get(known, key)),
    }),
  })
  seedStores()
  useFilesStore.setState({ byProject: {}, folderReads: {}, linkChecks: {} })
  useViewStore.setState({
    hostFilter: null,
    settings: { open: false, section: null, item: null },
  })
  await settle()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  clearPendingSessions()
  useThreadsStore.setState({ replicas: {} })
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

describe('KeptSessions slot isolation, eviction, and deferred switching', () => {
  it('isolates hidden kept slots from Escape, permission keys, and reveal-entry while preserving Composer DOM and draft', async () => {
    seedSession('slot-a', PROJECT, { running: true, waitingPermission: true })
    seedSession('slot-b', PROJECT)
    writeDraft('slot-a', 'keep my draft intact')

    act(() => openSession('slot-a', PROJECT))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    const composerBefore = container.querySelector<HTMLElement>('[data-composer-session="slot-a"]')
    expect(composerBefore).toBeTruthy()
    expect(
      container.querySelector('[data-kept-slot="active"] [data-thread-body="slot-a"]'),
    ).toBeTruthy()

    // Switch to slot-b: slot-a moves into a hidden kept slot at rest.
    act(() => openSession('slot-b', PROJECT))
    await settle()

    const hiddenSlotA = container.querySelector<HTMLElement>('[data-kept-slot="hidden"]')
    expect(hiddenSlotA).toBeTruthy()
    expect(hiddenSlotA?.hasAttribute('data-at-rest')).toBe(true)
    expect(hiddenSlotA?.querySelector('[data-thread-body="slot-a"]')).toBeTruthy()
    expect(
      container.querySelector('[data-kept-slot="active"] [data-thread-body="slot-b"]'),
    ).toBeTruthy()

    // Pressing Escape, Enter, or 1 while slot-b is active must NEVER cancel or answer hidden slot-a.
    requests = []
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Escape' })
      fireEvent.keyDown(document.body, { key: 'Enter' })
      fireEvent.keyDown(document.body, { key: '1' })
    })
    await settle()
    expect(
      requests.filter((r) => r.method === 'sessions.cancel' || r.method === 'permissions.respond'),
    ).toEqual([])

    // reveal-entry targeting hidden slot-a must not scroll the hidden DOM.
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView')
    act(() => emitAppEvent({ kind: 'reveal-entry', sessionId: 'slot-a', entryId: 'slot-a-a1' }))
    await settle()
    expect(scrollSpy).not.toHaveBeenCalled()

    // Switching back to slot-a preserves the exact Composer DOM node and draft text.
    act(() => openSession('slot-a', PROJECT))
    await settle()
    const composerAfter = container.querySelector<HTMLElement>('[data-composer-session="slot-a"]')
    expect(composerAfter).toBe(composerBefore)
    expect(composerAfter?.textContent).toContain('keep my draft intact')
  })

  it('keeps a session at rest behind a page, lets go of it when it is archived, and ends New session', async () => {
    seedSession('behind-a', PROJECT)
    seedSession('behind-b', PROJECT)
    act(() => openSession('behind-a', PROJECT))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()
    const threadOf = (id: string) => container.querySelector(`[data-thread-body="${id}"]`)
    const before = threadOf('behind-a')
    expect(before).toBeTruthy()

    act(() => openRoutines())
    await settle()
    expect(threadOf('behind-a')).toBe(before)
    expect(container.querySelector('[data-kept-slot="active"]')).toBeNull()
    expect(before?.closest('[data-split-root]')?.closest('[data-at-rest]')).toBeTruthy()

    act(() => openSession('behind-a', PROJECT))
    await settle()
    expect(threadOf('behind-a')).toBe(before)
    expect(before?.closest('[data-at-rest]')).toBeNull()

    act(() => openSession('behind-b', PROJECT))
    await settle()
    act(() => openRoutines())
    await settle()
    act(() => {
      const { byId, upsertMany } = useSessionsStore.getState()
      upsertMany([{ ...byId['behind-a']!, archivedAt: Date.now() }])
    })
    await settle()
    expect(threadOf('behind-a')).toBeNull()
    expect(threadOf('behind-b')).toBeTruthy()

    act(() => openNewSession(PROJECT, null))
    await settle()
    const newSessionShown = (): boolean =>
      [...container.querySelectorAll('[data-split-root] [data-composer]')].some(
        (composer) => !composer.closest('[data-kept-slot]'),
      )
    expect(newSessionShown()).toBe(true)
    act(() => openRoutines())
    await settle()
    expect(newSessionShown()).toBe(false)
  })

  it('evicts hidden kept slots on LRU overflow, deletion, archive, project archive, and host filter switch', async () => {
    seedSession('ev-1', PROJECT)
    seedSession('ev-2', PROJECT)
    seedSession('ev-3', PROJECT)
    seedSession('ev-4', PROJECT)
    seedSession(`kettu-host:${REMOTE_HOST}:ev-remote`, REMOTE_PROJECT)

    act(() => openSession('ev-1', PROJECT))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    act(() => openSession('ev-2', PROJECT))
    await settle()
    act(() => openSession('ev-3', PROJECT))
    await settle()
    // Desktop single pane holds 3 slots total (ev-1, ev-2 hidden + ev-3 active).
    expect(container.querySelectorAll('[data-thread-body]')).toHaveLength(3)

    // Opening ev-4 LRU-evicts ev-1.
    act(() => openSession('ev-4', PROJECT))
    await settle()
    expect(container.querySelector('[data-thread-body="ev-1"]')).toBeNull()
    expect(container.querySelectorAll('[data-thread-body]')).toHaveLength(3)

    // Archiving hidden ev-2 immediately unmounts it.
    act(() => {
      const prev = useSessionsStore.getState().byId['ev-2']!
      useSessionsStore.getState().upsertMany([{ ...prev, archivedAt: Date.now() }])
    })
    await settle()
    expect(container.querySelector('[data-thread-body="ev-2"]')).toBeNull()

    // Deleting hidden ev-3 immediately unmounts it.
    act(() => {
      useSessionsStore.getState().remove('ev-3')
    })
    await settle()
    expect(container.querySelector('[data-thread-body="ev-3"]')).toBeNull()

    // Visiting a remote session then returning locally and filtering to THIS_COMPUTER evicts the remote slot.
    const remoteId = `kettu-host:${REMOTE_HOST}:ev-remote`
    act(() => openSession(remoteId, REMOTE_PROJECT))
    await settle()
    act(() => openSession('ev-4', PROJECT))
    await settle()
    expect(container.querySelector(`[data-thread-body="${remoteId}"]`)).toBeTruthy()
    act(() => useViewStore.setState({ hostFilter: THIS_COMPUTER }))
    await settle()
    expect(container.querySelector(`[data-thread-body="${remoteId}"]`)).toBeNull()

    // Archiving a hidden session's owning project immediately evicts it.
    const siteProject = '/Users/me/code/site'
    seedSession('ev-site', siteProject)
    act(() => openSession('ev-site', siteProject))
    await settle()
    act(() => openSession('ev-4', PROJECT))
    await settle()
    expect(container.querySelector('[data-thread-body="ev-site"]')).toBeTruthy()
    act(() => {
      useProjectsStore.setState((s) => ({
        projects: s.projects.map((p) =>
          p.path === siteProject ? { ...p, archivedAt: Date.now() } : p,
        ),
      }))
    })
    await settle()
    expect(container.querySelector('[data-thread-body="ev-site"]')).toBeNull()
  })

  it('restores suspended input-history browsing across Activity revisits and yields to drafts written while hidden', async () => {
    seedSession('hist-a', PROJECT)
    seedSession('hist-b', PROJECT)
    writeDraft('hist-a', 'draft behind history')

    act(() => openSession('hist-a', PROJECT))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    const activeEditor = () =>
      EditorView.findFromDOM(
        container.querySelector<HTMLElement>('[data-kept-slot="active"] .cm-editor')!,
      )!

    const composerBefore = container.querySelector<HTMLElement>('[data-composer-session="hist-a"]')
    expect(composerBefore).toBeTruthy()
    expect(activeEditor().state.doc.toString()).toBe('draft behind history')

    // Move caret to 0 and browse up into sent input history.
    act(() => {
      activeEditor().focus()
      activeEditor().dispatch({ selection: { anchor: 0 } })
    })
    fireEvent.keyDown(activeEditor().contentDOM, { key: 'ArrowUp' })
    expect(activeEditor().state.doc.toString()).toBe('Prompt in hist-a')

    // Visit hist-b so hist-a is kept hidden in an Activity slot, then return.
    act(() => openSession('hist-b', PROJECT))
    await settle()
    expect(
      container.querySelector('[data-kept-slot="hidden"] [data-composer-session="hist-a"]'),
    ).toBeTruthy()

    act(() => openSession('hist-a', PROJECT))
    await settle()
    const composerAfter = container.querySelector<HTMLElement>('[data-composer-session="hist-a"]')
    expect(composerAfter).toBe(composerBefore)
    expect(activeEditor().state.doc.toString()).toBe('Prompt in hist-a')

    // ArrowDown restores the underlying draft with caret at 0.
    fireEvent.keyDown(activeEditor().contentDOM, { key: 'ArrowDown' })
    expect(activeEditor().state.doc.toString()).toBe('draft behind history')
    expect(activeEditor().state.selection.main.head).toBe(0)
    expect(readDraft('hist-a')).toBe('draft behind history')

    // Browse again, hide hist-a, mutate draft externally while hidden, and return: newer draft wins.
    fireEvent.keyDown(activeEditor().contentDOM, { key: 'ArrowUp' })
    expect(activeEditor().state.doc.toString()).toBe('Prompt in hist-a')

    act(() => openSession('hist-b', PROJECT))
    await settle()
    writeDraft('hist-a', 'newer draft written while hidden')

    act(() => openSession('hist-a', PROJECT))
    await settle()
    expect(container.querySelector<HTMLElement>('[data-composer-session="hist-a"]')).toBe(
      composerBefore,
    )
    expect(activeEditor().state.doc.toString()).toBe('newer draft written while hidden')

    clearDraft('hist-a')
    clearDraft('hist-b')
  })

  it('settles on the final session after 5 rapid switches and defers files.list until post-paint idle', async () => {
    const ids = ['r1', 'r2', 'r3', 'r4', 'r5']
    const projects = ids.map((id) => `/Users/me/code/${id}`)
    for (let i = 0; i < ids.length; i++) {
      seedSession(ids[i]!, projects[i]!)
    }

    vi.useFakeTimers()
    act(() => openSession(ids[0]!, projects[0]!))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )

    // Rapidly fire 5 session switches before the post-paint files.list delay elapses.
    act(() => {
      for (let i = 1; i < ids.length; i++) {
        openSession(ids[i]!, projects[i]!)
      }
    })

    // Synchronous store view immediately points at the final target.
    expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'r5' })
    expect(
      container.querySelector('[data-kept-slot="active"] [data-thread-body="r5"]'),
    ).toBeTruthy()
    // Initial files.list was deferred and intermediate switches never fired it.
    expect(requests.filter((r) => r.method === 'files.list')).toEqual([])

    // Advancing past post-paint idle delay triggers files.list only for the landed session r5.
    await act(async () => {
      vi.advanceTimersByTime(POST_PAINT_IDLE_DELAY_MS + 300)
    })
    const listedProjects = requests
      .filter((r) => r.method === 'files.list')
      .map((r) => (r.params as { projectPath?: string })?.projectPath)
    expect(listedProjects).toEqual([projects[4]])
  })

  it('hands off PendingSessionView to the created SessionView without flashing NewSessionView or dropping the floating board', async () => {
    seedSession('created-1', PROJECT, { running: true })
    const draftPanel = newSessionPanel(PROJECT)

    act(() => {
      openNewSession(PROJECT, 'claude-code')
      useViewStore.setState((s) => ({
        boardPlacement: 'floating',
        floatingBoardOpen: { ...s.floatingBoardOpen, [draftPanel]: true },
      }))
    })
    const paneId = newSessionAt()!
    expect(paneId).toBeTruthy()

    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    expect(container.querySelector('[data-kettu-region="new"]')).toBeTruthy()

    let pendingId = ''
    act(() => {
      pendingId = addPendingSession({
        messageId: 'msg-1',
        paneId,
        agentId: 'claude-code',
        hostId: null,
        projectPath: PROJECT,
        parentId: null,
        prompt: [{ type: 'text', text: 'First prompt' }],
        options: null,
        startedAt: Date.now(),
        error: null,
      })
    })
    await settle()

    // PendingSessionView renders the ChatComposer-shaped starting frame (not an editable composer target)
    // and keeps the floating board open.
    expect(container.querySelector('[data-kettu-region="new"]')).toBeNull()
    expect(container.querySelector('[data-after-sent]')).toBeTruthy()
    const startingBox = container.querySelector<HTMLElement>('[data-starting]')
    expect(startingBox).toBeTruthy()
    expect(startingBox?.hasAttribute('data-composer')).toBe(false)
    expect(startingBox?.querySelector('.ui-ccc__body')).toBeTruthy()
    expect(startingBox?.querySelector('.kettu-prompt__editor')).toBeTruthy()
    expect(startingBox?.querySelector('.ui-as-composer__tray.kettu-tray')).toBeTruthy()
    expect(container.querySelector('.ks-session-stage[data-floating-board="true"]')).toBeTruthy()

    // Inspect MutationRecords directly so any intermediate commit inside `act(...)` that mounts
    // NewSessionView or clears data-floating-board before the deferred commit is caught.
    let flashedNew = false
    let droppedFloatingBoard = false
    const hasRegionNew = (node: Node): boolean =>
      node instanceof Element &&
      (node.matches('[data-kettu-region="new"]') ||
        Boolean(node.querySelector('[data-kettu-region="new"]')))
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'childList') {
          for (const added of record.addedNodes) {
            if (hasRegionNew(added)) flashedNew = true
          }
        } else if (
          record.type === 'attributes' &&
          record.attributeName === 'data-floating-board' &&
          record.target instanceof Element &&
          record.target.getAttribute('data-floating-board') !== 'true'
        ) {
          droppedFloatingBoard = true
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true, attributes: true })

    act(() => {
      const shown = showCreatedSession(paneId, 'created-1', PROJECT, draftPanel)
      expect(shown).toBe(true)
      removePendingSession(pendingId)
    })
    await settle()
    observer.disconnect()

    expect(flashedNew).toBe(false)
    expect(droppedFloatingBoard).toBe(false)
    expect(container.querySelector('[data-kettu-region="new"]')).toBeNull()
    expect(
      container.querySelector('[data-kept-slot="active"] [data-thread-body="created-1"]'),
    ).toBeTruthy()
    expect(
      container.querySelector(
        '[data-kept-slot="active"] .ks-session-stage[data-floating-board="true"]',
      ),
    ).toBeTruthy()
  })

  it('keeps PendingSessionView stable when switching to another session and returns to NewSessionView when cancelled in place', async () => {
    seedSession('existing-1', PROJECT)
    act(() => openNewSession(PROJECT, 'claude-code'))
    const paneId = newSessionAt()!

    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    let pendingId = ''
    act(() => {
      pendingId = addPendingSession({
        messageId: 'msg-2',
        paneId,
        agentId: 'claude-code',
        hostId: null,
        projectPath: PROJECT,
        parentId: null,
        prompt: [{ type: 'text', text: 'Starting prompt' }],
        options: null,
        startedAt: Date.now(),
        error: null,
      })
    })
    await settle()
    expect(container.querySelector('[data-after-sent]')).toBeTruthy()

    // Clicking another session while starting must never flash NewSessionView before switching.
    let flashedNew = false
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (
            added instanceof Element &&
            (added.matches('[data-kettu-region="new"]') ||
              Boolean(added.querySelector('[data-kettu-region="new"]')))
          ) {
            flashedNew = true
          }
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true })

    act(() => openSession('existing-1', PROJECT))
    await settle()
    observer.disconnect()

    expect(flashedNew).toBe(false)
    expect(
      container.querySelector('[data-kept-slot="active"] [data-thread-body="existing-1"]'),
    ).toBeTruthy()

    // Returning to New session, hitting a start error, and cancelling must show NewSessionView.
    act(() => openNewSession(PROJECT, 'claude-code'))
    await settle()
    const nextPaneId = newSessionAt()!
    act(() => {
      pendingId = addPendingSession({
        messageId: 'msg-3',
        paneId: nextPaneId,
        agentId: 'claude-code',
        hostId: null,
        projectPath: PROJECT,
        parentId: null,
        prompt: [{ type: 'text', text: 'Will fail' }],
        options: null,
        startedAt: Date.now(),
        error: null,
      })
      failPendingSession(pendingId, { message: 'boom', code: null })
    })
    await settle()
    expect(container.querySelector('[data-kettu-region="new"]')).toBeNull()

    act(() => removePendingSession(pendingId))
    await settle()
    expect(container.querySelector('[data-kettu-region="new"]')).toBeTruthy()
  })

  it('holds the previous view in useReadyValue until a cold lazyPart finishes loading', async () => {
    let resolvePageB!: (mod: { default: () => ReactElement }) => void
    const PageB = lazyPart(
      () =>
        new Promise<{ default: () => ReactElement }>((resolve) => {
          resolvePageB = resolve
        }),
    )
    let rejectPageFail!: (error: Error) => void
    let failAttempt = 0
    const PageFail = lazyPart(() => {
      failAttempt += 1
      if (failAttempt > 1) return Promise.reject(new Error('chunk failed'))
      return new Promise<{ default: () => ReactElement }>((_resolve, reject) => {
        rejectPageFail = reject
      })
    })
    const PageA = () => <div data-view="a">Page A</div>
    const PageC = () => <div data-view="c">Page C</div>

    function Harness({ route }: { route: 'a' | 'b' | 'c' | 'fail' }) {
      const target = route === 'b' ? PageB : route === 'fail' ? PageFail : null
      const shown = useReadyValue(route, target, { fallbackAfterMs: 5000 })
      return (
        <ErrorBoundary
          label="lazy-test"
          resetKey={shown}
          fallback={() => <div data-view="error">Error</div>}
        >
          <PartBoundary fallback={<div data-view="blank">Blank</div>}>
            {shown === 'a' ? (
              <PageA />
            ) : shown === 'b' ? (
              <PageB />
            ) : shown === 'c' ? (
              <PageC />
            ) : (
              <PageFail />
            )}
          </PartBoundary>
        </ErrorBoundary>
      )
    }

    const { container, rerender } = render(<Harness route="a" />)
    expect(container.querySelector('[data-view="a"]')).toBeTruthy()

    let flashedBlank = false
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (
            added instanceof Element &&
            (added.matches('[data-view="blank"]') ||
              Boolean(added.querySelector('[data-view="blank"]')))
          ) {
            flashedBlank = true
          }
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true })

    // Switching to an unloaded lazyPart keeps Page A visible while preload runs.
    rerender(<Harness route="b" />)
    await settle()
    expect(container.querySelector('[data-view="a"]')).toBeTruthy()
    expect(container.querySelector('[data-view="blank"]')).toBeNull()

    // Resolving Page B swaps directly from Page A to Page B with zero blank frame.
    await act(async () => {
      resolvePageB({ default: () => <div data-view="b">Page B</div> })
      await PageB.preload()
    })
    await settle()
    observer.disconnect()

    expect(flashedBlank).toBe(false)
    expect(container.querySelector('[data-view="b"]')).toBeTruthy()

    // A rejected preload releases the hold so the ErrorBoundary surfaces the error.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rerender(<Harness route="fail" />)
      await settle()
      expect(container.querySelector('[data-view="b"]')).toBeTruthy()
      await act(async () => {
        rejectPageFail(new Error('chunk failed'))
        await Promise.resolve()
      })
      await settle()
      expect(container.querySelector('[data-view="error"]')).toBeTruthy()
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps Bot first-send pending view mounted until summary, thread replica, and renderers are ready', async () => {
    await loadMarkdown()
    const botId = 'bot-handoff'
    const chatId = 'default'
    const sessionId = 'bot-sess-1'

    function Probe(props: {
      chatSessionId: string | null
      hasChatSummary: boolean
      waitingSummary: boolean
    }) {
      const pending = useBotFirstSendHandoff({
        botId,
        chatId,
        isDefaultMain: true,
        chatSessionId: props.chatSessionId,
        hasChatSummary: props.hasChatSummary,
        waitingSummary: props.waitingSummary,
        external: false,
      })
      return <div data-pending={pending ? 'yes' : 'no'} />
    }

    useBotsStore.setState({
      pendingMain: {
        [botId]: { content: [{ type: 'text', text: 'Hi bot' }], startedAt: 100 },
      },
      pendingChat: {},
    })

    const { container, rerender } = render(
      <Probe chatSessionId={null} hasChatSummary={false} waitingSummary={false} />,
    )
    expect(container.querySelector('[data-pending="yes"]')).toBeTruthy()

    // Host assigns chatSessionId first (`receiveBot`), then `finally` clears `pendingMain` before
    // the session summary or thread replica arrives.
    rerender(<Probe chatSessionId={sessionId} hasChatSummary={false} waitingSummary={true} />)
    act(() => {
      useBotsStore.setState({ pendingMain: {} })
    })
    expect(container.querySelector('[data-pending="yes"]')).toBeTruthy()

    // Summary arrives before thread replica: still hold pending view so no ThreadSkeleton flashes.
    rerender(<Probe chatSessionId={sessionId} hasChatSummary={true} waitingSummary={false} />)
    expect(container.querySelector('[data-pending="yes"]')).toBeTruthy()

    // Thread replica becomes ready: releases atomically into SessionView.
    act(() => {
      useThreadsStore.setState((s) => ({
        replicas: { ...s.replicas, [sessionId]: makeReplica(sessionId, PROJECT) as never },
      }))
    })
    await settle()
    expect(container.querySelector('[data-pending="no"]')).toBeTruthy()

    // A failed send that clears pendingMain while chatSessionId stays null releases immediately.
    act(() => {
      useBotsStore.setState({
        pendingMain: {
          [botId]: { content: [{ type: 'text', text: 'Retry' }], startedAt: 200 },
        },
      })
    })
    rerender(<Probe chatSessionId={null} hasChatSummary={false} waitingSummary={false} />)
    expect(container.querySelector('[data-pending="yes"]')).toBeTruthy()
    act(() => {
      useBotsStore.setState({ pendingMain: {} })
    })
    expect(container.querySelector('[data-pending="no"]')).toBeTruthy()
  })

  it('renders BotWorkbench directly for an unarchived bot_main session without flashing SessionView', async () => {
    const botSessionId = 'bot-main-sess-1'
    const base = useSessionsStore.getState().byId['running']!
    useSessionsStore.getState().upsertMany([
      {
        ...base,
        id: botSessionId,
        origin: 'bot_main',
        archivedAt: null,
        bot: { botId: 'bot-direct', botName: 'Direct Bot', role: 'main' },
      },
    ])
    act(() => openNewSession(PROJECT, 'claude-code'))
    const { container } = render(
      <TooltipProvider>
        <MainArea />
      </TooltipProvider>,
    )
    await settle()

    let mountedStandaloneSession = false
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (
            added instanceof Element &&
            (added.matches(`[data-thread-body="${botSessionId}"]`) ||
              Boolean(added.querySelector(`[data-thread-body="${botSessionId}"]`)))
          ) {
            // Standalone SplitView SessionView mounts inside [data-kept-slot], never inside BotWorkbench.
            if (added.closest('[data-kept-slot]') || added.querySelector('[data-kept-slot]')) {
              mountedStandaloneSession = true
            }
          }
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true })

    act(() => openSession(botSessionId, PROJECT))
    await settle()
    observer.disconnect()

    expect(mountedStandaloneSession).toBe(false)
    expect(useViewStore.getState().main).toEqual({ kind: 'bot', botId: 'bot-direct' })
  })

  it('recycles evicted ComposerView across same-commit session switches with clean state isolation and destroys unclaimed views', async () => {
    const ids = ['rc-1', 'rc-2', 'rc-3', 'rc-4']
    for (const id of ids) seedSession(id, PROJECT)
    writeDraft('rc-1', 'initial rc-1')
    writeDraft('rc-4', 'draft for rc-4')

    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy')
    const tabFocusSpy = vi.spyOn(EditorView.prototype, 'setTabFocusMode')
    try {
      act(() => openSession('rc-1', PROJECT))
      const { container, unmount } = render(
        <TooltipProvider>
          <MainArea />
        </TooltipProvider>,
      )
      await settle()

      const activeEditorEl = () =>
        container.querySelector<HTMLElement>('[data-kept-slot="active"] .cm-editor')!
      const editor1Dom = activeEditorEl()
      const editor1View = EditorView.findFromDOM(editor1Dom)!
      expect(editor1View.state.doc.toString()).toBe('initial rc-1')

      // Make an undoable edit in rc-1 and arm temporary Tab focus mode before eviction.
      act(() => {
        editor1View.dispatch({
          changes: { from: editor1View.state.doc.length, insert: ' edited' },
          userEvent: 'input.type',
        })
      })
      expect(undoDepth(editor1View.state)).toBeGreaterThan(0)
      fireEvent.keyDown(editor1View.contentDOM, { key: 'Escape', keyCode: 27 })

      // Visit rc-2 and rc-3 to fill both desktop hidden slots, then rc-4 to evict rc-1.
      act(() => openSession('rc-2', PROJECT))
      await settle()
      const editor2View = EditorView.findFromDOM(activeEditorEl())!
      act(() => openSession('rc-3', PROJECT))
      await settle()
      const editor3View = EditorView.findFromDOM(activeEditorEl())!
      const captured = new Set<unknown>([editor1View, editor2View, editor3View])
      const destroyedCaptured = () =>
        destroySpy.mock.instances.filter((inst) => captured.has(inst)).length
      expect(destroyedCaptured()).toBe(0)

      tabFocusSpy.mockClear()
      act(() => openSession('rc-4', PROJECT))
      await settle()

      const editor4Dom = activeEditorEl()
      const editor4View = EditorView.findFromDOM(editor4Dom)!
      // Evicted rc-1's EditorView was recycled into rc-4 in the same commit without destroy().
      expect(editor4Dom).toBe(editor1Dom)
      expect(editor4View).toBe(editor1View)
      expect(destroyedCaptured()).toBe(0)
      expect(tabFocusSpy).toHaveBeenCalledWith(false)
      expect(editor4View.state.doc.toString()).toBe('draft for rc-4')
      expect(undoDepth(editor4View.state)).toBe(0)

      // Unmounting destroys the active visible view synchronously and defers the 2 resting hidden views.
      unmount()
      expect(destroyedCaptured()).toBe(1)
      await Promise.resolve()
      expect(destroyedCaptured()).toBe(3)
    } finally {
      destroySpy.mockRestore()
      tabFocusSpy.mockRestore()
      for (const id of ids) clearDraft(id)
    }
  })

  it('declines recycling and destroys immediately when a composer has active pointer selection or nonzero scroll', async () => {
    const ids = ['nr-1', 'nr-2', 'nr-3', 'nr-4', 'nr-5']
    for (const id of ids) seedSession(id, PROJECT)

    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy')
    try {
      act(() => openSession('nr-1', PROJECT))
      const { container, unmount } = render(
        <TooltipProvider>
          <MainArea />
        </TooltipProvider>,
      )
      await settle()

      const activeEditorEl = () =>
        container.querySelector<HTMLElement>('[data-kept-slot="active"] .cm-editor')!

      // Case 1: Active mousedown without mouseup on nr-1 must destroy on eviction.
      const nr1View = EditorView.findFromDOM(activeEditorEl())!
      fireEvent.mouseDown(nr1View.contentDOM, { button: 0, buttons: 1 })

      // Case 2: Nonzero scroll offset on nr-2 must destroy on eviction.
      act(() => openSession('nr-2', PROJECT))
      await settle()
      const nr2View = EditorView.findFromDOM(activeEditorEl())!
      nr2View.scrollDOM.scrollTop = 120
      fireEvent.scroll(nr2View.scrollDOM)

      act(() => openSession('nr-3', PROJECT))
      await settle()

      // Evict nr-1 -> nr-1 must be destroyed synchronously before microtasks run, and nr-4 gets a fresh view.
      act(() => openSession('nr-4', PROJECT))
      expect(destroySpy.mock.instances).toContain(nr1View)
      await settle()
      const nr4View = EditorView.findFromDOM(activeEditorEl())!
      expect(nr4View).not.toBe(nr1View)

      // Evict nr-2 -> nr-2 must be destroyed synchronously before microtasks run, and nr-5 gets a fresh view.
      act(() => openSession('nr-5', PROJECT))
      expect(destroySpy.mock.instances).toContain(nr2View)
      await settle()
      const nr5View = EditorView.findFromDOM(activeEditorEl())!
      expect(nr5View).not.toBe(nr2View)

      unmount()
      await Promise.resolve()
    } finally {
      destroySpy.mockRestore()
      for (const id of ids) clearDraft(id)
    }
  })

  it('declines visible-to-visible recycling and preserves markdown focus updates after settled eviction', async () => {
    const ids = ['fg-1', 'fg-2', 'fg-3', 'fg-bold']
    for (const id of ids) seedSession(id, PROJECT)
    writeDraft('fg-bold', '**bold**')
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy')
    try {
      // Visible New session -> non-kept session must destroy immediately (no visible->visible recycle).
      act(() => openNewSession(PROJECT, 'claude-code'))
      const { container, unmount } = render(
        <TooltipProvider>
          <MainArea />
        </TooltipProvider>,
      )
      await settle()

      const newSessionDom = container.querySelector<HTMLElement>('.cm-editor')!
      const newSessionView = EditorView.findFromDOM(newSessionDom)!
      act(() => {
        newSessionView.focus()
        fireEvent.focus(newSessionView.contentDOM)
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(newSessionView.hasFocus).toBe(true)

      act(() => openSession('fg-1', PROJECT))
      expect(destroySpy.mock.instances).toContain(newSessionView)
      await settle()

      const activeEditorEl = () =>
        container.querySelector<HTMLElement>('[data-kept-slot="active"] .cm-editor')!
      const fg1View = EditorView.findFromDOM(activeEditorEl())!
      expect(fg1View).not.toBe(newSessionView)
      act(() => {
        fg1View.focus()
        fireEvent.focus(fg1View.contentDOM)
      })
      await new Promise((resolve) => setTimeout(resolve, 25))

      // Hide fg-1 behind fg-2 and fg-3 so it settles, then evict it into fg-bold (**bold**).
      act(() => openSession('fg-2', PROJECT))
      await settle()
      act(() => openSession('fg-3', PROJECT))
      await settle()
      act(() => openSession('fg-bold', PROJECT))
      await settle()

      const recycledDom = activeEditorEl()
      const recycledView = EditorView.findFromDOM(recycledDom)!
      expect(recycledView).toBe(fg1View)
      expect(recycledView.state.doc.toString()).toBe('**bold**')

      act(() => {
        recycledView.focus()
        fireEvent.focus(recycledView.contentDOM)
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(recycledView.hasFocus).toBe(true)
      expect(recycledDom.querySelectorAll('.cm-md-mark').length).toBeGreaterThanOrEqual(2)

      unmount()
      await Promise.resolve()
    } finally {
      hasFocusSpy.mockRestore()
      destroySpy.mockRestore()
      for (const id of ids) clearDraft(id)
    }
  })
})
