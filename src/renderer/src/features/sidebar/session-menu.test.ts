import { Children, createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'

interface RecordedMenuItem {
  text: string
  disabled?: boolean
  onClick?: (event?: { detail?: number; preventBaseUIHandler?: () => void }) => void
}

const recordedItems: RecordedMenuItem[] = []
const recordedDialogActions: RecordedMenuItem[] = []
const hostMock = vi.fn().mockResolvedValue(undefined)
const toastMock = vi.fn()
const writeTextMock = vi.fn<(text: string) => Promise<void>>()
const deleteSessionMock = vi.fn()
const regenerateSessionTitleMock = vi.fn()
const dissolveRowsMock = vi.fn()
const markReturningMock = vi.fn()
let sessionsById: Record<string, SessionSummary> = {}
let regeneratingTitles: Record<string, true> = {}

function collectText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === 'string' || typeof child === 'number') return String(child)
      if (isValidElement<{ children?: ReactNode }>(child)) return collectText(child.props.children)
      return ''
    })
    .join('')
}

vi.mock('@hugeicons/core-free-icons', () => ({
  Archive01Icon: 'Archive01Icon',
  ArrowMoveDownRightIcon: 'ArrowMoveDownRightIcon',
  Cancel01Icon: 'Cancel01Icon',
  CancelCircleIcon: 'CancelCircleIcon',
  ComputerTerminal01Icon: 'ComputerTerminal01Icon',
  Copy01Icon: 'Copy01Icon',
  Delete02Icon: 'Delete02Icon',
  Download04Icon: 'Download04Icon',
  FolderOpenIcon: 'FolderOpenIcon',
  FolderRemoveIcon: 'FolderRemoveIcon',
  GitBranchIcon: 'GitBranchIcon',
  Layout2ColumnIcon: 'Layout2ColumnIcon',
  LinkSquare02Icon: 'LinkSquare02Icon',
  PencilEdit02Icon: 'PencilEdit02Icon',
  PinIcon: 'PinIcon',
  PinOffIcon: 'PinOffIcon',
  RefreshIcon: 'RefreshIcon',
  SidebarBottomIcon: 'SidebarBottomIcon',
  SidebarRightIcon: 'SidebarRightIcon',
  SlidersHorizontalIcon: 'SlidersHorizontalIcon',
  SparklesIcon: 'SparklesIcon',
  StopCircleIcon: 'StopCircleIcon',
  ViewIcon: 'ViewIcon',
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  Trans: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenuGroup: ({ children }: { children?: ReactNode }) =>
    createElement('div', { role: 'group' }, children),
  DropdownMenuItem: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) => {
    recordedItems.push({ text: collectText(children), disabled, onClick })
    return createElement('button', { type: 'button', disabled }, children)
  },
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuSeparator: () => createElement('hr'),
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) =>
    createElement('kbd', null, children),
  DropdownMenuSub: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))

vi.mock('@renderer/components/ui/alert-dialog', () => ({
  AlertDialog: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  AlertDialogAction: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => {
    recordedDialogActions.push({ text: collectText(children), onClick })
    return createElement('button', null, children)
  },
  AlertDialogCancel: ({ children }: { children?: ReactNode }) =>
    createElement('button', null, children),
  AlertDialogContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/fork-icon', () => ({
  ForkIcon: () => null,
}))

vi.mock('@renderer/features/files/open-in-editor-menu', () => ({
  OpenInEditorMenu: () => null,
}))

vi.mock('@renderer/features/files/operations', () => ({
  isLocalProject: () => true,
}))

vi.mock('@renderer/features/git/pr-icon', () => ({
  PrIcon: () => null,
}))

vi.mock('@renderer/features/session/conversation-markdown', () => ({
  modelName: () => null,
}))

vi.mock('@renderer/features/session/export-conversation', () => ({
  exportConversation: vi.fn(),
}))

vi.mock('@renderer/features/session/open-link', () => ({
  sessionLinkProps: () => ({}),
}))

vi.mock('@renderer/features/session/turn-dots', () => ({
  TurnDots: ({ phase }: { phase: string }) =>
    createElement('span', { 'data-turn-dots': '', 'data-phase': phase }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
  MenuGlyph: ({ icon }: { icon: string }) => createElement('span', { 'data-menu-glyph': icon }),
}))

vi.mock('@renderer/features/split/layout', () => ({
  allPanes: () => [],
  canSplit: () => ({ ok: true }),
  focusedPane: () => ({ id: 'pane-1' }),
  paneWithSession: () => null,
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => null,
}))

vi.mock('@renderer/features/split/session-drag-model', () => ({
  splitSize: () => null,
}))

vi.mock('@renderer/features/terminal/close-all-terminals-model', () => ({
  refreshSessionTerminals: vi.fn(),
  requestCloseAllTerminals: vi.fn(),
}))

vi.mock('@renderer/features/worktrees/remove-worktree-model', () => ({
  askRemoveWorktree: vi.fn(),
  canRemoveWorktree: () => false,
  hasLiveWorktree: () => false,
  offerWorktreeRemoval: vi.fn(),
}))

vi.mock('@renderer/app/actions', () => ({
  archiveSession: vi.fn(),
  deleteSession: (...args: unknown[]) => deleteSessionMock(...args),
  descendantCount: () => 0,
  forkSession: vi.fn(),
  leaveSession: vi.fn(),
  markSessionUnread: vi.fn(),
  pinSession: vi.fn(),
  regenerateSessionTitle: (...args: unknown[]) => regenerateSessionTitleMock(...args),
  renameSession: vi.fn(),
  treeIds: (sessionId: string) => {
    const out = [sessionId]
    const walk = (parentId: string) => {
      for (const s of Object.values(sessionsById)) {
        if (s.parentId === parentId) {
          out.push(s.id)
          walk(s.id)
        }
      }
    }
    walk(sessionId)
    return out
  },
  unarchiveSession: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  host: (...args: unknown[]) => hostMock(...args),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: { t: (key: string) => key },
}))

vi.mock('@renderer/lib/platform', () => ({
  fileManagerName: () => 'Finder',
  formatShortcut: (shortcut: string) => shortcut,
  isMac: true,
  isWeb: false,
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({ order: [], byId: {} }),
  isInstalled: () => false,
  usableAgents: () => [],
  useAgentsStore: <T>(selector: (state: Record<string, never>) => T) => selector({}),
}))

vi.mock('@renderer/stores/git', () => ({
  pullRequestOf: () => null,
  useGitStore: <T>(selector: (state: { status: Record<string, never> }) => T) =>
    selector({ status: {} }),
}))

vi.mock('@renderer/stores/hosts', () => ({
  useTerminalAllowed: () => true,
}))

vi.mock('@renderer/stores/session-selection', () => ({
  clearSelection: vi.fn(),
}))

vi.mock('@renderer/stores/sessions', () => ({
  hostOfSession: () => null,
  listedSubSessions: () => [],
  sessionTitle: (summary: SessionSummary) => summary.title ?? summary.id,
  useSessionsStore: Object.assign(
    <T>(
      selector: (state: {
        byId: Record<string, SessionSummary>
        regeneratingTitles: Record<string, true>
      }) => T,
    ) => selector({ byId: sessionsById, regeneratingTitles }),
    { getState: () => ({ byId: sessionsById, regeneratingTitles }) },
  ),
}))

vi.mock('@renderer/stores/terminals', () => ({
  terminalsOf: () => [],
  useTerminalsStore: <T>(selector: (state: { byId: Record<string, never> }) => T) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/view', () => ({
  openInSplit: vi.fn(),
  openNewSubSession: vi.fn(),
  openSession: vi.fn(),
  toggleTerminal: vi.fn(),
  useViewStore: <T>(
    selector: (state: {
      layout: {
        kind: 'pane'
        id: string
        view: { kind: 'new'; agentId: null; projectPath: null; noProject: false }
      }
      settings: { open: boolean }
      showFinishedSubagents: boolean
      visiblePanes: string[]
    }) => T,
  ) =>
    selector({
      layout: {
        kind: 'pane',
        id: 'pane-1',
        view: { kind: 'new', agentId: null, projectPath: null, noProject: false },
      },
      settings: { open: false },
      showFinishedSubagents: false,
      visiblePanes: ['pane-1'],
    }),
}))

vi.mock('./archive-confirm-model', () => ({
  confirmArchive: vi.fn(),
}))

vi.mock('./running-work', () => ({
  workAtStake: vi.fn(),
}))

vi.mock('./running-work-list', () => ({
  RunningWorkList: () => null,
}))

vi.mock('./row-dust', () => ({
  dissolveRows: (...args: unknown[]) => dissolveRowsMock(...args),
}))

vi.mock('./row-exit', () => ({
  markReturning: (...args: unknown[]) => markReturningMock(...args),
}))

vi.mock('./subagents-menu', () => ({
  SubagentsMenu: () => null,
}))

function fakeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-local-1',
    acpSessionId: 'acp-session-1',
    agentId: 'claude-code',
    projectPath: '/tmp/project',
    title: 'History session',
    status: 'ready',
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinnedAt: null,
    attention: null,
    pr: null,
    ...overrides,
  } as unknown as SessionSummary
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  recordedItems.length = 0
  recordedDialogActions.length = 0
  sessionsById = {}
  hostMock.mockReset().mockResolvedValue(undefined)
  toastMock.mockReset()
  writeTextMock.mockReset().mockResolvedValue(undefined)
  deleteSessionMock.mockReset().mockResolvedValue(undefined)
  dissolveRowsMock.mockReset().mockResolvedValue({ restore: vi.fn() })
  markReturningMock.mockReset()
  vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SessionMenuItems copySessionId action', () => {
  it.each(['row', 'more'] as const)(
    'renders Copy session ID and copies acpSessionId with toast in %s menu',
    async (place) => {
      const { SessionMenuItems } = await import('./session-menu')
      const summary = fakeSession({ id: 'kettu-id-1', acpSessionId: 'harness-id-1' })

      renderToStaticMarkup(
        createElement(SessionMenuItems, {
          summary,
          place,
          onRename: () => undefined,
          onNewSubSession: () => undefined,
          onDelete: () => undefined,
        }),
      )

      const copyItem = recordedItems.find((item) => item.text === 'row.copySessionId')
      expect(copyItem).toBeDefined()

      copyItem!.onClick?.()
      await flushPromises()

      expect(writeTextMock).toHaveBeenCalledTimes(1)
      expect(writeTextMock).toHaveBeenCalledWith('harness-id-1')
      expect(toastMock).toHaveBeenCalledWith('row.copiedSessionId')
    },
  )

  it('falls back to summary.id when acpSessionId is null in the sidebar row menu', async () => {
    const { SessionMenuItems } = await import('./session-menu')
    const summary = fakeSession({ id: 'kettu-id-fallback', acpSessionId: null })

    renderToStaticMarkup(
      createElement(SessionMenuItems, {
        summary,
        place: 'row',
        onRename: () => undefined,
        onNewSubSession: () => undefined,
        onDelete: () => undefined,
      }),
    )

    const copyItem = recordedItems.find((item) => item.text === 'row.copySessionId')
    expect(copyItem).toBeDefined()

    copyItem!.onClick?.()
    await flushPromises()

    expect(writeTextMock).toHaveBeenCalledWith('kettu-id-fallback')
    expect(toastMock).toHaveBeenCalledWith('row.copiedSessionId')
  })

  it('shows an error toast if clipboard write fails', async () => {
    const { SessionMenuItems } = await import('./session-menu')
    writeTextMock.mockRejectedValueOnce(new Error('Clipboard blocked'))

    renderToStaticMarkup(
      createElement(SessionMenuItems, {
        summary: fakeSession({ id: 'kettu-id-err', acpSessionId: null }),
        place: 'row',
        onRename: () => undefined,
        onNewSubSession: () => undefined,
        onDelete: () => undefined,
      }),
    )

    const copyItem = recordedItems.find((item) => item.text === 'row.copySessionId')
    copyItem!.onClick?.()
    await flushPromises()

    expect(toastMock).toHaveBeenCalledWith('Clipboard blocked')
  })
})

describe('DeleteSessionDialog delete flow', () => {
  it('starts deletes for all picked root sessions at once without waiting serially and skips nested descendants', async () => {
    const parent = fakeSession({ id: 'parent-1', title: 'Parent' })
    const child = fakeSession({ id: 'child-1', parentId: 'parent-1', title: 'Child' })
    const sibling = fakeSession({ id: 'sibling-1', title: 'Sibling' })
    sessionsById = {
      [parent.id]: parent,
      [child.id]: child,
      [sibling.id]: sibling,
    }

    const restoreMock = vi.fn()
    dissolveRowsMock.mockResolvedValueOnce({ restore: restoreMock })

    const resolvers = new Map<string, { resolve: () => void; reject: (err: Error) => void }>()
    const startedIds: string[] = []
    deleteSessionMock.mockImplementation(
      (id: string, options?: { onRestore?: () => void }) =>
        new Promise<void>((resolve, reject) => {
          startedIds.push(id)
          resolvers.set(id, {
            resolve,
            reject: (err) => {
              options?.onRestore?.()
              reject(err)
            },
          })
        }),
    )

    const { DeleteSessionDialog } = await import('./session-menu')
    const onOpenChange = vi.fn()
    renderToStaticMarkup(
      createElement(DeleteSessionDialog, {
        sessionId: parent.id,
        title: 'Parent',
        ids: [parent.id, child.id, sibling.id],
        open: true,
        onOpenChange,
      }),
    )

    const deleteButton = recordedDialogActions.find((item) => item.text === 'row.delete')
    expect(deleteButton).toBeDefined()

    deleteButton!.onClick?.()
    await flushPromises()
    await flushPromises()

    // Both independent root sessions must kick off immediately (so both leave the sidebar together),
    // while child-1 is omitted because deleting parent-1 already deletes it.
    expect(startedIds).toEqual(['parent-1', 'sibling-1'])

    // Failing parent-1 restores dust and marks both parent-1 and child-1 returning, while sibling-1 succeeds.
    resolvers.get('parent-1')!.reject(new Error('Delete failed'))
    resolvers.get('sibling-1')!.resolve()
    await flushPromises()
    await flushPromises()

    expect(markReturningMock).toHaveBeenCalledWith(['parent-1', 'child-1'])
    expect(restoreMock).toHaveBeenCalledWith(['parent-1', 'child-1'])
    expect(toastMock).toHaveBeenCalledWith('Delete failed')
  })
})

describe('SessionMenuItems destructive stop activation guard (#3398)', () => {
  it('ignores rapid pointer activation immediately after opening while allowing keyboard accelerators', async () => {
    const { SessionMenuItems } = await import('./session-menu')
    const summary = fakeSession({ id: 'running-1', status: 'running' })

    renderToStaticMarkup(
      createElement(SessionMenuItems, {
        summary,
        place: 'row',
        onRename: () => undefined,
        onNewSubSession: () => undefined,
        onDelete: () => undefined,
      }),
    )

    const stopItem = recordedItems.find((item) => item.text.startsWith('row.stop'))
    expect(stopItem).toBeDefined()

    const preventBaseUIHandler = vi.fn()
    stopItem!.onClick?.({ detail: 1, preventBaseUIHandler })
    expect(hostMock).not.toHaveBeenCalled()
    expect(preventBaseUIHandler).toHaveBeenCalledTimes(1)

    stopItem!.onClick?.({ detail: 0 })
    expect(hostMock).toHaveBeenCalledWith('sessions.cancel', { sessionId: 'running-1' })
  })
})

describe('SessionMenuItems regenerateTitle action (#3827)', () => {
  beforeEach(() => {
    recordedItems.length = 0
    regeneratingTitles = {}
    regenerateSessionTitleMock.mockReset()
    toastMock.mockReset()
  })

  it('renders SparklesIcon right below Rename, triggers regenerateSessionTitle, and toasts on error', async () => {
    const { SessionMenuItems } = await import('./session-menu')
    const summary = fakeSession({ id: 'sess-regen', title: 'Old title' })
    regenerateSessionTitleMock.mockRejectedValueOnce(new Error('No light model configured'))

    const html = renderToStaticMarkup(
      createElement(SessionMenuItems, {
        summary,
        place: 'more',
        onRename: () => undefined,
        onNewSubSession: () => undefined,
        onDelete: () => undefined,
      }),
    )

    expect(html).toContain('data-menu-glyph="SparklesIcon"')
    const renameIdx = recordedItems.findIndex((item) => item.text.startsWith('row.rename'))
    const regenIdx = recordedItems.findIndex((item) => item.text === 'row.regenerateTitle')
    expect(renameIdx).toBeGreaterThanOrEqual(0)
    expect(regenIdx).toBe(renameIdx + 1)
    expect(recordedItems[regenIdx]?.disabled).toBe(false)

    recordedItems[regenIdx]!.onClick?.()
    await flushPromises()
    expect(regenerateSessionTitleMock).toHaveBeenCalledWith('sess-regen')
    expect(toastMock).toHaveBeenCalledWith('No light model configured')
  })

  it('disables the item and renders 3x3 TurnDots while title regeneration is in flight', async () => {
    const { SessionMenuItems } = await import('./session-menu')
    const summary = fakeSession({ id: 'sess-regen-busy', title: 'Old title' })
    regeneratingTitles = { 'sess-regen-busy': true }

    const html = renderToStaticMarkup(
      createElement(SessionMenuItems, {
        summary,
        place: 'row',
        onRename: () => undefined,
        onNewSubSession: () => undefined,
        onDelete: () => undefined,
      }),
    )

    expect(html).toContain('data-turn-dots=""')
    expect(html).not.toContain('animate-spin')
    const regenItem = recordedItems.find((item) => item.text === 'row.regeneratingTitle')
    expect(regenItem?.disabled).toBe(true)
  })
})
