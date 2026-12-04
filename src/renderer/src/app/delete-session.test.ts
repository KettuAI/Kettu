import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { useSessionsStore } from '@renderer/stores/sessions'

const hostMock = vi.fn()
const forgetSessionMock = vi.fn()
const clearDraftMock = vi.fn()
const setDraftArtifactAttachmentsMock = vi.fn()
const setDraftBrowserAnnotationsMock = vi.fn()
const setDraftQuotesMock = vi.fn()
const dropAttachmentsMock = vi.fn()
const closeLayoutSessionMock = vi.fn()

vi.mock('@renderer/lib/platform', () => ({
  fileManagerName: () => 'Finder',
  formatShortcut: (shortcut: string) => shortcut,
  isMac: true,
  isWeb: false,
  isWindows: false,
  platform: 'darwin',
}))

vi.mock('@renderer/features/session/markdown/preload', () => ({
  loadMarkdown: vi.fn(async () => {}),
  preloadRenderers: vi.fn(),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  forgetSessionHost: vi.fn(),
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: vi.fn(),
}))

vi.mock('@renderer/stores/threads', () => ({
  focusSession: vi.fn(),
  forgetSession: (...args: unknown[]) => forgetSessionMock(...args),
}))

vi.mock('@renderer/features/session/composer/drafts', () => ({
  NEW_SESSION_DRAFT: '__new__',
  clearDraft: (...args: unknown[]) => clearDraftMock(...args),
  draftedSessions: () => [],
  flushDraft: vi.fn(),
  newSessionDraftId: (target?: { projectPath?: string | null }) =>
    target?.projectPath ? `new:project:${target.projectPath}` : '__new__',
  readDraft: () => '',
  readDraftDelegateTarget: () => null,
  readDraftMentions: () => [],
  writeDraft: vi.fn(),
  writeDraftDelegateTarget: vi.fn(),
  writeDraftMentions: vi.fn(),
}))

vi.mock('@renderer/features/session/composer/artifact-attachments', () => ({
  draftArtifactAttachments: () => [],
  formatAttachedArtifactsPrompt: (text: string) => text,
  restoreDraftArtifactAttachments: vi.fn(),
  setDraftArtifactAttachments: (...args: unknown[]) => setDraftArtifactAttachmentsMock(...args),
  splitAttachedArtifactsPrompt: () => null,
}))

vi.mock('@renderer/features/session/composer/browser-annotations', () => ({
  draftBrowserAnnotations: () => [],
  formatBrowserAnnotationsPrompt: (text: string) => text,
  restoreDraftBrowserAnnotations: vi.fn(),
  setDraftBrowserAnnotations: (...args: unknown[]) => setDraftBrowserAnnotationsMock(...args),
  splitBrowserAnnotationsPrompt: () => null,
}))

vi.mock('@renderer/features/session/composer/draft-quotes', () => ({
  draftQuotes: () => [],
  restoreDraftQuotes: vi.fn(),
  serializeComposerQuotes: (text: string) => text,
  setDraftQuotes: (...args: unknown[]) => setDraftQuotesMock(...args),
}))

vi.mock('@renderer/features/session/composer/attachments', () => ({
  attachmentContent: () => [],
  contentAttachments: () => [],
  dropAttachments: (...args: unknown[]) => dropAttachmentsMock(...args),
  releaseResent: vi.fn(),
  resetAttachments: vi.fn(),
  restoreAttachments: vi.fn(),
}))

vi.mock('@renderer/stores/view', () => ({
  chooseNewSessionHost: vi.fn(),
  closeLayoutSession: (...args: unknown[]) => closeLayoutSessionMock(...args),
  closeSplitPane: vi.fn(),
  newSessionAt: () => null,
  openNewSession: vi.fn(),
  openSession: vi.fn(),
  placeNewSession: vi.fn(),
  showCreatedSession: () => false,
  useViewStore: {
    getState: () => ({
      layout: {
        root: {
          kind: 'pane',
          id: 'p1',
          view: { kind: 'new', agentId: null, projectPath: null, noProject: false },
        },
        focused: 'p1',
      },
      main: { kind: 'new', agentId: null, projectPath: null, noProject: false },
      projectPath: null,
      newSessionDraft: null,
    }),
    setState: vi.fn(),
  },
}))

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/tmp/scratch',
    acpSessionId: `acp-${id}`,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: true,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    ...overrides,
  }
}

describe('deleteSession optimistic removal', () => {
  beforeEach(() => {
    useSessionsStore.setState({ byId: {}, loaded: true, error: null })
    hostMock.mockReset()
    forgetSessionMock.mockReset()
    clearDraftMock.mockReset()
    setDraftArtifactAttachmentsMock.mockReset()
    setDraftBrowserAnnotationsMock.mockReset()
    setDraftQuotesMock.mockReset()
    dropAttachmentsMock.mockReset()
    closeLayoutSessionMock.mockReset()
  })

  it('removes the session and its descendants before the host delete RPC resolves', async () => {
    let resolveDelete!: () => void
    hostMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDelete = resolve
      }),
    )

    const above = makeSummary('s-above')
    const target = makeSummary('s-target')
    const child = makeSummary('s-child', { parentId: 's-target' })
    const below = makeSummary('s-below')
    useSessionsStore.getState().setAll([above, target, child, below])

    const { deleteSession } = await import('./actions')
    const pending = deleteSession('s-target')

    // Removed immediately while host('sessions.delete') is still pending (e.g. cold-starting Codex / syncing usage).
    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual(['s-above', 's-below'])
    expect(hostMock).toHaveBeenCalledWith('sessions.delete', { sessionId: 's-target' })

    // In-flight summary pushes must not re-insert the session into the sidebar before RPC completes.
    useSessionsStore.getState().upsert({ ...target, status: 'closed' })
    expect(useSessionsStore.getState().byId['s-target']).toBeUndefined()

    // Local drafts and thread caches stay untouched until the host confirms deletion.
    expect(forgetSessionMock).not.toHaveBeenCalled()
    expect(clearDraftMock).not.toHaveBeenCalled()

    resolveDelete()
    await pending

    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual(['s-above', 's-below'])
    expect(forgetSessionMock).toHaveBeenCalledWith('s-target')
    expect(forgetSessionMock).toHaveBeenCalledWith('s-child')
    expect(clearDraftMock).toHaveBeenCalledWith('s-target')
    expect(clearDraftMock).toHaveBeenCalledWith('s-child')
    expect(setDraftQuotesMock).toHaveBeenCalledWith('s-target', [])
    expect(setDraftQuotesMock).toHaveBeenCalledWith('s-child', [])
  })

  it('runs onRestore before restoring the session tree when the host delete RPC fails', async () => {
    let rejectDelete!: (error: Error) => void
    hostMock.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectDelete = reject
      }),
    )

    const target = makeSummary('s-fail')
    const child = makeSummary('s-fail-child', { parentId: 's-fail' })
    useSessionsStore.getState().setAll([target, child])

    const events: string[] = []
    const unsubscribe = useSessionsStore.subscribe((state) => {
      if (state.byId['s-fail']) events.push('store-restored')
    })

    const { deleteSession } = await import('./actions')
    const pending = deleteSession('s-fail', {
      onRestore: () => {
        events.push('onRestore')
      },
    })

    expect(useSessionsStore.getState().byId).toEqual({})

    rejectDelete(new Error('Host offline'))
    await expect(pending).rejects.toThrow('Host offline')
    unsubscribe()

    expect(events).toEqual(['onRestore', 'store-restored'])
    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual(['s-fail', 's-fail-child'])
    expect(forgetSessionMock).not.toHaveBeenCalled()
    expect(clearDraftMock).not.toHaveBeenCalled()
  })
})
