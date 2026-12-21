import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from './agent-host'
import {
  collectVisibleSidebarOrder,
  type CollapsedSessionNode,
  type CollapsedSidebarRow,
} from './sidebar-collapsed'
import {
  BOT_DRAFT_PREFIX,
  countDraftedRows,
  createDebouncedDraftStore,
  createDraftedSessionTracker,
  draftedIdsKeyForRows,
  hasDraftContent,
  isNewSessionDraft,
  isTrackableDraftId,
  isTrackableNewSessionDraftId,
  isTrackableSessionDraftId,
  keepInSight,
  limitSidebarRows,
  NEW_SESSION_DRAFT,
  NEW_SESSION_DRAFT_PREFIX,
  nodeHasDraft,
  parseBotDraftBotId,
  prioritizeDraftRows,
  resolveBotEmptyComposerTarget,
  resolvePromptBoxBotId,
  resolveSidebarGroupRows,
  rowHasDraft,
  rowInSight,
  type DraftContentSummary,
  type DraftKeyValueStorage,
  type SightSessionNode,
  type SightSidebarRow,
} from './sidebar-drafts'
import { SIDEBAR_ROWS_SHOWN } from './sidebar-reveal'
import type { TaskStepSummary, TaskSummary } from './workflow'

interface TestDraft extends DraftContentSummary {
  delegateTarget: string | null
  quotes: string[]
}

const EMPTY_DRAFT: TestDraft = {
  text: '',
  attachments: [],
  comments: [],
  artifacts: [],
  browserAnnotations: [],
  delegateTarget: null,
  quotes: [],
}

function createMemoryStorage(initial: Record<string, string> = {}): DraftKeyValueStorage & {
  data: Map<string, string>
  setCalls: Array<{ key: string; value: string }>
  removeCalls: string[]
  failSet: boolean
} {
  const data = new Map<string, string>(Object.entries(initial))
  const setCalls: Array<{ key: string; value: string }> = []
  const removeCalls: string[] = []
  const storage = {
    data,
    setCalls,
    removeCalls,
    failSet: false,
    get length() {
      return data.size
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
    getItem(k: string) {
      return data.get(k) ?? null
    },
    setItem(k: string, value: string) {
      if (storage.failSet) throw new Error('QuotaExceededError')
      setCalls.push({ key: k, value })
      data.set(k, value)
    },
    removeItem(k: string) {
      removeCalls.push(k)
      data.delete(k)
    },
  }
  return storage
}

function parseTestDraft(raw: string): TestDraft {
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Partial<TestDraft>
      if (typeof parsed.text === 'string' && Array.isArray(parsed.attachments)) {
        return {
          text: parsed.text,
          attachments: parsed.attachments,
          comments: Array.isArray(parsed.comments) ? parsed.comments : [],
          artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
          browserAnnotations: Array.isArray(parsed.browserAnnotations)
            ? parsed.browserAnnotations
            : [],
          delegateTarget: typeof parsed.delegateTarget === 'string' ? parsed.delegateTarget : null,
          quotes: Array.isArray(parsed.quotes) ? parsed.quotes : [],
        }
      }
    } catch {
      // Plain text starting with '{'.
    }
  }
  return { ...EMPTY_DRAFT, text: raw }
}

function createTestStore(
  storage: DraftKeyValueStorage | null,
  options?: { maxDraftBytes?: number; onWarn?: (message: string, error?: unknown) => void },
) {
  return createDebouncedDraftStore<TestDraft>({
    empty: EMPTY_DRAFT,
    parse: parseTestDraft,
    isEmptyForPersistence: (draft) =>
      !draft.text &&
      draft.attachments.length === 0 &&
      draft.comments.length === 0 &&
      draft.artifacts.length === 0 &&
      draft.browserAnnotations.length === 0 &&
      draft.delegateTarget === null,
    prepareForPersistence: (draft) => ({
      ...draft,
      quotes: draft.quotes.filter((quote) => draft.text.includes(`[[quote:${quote}]]`)),
    }),
    getStorage: () => storage,
    maxDraftBytes: options?.maxDraftBytes,
    onWarn: options?.onWarn,
  })
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    path: '/workspace/alpha',
    name: 'Alpha',
    missing: false,
    lastOpenedAt: 1000,
    pinnedAt: null,
    archivedAt: null,
    sessionSort: 'activity',
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    agentId: 'claude-code',
    projectPath: '/workspace/alpha',
    scratch: false,
    title: 'Session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

type FullNode = SightSessionNode<SessionSummary> & CollapsedSessionNode<SessionSummary>
type FullRow = SightSidebarRow<FullNode> & CollapsedSidebarRow<FullNode>

function makeNode(
  summaryOverrides: Partial<SessionSummary> = {},
  nodeOverrides: Partial<Omit<FullNode, 'summary'>> = {},
): FullNode {
  const summary = makeSession(summaryOverrides)
  const children = (nodeOverrides.children ?? []) as FullNode[]
  const subagents = nodeOverrides.subagents ?? []
  return {
    summary,
    children,
    subagents,
    permissionCount:
      nodeOverrides.permissionCount ??
      summary.permissionCount + children.reduce((sum, child) => sum + child.permissionCount, 0),
    running:
      nodeOverrides.running ??
      (summary.status === 'running' ||
        summary.status === 'awaiting_permission' ||
        children.some((child) => child.running)),
  }
}

function makeStep(overrides: Partial<TaskStepSummary> = {}): TaskStepSummary {
  return {
    id: 'step-1',
    name: 'Implement',
    agentId: 'claude-code',
    state: 'done',
    rounds: 1,
    sessionId: 'step-s1',
    startedAt: 1000,
    endedAt: 2000,
    ...overrides,
  }
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/workspace/alpha',
    title: 'Ship feature',
    workflowId: 'wf-1',
    workflowName: 'Ship',
    status: 'done',
    end: 'done',
    steps: [],
    at: 1,
    needsYou: false,
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function sessionRow(node: FullNode): FullRow {
  return { kind: 'session', id: node.summary.id, node }
}

function taskRow(task: TaskSummary, origin?: FullNode): FullRow {
  return origin ? { kind: 'task', id: task.id, task, origin } : { kind: 'task', id: task.id, task }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('draft ID classification and content checks', () => {
  it('classifies real session drafts, scoped New session drafts, and excluded keys accurately', () => {
    expect(isNewSessionDraft(NEW_SESSION_DRAFT)).toBe(true)
    expect(isNewSessionDraft(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)).toBe(true)
    expect(isNewSessionDraft(`${NEW_SESSION_DRAFT_PREFIX}scratch:local`)).toBe(true)
    expect(isNewSessionDraft(`${NEW_SESSION_DRAFT_PREFIX}sub:parent-1`)).toBe(true)
    expect(isNewSessionDraft('session-1')).toBe(false)

    // Real session draft keys exclude new/new:* and bot:*.
    expect(isTrackableSessionDraftId('')).toBe(false)
    expect(isTrackableSessionDraftId(NEW_SESSION_DRAFT)).toBe(false)
    expect(isTrackableSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)).toBe(false)
    expect(isTrackableSessionDraftId(`${BOT_DRAFT_PREFIX}bot-1`)).toBe(false)
    expect(isTrackableSessionDraftId('session-1')).toBe(true)
    expect(isTrackableSessionDraftId('newbie-session')).toBe(true)
    expect(isTrackableSessionDraftId('bot_work_1')).toBe(true)

    // Valid new-session draft keys: new, new:project:<path>, new:scratch:<host|local>, new:sub:<parentId>.
    expect(isTrackableNewSessionDraftId(NEW_SESSION_DRAFT)).toBe(true)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)).toBe(true)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}scratch:local`)).toBe(true)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}scratch:host-1`)).toBe(true)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}sub:parent-1`)).toBe(true)
    expect(isTrackableNewSessionDraftId(NEW_SESSION_DRAFT_PREFIX)).toBe(false)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}project:`)).toBe(false)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}scratch:`)).toBe(false)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}sub:`)).toBe(false)
    expect(isTrackableNewSessionDraftId(`${NEW_SESSION_DRAFT_PREFIX}other:foo`)).toBe(false)
    expect(isTrackableNewSessionDraftId('session-1')).toBe(false)

    // Reactive sidebar draft set tracks both real sessions and valid new-session draft keys.
    expect(isTrackableDraftId('session-1')).toBe(true)
    expect(isTrackableDraftId(NEW_SESSION_DRAFT)).toBe(true)
    expect(isTrackableDraftId(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)).toBe(true)
    expect(isTrackableDraftId(`${NEW_SESSION_DRAFT_PREFIX}scratch:local`)).toBe(true)
    expect(isTrackableDraftId(`${NEW_SESSION_DRAFT_PREFIX}sub:parent-1`)).toBe(true)
    expect(isTrackableDraftId('')).toBe(false)
    expect(isTrackableDraftId(`${BOT_DRAFT_PREFIX}bot-1`)).toBe(false)
    expect(isTrackableDraftId(`${NEW_SESSION_DRAFT_PREFIX}project:`)).toBe(false)
  })

  it('detects non-whitespace text, attachments, comments, artifacts, and browser annotations', () => {
    expect(hasDraftContent(EMPTY_DRAFT)).toBe(false)
    expect(hasDraftContent({ ...EMPTY_DRAFT, text: '   \n\t  ' })).toBe(false)
    const delegateOnly: TestDraft = { ...EMPTY_DRAFT, delegateTarget: 'claude-code' }
    expect(hasDraftContent(delegateOnly)).toBe(false)
    expect(hasDraftContent({ ...EMPTY_DRAFT, text: 'hello' })).toBe(true)
    expect(hasDraftContent({ ...EMPTY_DRAFT, attachments: [{ id: 'a1' }] })).toBe(true)
    expect(hasDraftContent({ ...EMPTY_DRAFT, comments: [{ id: 'c1' }] })).toBe(true)
    expect(hasDraftContent({ ...EMPTY_DRAFT, artifacts: [{ id: 'art1' }] })).toBe(true)
    expect(hasDraftContent({ ...EMPTY_DRAFT, browserAnnotations: [{ id: 'b1' }] })).toBe(true)
  })
})

describe('createDraftedSessionTracker', () => {
  it('hydrates lazily, preserves snapshot references on no-op writes, and notifies only on transitions', () => {
    let hydratedWith = [
      's-initial',
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/a`,
      `${BOT_DRAFT_PREFIX}b1`,
      `${NEW_SESSION_DRAFT_PREFIX}project:`,
      '',
    ]
    const hydrate = vi.fn(() => hydratedWith)
    const tracker = createDraftedSessionTracker({ hydrate })
    const listener = vi.fn()
    const unsubscribe = tracker.subscribe(listener)

    expect(hydrate).not.toHaveBeenCalled()
    expect(tracker.listenerCount()).toBe(1)

    const snap1 = tracker.getSnapshot()
    expect(hydrate).toHaveBeenCalledTimes(1)
    expect([...snap1].sort()).toEqual([
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/a`,
      's-initial',
    ])

    // No-op writes keep the exact same Set reference and skip listener notifications.
    expect(tracker.setDrafted('s-initial', true)).toBe(false)
    expect(tracker.setDrafted('s-missing', false)).toBe(false)
    expect(tracker.setDrafted(NEW_SESSION_DRAFT, true)).toBe(false)
    expect(tracker.setDrafted(`${NEW_SESSION_DRAFT_PREFIX}project:/a`, true)).toBe(false)
    expect(tracker.setDrafted(`${BOT_DRAFT_PREFIX}b1`, true)).toBe(false)
    expect(tracker.setDrafted(`${NEW_SESSION_DRAFT_PREFIX}scratch:`, true)).toBe(false)
    expect(tracker.getSnapshot()).toBe(snap1)
    expect(listener).not.toHaveBeenCalled()

    // Adding a drafted session notifies synchronously with a new immutable Set reference.
    expect(tracker.setDrafted('s-2', true)).toBe(true)
    const snap2 = tracker.getSnapshot()
    expect(snap2).not.toBe(snap1)
    expect([...snap2].sort()).toEqual([
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/a`,
      's-2',
      's-initial',
    ])
    expect(listener).toHaveBeenCalledTimes(1)

    // Removing notifies synchronously.
    expect(tracker.setDrafted('s-2', false)).toBe(true)
    expect([...tracker.getSnapshot()].sort()).toEqual([
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/a`,
      's-initial',
    ])
    expect(listener).toHaveBeenCalledTimes(2)

    // Rehydrating with identical membership is a no-op.
    const snap3 = tracker.getSnapshot()
    expect(tracker.rehydrate()).toBe(false)
    expect(tracker.getSnapshot()).toBe(snap3)
    expect(listener).toHaveBeenCalledTimes(2)

    // Rehydrating with changed membership updates and notifies.
    hydratedWith = ['s-rehydrated', `${NEW_SESSION_DRAFT_PREFIX}sub:p1`]
    expect(tracker.rehydrate()).toBe(true)
    expect([...tracker.getSnapshot()].sort()).toEqual([
      `${NEW_SESSION_DRAFT_PREFIX}sub:p1`,
      's-rehydrated',
    ])
    expect(listener).toHaveBeenCalledTimes(3)

    unsubscribe()
    expect(tracker.listenerCount()).toBe(0)
    tracker.setDrafted('s-3', true)
    expect(listener).toHaveBeenCalledTimes(3)
  })
})

describe('createDebouncedDraftStore (reactive drafts.ts tracking)', () => {
  it('updates draftedIds synchronously on write/clear/flush while keeping the 300ms localStorage debounce', () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage()
    const store = createTestStore(storage)
    const listener = vi.fn()
    store.subscribeDraftedIds(listener)

    expect([...store.draftedIds()]).toEqual([])

    // Keystroke 1: draftedIds updates synchronously, storage stays untouched until 300ms.
    store.write('s1', { ...EMPTY_DRAFT, text: 'h' })
    expect(store.draftedIds().has('s1')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(storage.setCalls).toHaveLength(0)

    // Keystrokes 2 & 3 before 300ms: no extra notifications, reference stays stable, timer resets.
    const snapWhileTyping = store.draftedIds()
    vi.advanceTimersByTime(200)
    store.write('s1', { ...EMPTY_DRAFT, text: 'he' })
    store.write('s1', { ...EMPTY_DRAFT, text: 'hello' })
    expect(store.draftedIds()).toBe(snapWhileTyping)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(storage.setCalls).toHaveLength(0)

    vi.advanceTimersByTime(250)
    expect(storage.setCalls).toHaveLength(0)

    // At 300ms after the last write, localStorage persists once without spurious notification.
    vi.advanceTimersByTime(50)
    expect(storage.setCalls).toHaveLength(1)
    expect(storage.data.has('draft:s1')).toBe(true)
    expect(store.draftedIds().has('s1')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Emptying to whitespace immediately clears draftedIds synchronously before 300ms.
    store.write('s1', { ...EMPTY_DRAFT, text: '   ' })
    expect(store.draftedIds().has('s1')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)

    // Restoring text then calling clear() cancels the pending debounce and clears immediately.
    store.write('s1', { ...EMPTY_DRAFT, text: 'again' })
    expect(store.draftedIds().has('s1')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(3)

    store.clear('s1')
    expect(store.draftedIds().has('s1')).toBe(false)
    expect(storage.data.has('draft:s1')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(4)

    vi.advanceTimersByTime(500)
    expect(storage.data.has('draft:s1')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('tracks non-text and scoped new-session draft payloads, excludes bot drafts, and keeps draftedSessions real-only', () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage()
    const store = createTestStore(storage)
    const listener = vi.fn()
    store.subscribeDraftedIds(listener)

    // Bot drafts never enter draftedIds or fire notifications.
    store.write(`${BOT_DRAFT_PREFIX}bot-1`, { ...EMPTY_DRAFT, text: 'bot prompt' })
    expect(store.draftedIds().size).toBe(0)
    expect(listener).not.toHaveBeenCalled()

    // New-session drafts enter draftedIds synchronously (text and attachment-only),
    // while draftedSessions() remains restricted to real sessions.
    store.write(NEW_SESSION_DRAFT, { ...EMPTY_DRAFT, text: 'new prompt' })
    store.write(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`, {
      ...EMPTY_DRAFT,
      attachments: [{ id: 'a-proj' }],
    })
    store.write(`${NEW_SESSION_DRAFT_PREFIX}scratch:local`, {
      ...EMPTY_DRAFT,
      comments: [{ id: 'c-scratch' }],
    })
    store.write(`${NEW_SESSION_DRAFT_PREFIX}sub:parent-1`, {
      ...EMPTY_DRAFT,
      artifacts: [{ id: 'art-sub' }],
    })
    expect([...store.draftedIds()].sort()).toEqual([
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/work/a`,
      `${NEW_SESSION_DRAFT_PREFIX}scratch:local`,
      `${NEW_SESSION_DRAFT_PREFIX}sub:parent-1`,
    ])
    expect(listener).toHaveBeenCalledTimes(4)
    expect(store.draftedSessions()).toEqual([])

    // Clearing a new-session draft removes it immediately from draftedIds.
    store.clear(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)
    expect(store.draftedIds().has(`${NEW_SESSION_DRAFT_PREFIX}project:/work/a`)).toBe(false)
    expect(listener).toHaveBeenCalledTimes(5)

    // Delegate target alone does not count as a drafted session.
    store.write('s-delegate', { ...EMPTY_DRAFT, delegateTarget: 'codex' })
    expect(store.draftedIds().has('s-delegate')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(5)

    // Attachment, comment, artifact, and browser annotation each mark the session drafted.
    store.write('s-att', { ...EMPTY_DRAFT, attachments: [{ id: 'a1' }] })
    store.write('s-com', { ...EMPTY_DRAFT, comments: [{ id: 'c1' }] })
    store.write('s-art', { ...EMPTY_DRAFT, artifacts: [{ id: 'art1' }] })
    store.write('s-ann', { ...EMPTY_DRAFT, browserAnnotations: [{ id: 'b1' }] })
    expect(store.draftedSessions()).toEqual(['s-ann', 's-art', 's-att', 's-com'])
    expect(listener).toHaveBeenCalledTimes(9)

    // Flushing an emptied draft removes its storage key and keeps draftedIds false.
    store.flush('s-att')
    expect(storage.data.has('draft:s-att')).toBe(true)
    store.write('s-att', { ...EMPTY_DRAFT })
    expect(store.draftedIds().has('s-att')).toBe(false)
    store.flush('s-att')
    expect(storage.data.has('draft:s-att')).toBe(false)
    expect(store.draftedIds().has('s-att')).toBe(false)
  })

  it('hydrates pre-existing storage drafts and syncs cross-window storage changes without clobbering memory', () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage({
      'draft:s-json': JSON.stringify({ ...EMPTY_DRAFT, text: 'persisted json' }),
      'draft:s-plain': 'legacy plain text draft',
      'draft:s-blank': '   ',
      'draft:new': 'fallback new draft',
      'draft:new:project:/a': JSON.stringify({ ...EMPTY_DRAFT, attachments: [{ id: 'att-1' }] }),
      'draft:new:scratch:local': 'scratch draft',
      'draft:new:sub:p-1': 'sub draft',
      'draft:bot:b1': 'ignored bot draft',
      'unrelated:key': 'ignored',
    })
    const store = createTestStore(storage)
    expect([...store.draftedIds()].sort()).toEqual([
      NEW_SESSION_DRAFT,
      `${NEW_SESSION_DRAFT_PREFIX}project:/a`,
      `${NEW_SESSION_DRAFT_PREFIX}scratch:local`,
      `${NEW_SESSION_DRAFT_PREFIX}sub:p-1`,
      's-json',
      's-plain',
    ])
    expect(store.draftedSessions()).toEqual(['s-json', 's-plain'])

    const listener = vi.fn()
    store.subscribeDraftedIds(listener)

    // Cross-window storage write for another session updates draftedIds.
    storage.setItem('draft:s-other', JSON.stringify({ ...EMPTY_DRAFT, text: 'remote' }))
    store.handleStorageChange('draft:s-other')
    expect(store.read('s-other').text).toBe('remote')
    expect(store.draftedIds().has('s-other')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // Cross-window storage write & removal for a scoped new-session draft updates draftedIds.
    storage.setItem(
      'draft:new:project:/remote',
      JSON.stringify({ ...EMPTY_DRAFT, text: 'from second window' }),
    )
    store.handleStorageChange('draft:new:project:/remote')
    expect(store.read('new:project:/remote').text).toBe('from second window')
    expect(store.draftedIds().has('new:project:/remote')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(2)
    storage.removeItem('draft:new:project:/remote')
    store.handleStorageChange('draft:new:project:/remote')
    expect(store.read('new:project:/remote').text).toBe('')
    expect(store.draftedIds().has('new:project:/remote')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(3)

    // Cross-window removal clears it.
    storage.removeItem('draft:s-other')
    store.handleStorageChange('draft:s-other')
    expect(store.read('s-other').text).toBe('')
    expect(store.draftedIds().has('s-other')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(4)

    // Pending in-memory edit is not clobbered by a stale storage event.
    store.write('s-live', { ...EMPTY_DRAFT, text: 'typing now' })
    expect(store.draftedIds().has('s-live')).toBe(true)
    store.handleStorageChange('draft:s-live')
    expect(store.read('s-live').text).toBe('typing now')
    expect(store.draftedIds().has('s-live')).toBe(true)

    // Full storage clear event (`key === null`) rehydrates while preserving in-memory draft.
    storage.data.clear()
    store.handleStorageChange(null)
    expect([...store.draftedIds()]).toEqual(['s-live'])
  })

  it('ignores stale delayed set and removal storage events across two windows while syncing valid updates', () => {
    const storage = createMemoryStorage()
    const storeA = createTestStore(storage)
    const storeB = createTestStore(storage)
    const listenerB = vi.fn()
    storeB.subscribeDraftedIds(listenerB)
    expect([...storeB.draftedIds()]).toEqual([])

    // 1. Delayed SET after a newer local flush must keep the newer flushed draft.
    storeA.write('s', { ...EMPTY_DRAFT, text: 'old' })
    storeA.flush('s')
    const delayedSetKey = storage.setCalls.at(-1)!.key
    expect(delayedSetKey).toBe('draft:s')

    storeB.write('s', { ...EMPTY_DRAFT, text: 'new' })
    storeB.flush('s')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(1)

    storeB.handleStorageChange(delayedSetKey)
    expect(storeB.read('s').text).toBe('new')
    expect(createTestStore(storage).read('s').text).toBe('new')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(1)

    // 2. Delayed SET after a local clear must not resurrect the cleared draft.
    storeA.write('s', { ...EMPTY_DRAFT, text: 'old-again' })
    storeA.flush('s')
    const delayedResurrectKey = storage.setCalls.at(-1)!.key

    storeB.clear('s')
    expect(storage.length).toBe(0)
    expect(storeB.draftedIds().has('s')).toBe(false)
    expect(listenerB).toHaveBeenCalledTimes(2)

    storeB.handleStorageChange(delayedResurrectKey)
    expect(storeB.read('s').text).toBe('')
    expect(storeB.draftIds()).toEqual([])
    expect(storeB.draftedIds().has('s')).toBe(false)
    expect(storage.length).toBe(0)
    expect(listenerB).toHaveBeenCalledTimes(2)

    // Delayed SET after flushing an emptied draft also does not resurrect it.
    storeA.write('s-emptied', { ...EMPTY_DRAFT, text: 'stale-empty' })
    storeA.flush('s-emptied')
    const delayedEmptiedKey = storage.setCalls.at(-1)!.key
    storeB.write('s-emptied', { ...EMPTY_DRAFT })
    storeB.flush('s-emptied')
    storeB.handleStorageChange(delayedEmptiedKey)
    expect(storeB.read('s-emptied').text).toBe('')
    expect(storeB.draftIds()).toEqual([])
    expect(storeB.draftedIds().has('s-emptied')).toBe(false)
    expect(listenerB).toHaveBeenCalledTimes(2)

    // Delayed SET also does not resurrect a bot draft cleared locally.
    storeA.write(`${BOT_DRAFT_PREFIX}b1`, { ...EMPTY_DRAFT, text: 'old bot' })
    storeA.flush(`${BOT_DRAFT_PREFIX}b1`)
    const delayedBotKey = storage.setCalls.at(-1)!.key
    storeB.clear(`${BOT_DRAFT_PREFIX}b1`)
    storeB.handleStorageChange(delayedBotKey)
    expect(storeB.read(`${BOT_DRAFT_PREFIX}b1`).text).toBe('')
    expect(storeB.draftIds()).toEqual([])
    expect(listenerB).toHaveBeenCalledTimes(2)

    // 3. Delayed REMOVAL after a newer local flush must preserve both content and sidebar membership.
    storeA.write('s', { ...EMPTY_DRAFT, text: 'initial' })
    storeA.flush('s')
    storeB.handleStorageChange('draft:s')
    expect(storeB.read('s').text).toBe('initial')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(3)

    storeA.clear('s')
    const delayedRemoveKey = storage.removeCalls.at(-1)!
    expect(delayedRemoveKey).toBe('draft:s')

    // Before the removal event arrives, B writes and flushes a newer draft (resetting dirty).
    storeB.write('s', { ...EMPTY_DRAFT, text: 'fresh-local' })
    storeB.flush('s')
    expect(listenerB).toHaveBeenCalledTimes(3)

    storeB.handleStorageChange(delayedRemoveKey)
    expect(storeB.read('s').text).toBe('fresh-local')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(storeB.draftedSessions()).toEqual(['s'])
    expect(listenerB).toHaveBeenCalledTimes(3)

    // Same delayed removal protection applies to scoped new-session drafts.
    const scopedId = `${NEW_SESSION_DRAFT_PREFIX}project:/work/a`
    storeA.write(scopedId, { ...EMPTY_DRAFT, text: 'old scoped' })
    storeA.flush(scopedId)
    storeB.handleStorageChange(`draft:${scopedId}`)
    expect(storeB.draftedIds().has(scopedId)).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(4)

    storeA.clear(scopedId)
    const delayedScopedRemoveKey = storage.removeCalls.at(-1)!
    storeB.write(scopedId, { ...EMPTY_DRAFT, text: 'new scoped' })
    storeB.flush(scopedId)
    storeB.handleStorageChange(delayedScopedRemoveKey)
    expect(storeB.read(scopedId).text).toBe('new scoped')
    expect(storeB.draftedIds().has(scopedId)).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(4)

    // 4. Delayed full clear (`key === null`) after a newer local flush keeps the flushed draft.
    storage.data.clear()
    storeB.write('s', { ...EMPTY_DRAFT, text: 'survived-clear' })
    storeB.flush('s')
    storeB.handleStorageChange(null)
    expect(storeB.read('s').text).toBe('survived-clear')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(storeB.draftedIds().has(scopedId)).toBe(false)
    expect(listenerB).toHaveBeenCalledTimes(5)

    // 5. Valid newer cross-window updates replace B's clean cached draft and update sidebar state.
    storeB.write('s', { ...EMPTY_DRAFT, text: 'cached-in-b' })
    storeB.flush('s')
    expect(storeB.read('s').text).toBe('cached-in-b')
    storeA.write('s', { ...EMPTY_DRAFT, text: 'from-window-a' })
    storeA.flush('s')
    storeB.handleStorageChange('draft:s')
    expect(storeB.read('s').text).toBe('from-window-a')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(5)

    // Cross-window overwrite with whitespace-only text keeps stored text but clears sidebar status.
    storeA.write('s', { ...EMPTY_DRAFT, text: '   ' })
    storeA.flush('s')
    storeB.handleStorageChange('draft:s')
    expect(storeB.read('s').text).toBe('   ')
    expect(storeB.draftedIds().has('s')).toBe(false)
    expect(listenerB).toHaveBeenCalledTimes(6)

    // Cross-window restoration and subsequent removal sync cleanly.
    storeA.write('s', { ...EMPTY_DRAFT, text: 'restored-from-a' })
    storeA.flush('s')
    storeB.handleStorageChange('draft:s')
    expect(storeB.read('s').text).toBe('restored-from-a')
    expect(storeB.draftedIds().has('s')).toBe(true)
    expect(listenerB).toHaveBeenCalledTimes(7)

    storeA.clear('s')
    storeB.handleStorageChange('draft:s')
    expect(storeB.read('s').text).toBe('')
    expect(storeB.draftedIds().has('s')).toBe(false)
    expect(listenerB).toHaveBeenCalledTimes(8)
  })

  it('keeps oversized or failed-write drafts in memory and preserves drafted status', () => {
    const warnings: string[] = []
    const storage = createMemoryStorage()
    const store = createTestStore(storage, {
      maxDraftBytes: 64,
      onWarn: (msg) => warnings.push(msg),
    })

    store.write('s-big', { ...EMPTY_DRAFT, text: 'x'.repeat(100) })
    store.flush('s-big')
    expect(warnings).toHaveLength(1)
    expect(storage.data.has('draft:s-big')).toBe(false)
    expect(store.draftedIds().has('s-big')).toBe(true)
    expect(store.read('s-big').text).toBe('x'.repeat(100))

    storage.failSet = true
    store.write('s-err', { ...EMPTY_DRAFT, text: 'hi' })
    store.flush('s-err')
    expect(warnings).toHaveLength(2)
    expect(store.draftedIds().has('s-err')).toBe(true)
    expect(store.read('s-err').text).toBe('hi')
  })
})

describe('prioritizeDraftRows', () => {
  it('places drafted sessions cleanly below project-pinned rows while preserving relative order', () => {
    const rows: FullRow[] = [
      sessionRow(makeNode({ id: 'p1', pinnedAt: 10, pinScope: 'project' })),
      sessionRow(makeNode({ id: 'p2', pinnedAt: 20, pinScope: 'project' })),
      sessionRow(makeNode({ id: 'u1', updatedAt: 500 })),
      sessionRow(makeNode({ id: 'd1', updatedAt: 400 })),
      sessionRow(makeNode({ id: 'u2', updatedAt: 300 })),
      sessionRow(makeNode({ id: 'd2', updatedAt: 200 })),
    ]
    const drafted = new Set(['d1', 'd2', 'p2'])

    for (const sortMode of ['activity', 'created', 'name'] as const) {
      expect(prioritizeDraftRows(rows, drafted, { sortMode }).map((row) => row.id)).toEqual([
        'p1',
        'p2',
        'd1',
        'd2',
        'u1',
        'u2',
      ])
    }
  })

  it('preserves explicit custom drag-sort order without reshuffling drafted rows', () => {
    const rows: FullRow[] = [
      sessionRow(makeNode({ id: 'p1', pinnedAt: 10, pinScope: 'project' })),
      sessionRow(makeNode({ id: 'u1' })),
      sessionRow(makeNode({ id: 'u2' })),
      sessionRow(makeNode({ id: 'd1' })),
    ]

    expect(
      prioritizeDraftRows(rows, new Set(['d1']), { sortMode: 'custom' }).map((row) => row.id),
    ).toEqual(['p1', 'u1', 'u2', 'd1'])
  })

  it('prioritizes parent rows for drafted sub-sessions and task rows for drafted origins or steps', () => {
    const parentWithDraftChild = makeNode(
      { id: 'parent' },
      { children: [makeNode({ id: 'child-draft', parentId: 'parent' })] },
    )
    const originNode = makeNode({ id: 'origin-s' })
    const taskWithOriginDraft = makeTask({ id: 'task-origin' })
    const taskWithStepDraft = makeTask({
      id: 'task-step',
      steps: [
        makeStep({
          id: 'review',
          sessionId: 'step-latest',
          roundSessions: [
            { roundId: 'r1', n: 1, sessionId: 'step-round-1', agentId: 'claude-code' },
            { roundId: 'r2', n: 2, sessionId: 'step-latest', agentId: 'claude-code' },
          ],
        }),
      ],
    })
    const archivedSession = makeNode({ id: 'archived-draft', archivedAt: 999 })

    const rows: FullRow[] = [
      sessionRow(makeNode({ id: 'u1' })),
      sessionRow(archivedSession),
      sessionRow(parentWithDraftChild),
      taskRow(taskWithOriginDraft, originNode),
      taskRow(taskWithStepDraft),
    ]

    const drafted = new Set(['child-draft', 'origin-s', 'step-round-1', 'archived-draft'])
    expect(prioritizeDraftRows(rows, drafted, { sortMode: 'activity' }).map((r) => r.id)).toEqual([
      'parent',
      'task-origin',
      'task-step',
      'u1',
      'archived-draft',
    ])
  })
})

describe('keepInSight, rowInSight, and limitSidebarRows', () => {
  it('keeps drafted sessions, sub-sessions, and tasks visible past ROWS_SHOWN', () => {
    const nodes: FullNode[] = []
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 4; i++) {
      nodes.push(makeNode({ id: `s${i}` }))
    }
    const parentWithChild = makeNode(
      { id: 's-parent' },
      { children: [makeNode({ id: 's-child', parentId: 's-parent' })] },
    )
    const taskWithStep = makeTask({
      id: 't-step',
      steps: [makeStep({ id: 'build', sessionId: 'step-draft' })],
    })
    const taskWithOrigin = makeTask({ id: 't-origin' })
    const originNode = makeNode({ id: 'origin-draft' })

    const rows: FullRow[] = [
      ...nodes.map(sessionRow),
      sessionRow(parentWithChild),
      taskRow(taskWithStep),
      taskRow(taskWithOrigin, originNode),
    ]

    // Without drafts, rows past SIDEBAR_ROWS_SHOWN are hidden.
    const withoutDrafts = limitSidebarRows(rows, false, (row) => rowInSight(row, null))
    expect(withoutDrafts.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4'])
    expect(withoutDrafts.hidden).toBe(rows.length - SIDEBAR_ROWS_SHOWN)

    // With drafts on row #7, a sub-session, a task step, and a task origin, all stay visible.
    const drafted = new Set(['s7', 's-child', 'step-draft', 'origin-draft'])
    const withDrafts = limitSidebarRows(rows, false, (row) => rowInSight(row, null, drafted))
    expect(withDrafts.rows.map((r) => r.id)).toEqual([
      's0',
      's1',
      's2',
      's3',
      's4',
      's7',
      's-parent',
      't-step',
      't-origin',
    ])
    expect(withDrafts.hidden).toBe(rows.length - 9)

    // Clearing drafts immediately folds them back behind "Show more".
    const cleared = limitSidebarRows(rows, false, (row) => rowInSight(row, null, new Set()))
    expect(cleared.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4'])
  })

  it('does not collapse when only one row would be hidden', () => {
    const sixRows: FullRow[] = Array.from({ length: SIDEBAR_ROWS_SHOWN + 1 }, (_, i) =>
      sessionRow(makeNode({ id: `s${i}` })),
    )
    const sixLimited = limitSidebarRows(sixRows, false, (row) => rowInSight(row, null))
    expect(sixLimited.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5'])
    expect(sixLimited.hidden).toBe(0)

    // Seven rows where one tail row is running leaves only one collapsible row, so show all.
    const sevenWithRunning: FullRow[] = [
      ...Array.from({ length: SIDEBAR_ROWS_SHOWN }, (_, i) =>
        sessionRow(makeNode({ id: `s${i}` })),
      ),
      sessionRow(makeNode({ id: 's5' }, { running: true })),
      sessionRow(makeNode({ id: 's6' })),
    ]
    const sevenLimited = limitSidebarRows(sevenWithRunning, false, (row) => rowInSight(row, null))
    expect(sevenLimited.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6'])
    expect(sevenLimited.hidden).toBe(0)
  })

  it('keeps Show less available when selecting a tail row and collapses cleanly on explicit Show less', () => {
    const sevenIdle: FullRow[] = Array.from({ length: SIDEBAR_ROWS_SHOWN + 2 }, (_, i) =>
      sessionRow(makeNode({ id: `s${i}` })),
    )

    // Collapsed initially: hides the two tail rows.
    const collapsed = resolveSidebarGroupRows(sevenIdle, { allShown: false, shownId: null })
    expect(collapsed.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4'])
    expect(collapsed.hidden).toBe(2)
    expect(collapsed.collapsible).toBe(true)

    // Expanded and selecting the last row must keep collapsible=true so "Show less" never vanishes.
    const expandedSelectingLast = resolveSidebarGroupRows(sevenIdle, {
      allShown: true,
      shownId: 's6',
    })
    expect(expandedSelectingLast.rows.map((r) => r.id)).toEqual([
      's0',
      's1',
      's2',
      's3',
      's4',
      's5',
      's6',
    ])
    expect(expandedSelectingLast.hidden).toBe(0)
    expect(expandedSelectingLast.collapsible).toBe(true)

    // Explicit collapse while viewing s6 passes shownId: null and collapses back to the first 5 rows.
    const collapsedOverActive = resolveSidebarGroupRows(sevenIdle, {
      allShown: false,
      shownId: null,
    })
    expect(collapsedOverActive.rows.map((r) => r.id)).toEqual(['s0', 's1', 's2', 's3', 's4'])
    expect(collapsedOverActive.hidden).toBe(2)
    expect(collapsedOverActive.collapsible).toBe(true)

    // Six idle rows never offer a toggle, even if allShown was set or the 6th row is selected.
    const sixIdle = sevenIdle.slice(0, SIDEBAR_ROWS_SHOWN + 1)
    expect(resolveSidebarGroupRows(sixIdle, { allShown: true, shownId: 's5' }).collapsible).toBe(
      false,
    )
    expect(resolveSidebarGroupRows(sixIdle, { allShown: false, shownId: null }).collapsible).toBe(
      false,
    )

    // Seven rows with one running tail row cannot hide >= 2 rows even without shownId.
    const sevenOneRunning: FullRow[] = [
      ...sevenIdle.slice(0, SIDEBAR_ROWS_SHOWN),
      sessionRow(makeNode({ id: 's5' }, { running: true })),
      sessionRow(makeNode({ id: 's6' })),
    ]
    expect(
      resolveSidebarGroupRows(sevenOneRunning, { allShown: true, shownId: 's6' }).collapsible,
    ).toBe(false)
  })

  it('ignores archived drafted sessions and tasks in keepInSight and rowInSight', () => {
    const archived = makeNode({ id: 's-arch', archivedAt: 123 })
    const archivedChildParent = makeNode(
      { id: 'p' },
      { children: [makeNode({ id: 'c-arch', parentId: 'p', archivedAt: 123 })] },
    )
    const archivedTask = makeTask({
      id: 't-arch',
      archivedAt: 123,
      steps: [makeStep({ sessionId: 'step-s' })],
    })
    const drafted = new Set(['s-arch', 'c-arch', 'step-s'])

    expect(nodeHasDraft(archived, drafted)).toBe(false)
    expect(nodeHasDraft(archivedChildParent, drafted)).toBe(false)
    expect(keepInSight(archived, null, drafted)).toBe(false)
    expect(keepInSight(archivedChildParent, null, drafted)).toBe(false)
    expect(rowHasDraft(taskRow(archivedTask), drafted)).toBe(false)
    expect(rowInSight(taskRow(archivedTask), null, drafted)).toBe(false)
  })
})

describe('composition with collapsed project headers and visibleOrder (#4018)', () => {
  it('counts all non-archived drafted rows hidden inside a collapsed folder', () => {
    const rows: FullRow[] = [
      sessionRow(makeNode({ id: 'active-draft', status: 'running' })),
      sessionRow(makeNode({ id: 'idle-plain', status: 'ready' })),
      sessionRow(makeNode({ id: 'idle-draft', status: 'ready' })),
    ]
    expect(countDraftedRows(rows, new Set(['active-draft']))).toBe(1)
    expect(countDraftedRows(rows, new Set(['active-draft', 'idle-draft']))).toBe(2)
  })

  it('keeps collectVisibleSidebarOrder aligned with prioritized draft order in open folders and empty when collapsed', () => {
    const project = makeProject({ path: '/work/a', sessionSort: 'activity' })
    const rawRows: FullRow[] = [
      sessionRow(makeNode({ id: 'p1', pinnedAt: 10, pinScope: 'project', status: 'running' })),
      sessionRow(makeNode({ id: 'u-run', status: 'running' })),
      sessionRow(makeNode({ id: 'u-idle', status: 'ready' })),
      sessionRow(makeNode({ id: 'd-run', status: 'running' })),
      sessionRow(makeNode({ id: 'd-idle', status: 'ready' })),
    ]
    const drafted = new Set(['d-run', 'd-idle'])
    const prioritized = prioritizeDraftRows(rawRows, drafted, { sortMode: 'activity' })

    // Open project: pinned -> drafted -> non-drafted.
    expect(
      collectVisibleSidebarOrder<Project, FullNode, FullRow>(
        { main: { kind: 'launch' }, collapsedProjects: {}, expandedParents: {} },
        {
          needsYouRows: () => [],
          pinnedFolders: () => [],
          pinnedRows: () => [],
          hostEntries: () => [{ kind: 'project', key: project.path, project }],
          projectRows: () => prioritized,
          noProjectRows: () => [],
          isTaskExpanded: () => false,
        },
      ),
    ).toEqual(['p1', 'd-run', 'd-idle', 'u-run', 'u-idle'])

    // Collapsed project: all rows fold away completely.
    expect(
      collectVisibleSidebarOrder<Project, FullNode, FullRow>(
        {
          main: { kind: 'launch' },
          collapsedProjects: { [project.path]: true },
          expandedParents: {},
        },
        {
          needsYouRows: () => [],
          pinnedFolders: () => [],
          pinnedRows: () => [],
          hostEntries: () => [{ kind: 'project', key: project.path, project }],
          projectRows: () => prioritized,
          noProjectRows: () => [],
          isTaskExpanded: () => false,
        },
      ),
    ).toEqual([])
  })

  it('computes a narrow project-scoped draft key unaffected by drafts in other projects', () => {
    const projectARows: FullRow[] = [
      sessionRow(
        makeNode({ id: 'a1' }, { children: [makeNode({ id: 'a1-child', parentId: 'a1' })] }),
      ),
      sessionRow(makeNode({ id: 'a2' })),
    ]

    expect(draftedIdsKeyForRows(projectARows, new Set())).toBe('')
    expect(draftedIdsKeyForRows(projectARows, new Set(['b1', 'b2']))).toBe('')
    expect(draftedIdsKeyForRows(projectARows, new Set(['a1-child', 'b1']))).toBe('a1-child')
    expect(draftedIdsKeyForRows(projectARows, new Set(['a2', 'a1-child', 'b1']))).toBe(
      'a1-child\0a2',
    )
  })
})

describe('parseBotDraftBotId, resolvePromptBoxBotId, and resolveBotEmptyComposerTarget', () => {
  const REMOTE_HOST = 'a'.repeat(32)
  const REMOTE_BOT_KEY = `kettu-host:${REMOTE_HOST}:bot-remote1`

  it('extracts local and remote scoped Bot IDs from draft keys without truncating kettu-host prefixes', () => {
    expect(parseBotDraftBotId('bot:bot-local1')).toBe('bot-local1')
    expect(parseBotDraftBotId('bot:bot-local1:chat-2')).toBe('bot-local1')
    expect(parseBotDraftBotId('bot:bot-local1:chat:extra:part')).toBe('bot-local1')

    expect(parseBotDraftBotId(`bot:${REMOTE_BOT_KEY}`)).toBe(REMOTE_BOT_KEY)
    expect(parseBotDraftBotId(`bot:${REMOTE_BOT_KEY}:chat-sub1`)).toBe(REMOTE_BOT_KEY)
    expect(parseBotDraftBotId(`bot:${REMOTE_BOT_KEY}:chat:extra:part`)).toBe(REMOTE_BOT_KEY)
    expect(parseBotDraftBotId(`bot:${REMOTE_BOT_KEY}:`)).toBe(REMOTE_BOT_KEY)
  })

  it('returns null for non-Bot draft keys and malformed bot:/kettu-host: keys', () => {
    expect(parseBotDraftBotId('')).toBeNull()
    expect(parseBotDraftBotId('new')).toBeNull()
    expect(parseBotDraftBotId('new:project:/repo')).toBeNull()
    expect(parseBotDraftBotId('sess-123')).toBeNull()
    expect(parseBotDraftBotId('bot:')).toBeNull()
    expect(parseBotDraftBotId('bot::chat-1')).toBeNull()
    expect(parseBotDraftBotId('bot:kettu-host:')).toBeNull()
    expect(parseBotDraftBotId(`bot:kettu-host:${REMOTE_HOST}`)).toBeNull()
    expect(parseBotDraftBotId('bot:kettu-host::bot-remote1')).toBeNull()
    expect(parseBotDraftBotId(`bot:kettu-host:${REMOTE_HOST}:`)).toBeNull()
    expect(parseBotDraftBotId(`bot:kettu-host:${REMOTE_HOST}::chat-sub1`)).toBeNull()
  })

  it('resolves PromptBox activeBotId from explicit botId, sessionBotId, or untruncated draft key fallback', () => {
    expect(
      resolvePromptBoxBotId({
        botId: REMOTE_BOT_KEY,
        sessionBotId: 'bot-other',
        draft: 'bot:bot-fallback',
      }),
    ).toBe(REMOTE_BOT_KEY)

    expect(
      resolvePromptBoxBotId({
        botId: null,
        sessionBotId: REMOTE_BOT_KEY,
        draft: 'sess-main-1',
      }),
    ).toBe(REMOTE_BOT_KEY)

    expect(
      resolvePromptBoxBotId({
        botId: null,
        sessionBotId: null,
        draft: `bot:${REMOTE_BOT_KEY}`,
      }),
    ).toBe(REMOTE_BOT_KEY)

    expect(
      resolvePromptBoxBotId({
        botId: undefined,
        sessionBotId: null,
        draft: `bot:${REMOTE_BOT_KEY}:chat-sub1`,
      }),
    ).toBe(REMOTE_BOT_KEY)

    expect(
      resolvePromptBoxBotId({
        botId: '   ',
        sessionBotId: null,
        draft: `bot:${REMOTE_BOT_KEY}:chat-sub1`,
      }),
    ).toBe(REMOTE_BOT_KEY)

    expect(
      resolvePromptBoxBotId({
        botId: null,
        sessionBotId: null,
        draft: 'new:project:/repo',
      }),
    ).toBeNull()
  })

  it('preserves full botId, draft key, chatKey, and remote hostId for BotEmptyComposer main and sub-chats', () => {
    const localMain = resolveBotEmptyComposerTarget({
      botId: 'bot-local1',
      chatId: 'chat-main',
      isMain: true,
      hostId: null,
    })
    expect(localMain).toEqual({
      botId: 'bot-local1',
      hostId: null,
      chatKey: 'bot-local1:chat-main',
      draft: 'bot:bot-local1',
    })
    expect(parseBotDraftBotId(localMain.draft)).toBe('bot-local1')

    const localSub = resolveBotEmptyComposerTarget({
      botId: 'bot-local1',
      chatId: 'chat-sub2',
      isMain: false,
      hostId: null,
    })
    expect(localSub).toEqual({
      botId: 'bot-local1',
      hostId: null,
      chatKey: 'bot-local1:chat-sub2',
      draft: 'bot:bot-local1:chat-sub2',
    })
    expect(parseBotDraftBotId(localSub.draft)).toBe('bot-local1')

    const remoteMain = resolveBotEmptyComposerTarget({
      botId: REMOTE_BOT_KEY,
      chatId: 'chat-main',
      isMain: true,
      hostId: REMOTE_HOST,
    })
    expect(remoteMain).toEqual({
      botId: REMOTE_BOT_KEY,
      hostId: REMOTE_HOST,
      chatKey: `${REMOTE_BOT_KEY}:chat-main`,
      draft: `bot:${REMOTE_BOT_KEY}`,
    })
    expect(resolvePromptBoxBotId({ botId: remoteMain.botId, draft: remoteMain.draft })).toBe(
      REMOTE_BOT_KEY,
    )
    expect(resolvePromptBoxBotId({ draft: remoteMain.draft })).toBe(REMOTE_BOT_KEY)

    const remoteSub = resolveBotEmptyComposerTarget({
      botId: REMOTE_BOT_KEY,
      chatId: 'chat-sub1',
      isMain: false,
      hostId: REMOTE_HOST,
    })
    expect(remoteSub).toEqual({
      botId: REMOTE_BOT_KEY,
      hostId: REMOTE_HOST,
      chatKey: `${REMOTE_BOT_KEY}:chat-sub1`,
      draft: `bot:${REMOTE_BOT_KEY}:chat-sub1`,
    })
    expect(resolvePromptBoxBotId({ botId: remoteSub.botId, draft: remoteSub.draft })).toBe(
      REMOTE_BOT_KEY,
    )
    expect(resolvePromptBoxBotId({ draft: remoteSub.draft })).toBe(REMOTE_BOT_KEY)

    // Even when hostId is omitted/null, recover the remote host from kettu-host:<hostId>:<rawBotId>.
    const remoteRecoveredHost = resolveBotEmptyComposerTarget({
      botId: REMOTE_BOT_KEY,
      chatId: 'chat-sub1',
      isMain: false,
      hostId: null,
    })
    expect(remoteRecoveredHost.hostId).toBe(REMOTE_HOST)
  })

  it('tracks new:bot:<botId> New session Bot drafts without conflating bot:* workbench drafts', () => {
    expect(isTrackableNewSessionDraftId('new:bot:bot-1')).toBe(true)
    expect(
      isTrackableNewSessionDraftId('new:bot:kettu-host:0123456789abcdef0123456789abcdef:bot-r'),
    ).toBe(true)
    expect(isTrackableNewSessionDraftId('new:bot:')).toBe(false)
    expect(isTrackableDraftId('new:bot:bot-1')).toBe(true)
    expect(isTrackableSessionDraftId('new:bot:bot-1')).toBe(false)
    expect(isTrackableDraftId('bot:bot-1')).toBe(false)
  })
})

describe('project routine rows above sessions and exempt from 5-row limit (#6326)', () => {
  function routineRow(id: string): SightSidebarRow<FullNode> {
    return { kind: 'routine', id }
  }

  it('keeps routine rows first ahead of project-pinned and drafted sessions', () => {
    const rows: SightSidebarRow<FullNode>[] = [
      routineRow('r-alpha'),
      routineRow('r-beta'),
      sessionRow(makeNode({ id: 'p1', pinnedAt: 10, pinScope: 'project' })),
      sessionRow(makeNode({ id: 's1' })),
      sessionRow(makeNode({ id: 's2-draft' })),
    ]
    const drafted = new Set(['s2-draft'])

    expect(rowHasDraft(routineRow('r-alpha'), drafted)).toBe(false)
    expect(rowInSight(routineRow('r-alpha'), null, drafted)).toBe(true)
    expect(draftedIdsKeyForRows(rows, drafted)).toBe('s2-draft')

    const ordered = prioritizeDraftRows(rows, drafted, { sortMode: 'activity' })
    expect(ordered.map((r) => r.id)).toEqual(['r-alpha', 'r-beta', 'p1', 's2-draft', 's1'])
  })

  it('excludes routine rows from the 5-row limit and supports routine-only projects', () => {
    const threeRoutines = [routineRow('r1'), routineRow('r2'), routineRow('r3')]
    const fiveSessions = Array.from({ length: 5 }, (_, i) =>
      sessionRow(makeNode({ id: `s${i + 1}` })),
    )
    const sixSessions = [...fiveSessions, sessionRow(makeNode({ id: 's6' }))]
    const sevenSessions = [...sixSessions, sessionRow(makeNode({ id: 's7' }))]

    // 3 routines + 5 sessions: routines do not consume any of the 5 session slots.
    const r3s5 = resolveSidebarGroupRows([...threeRoutines, ...fiveSessions], {
      allShown: false,
      shownId: null,
    })
    expect(r3s5.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 's1', 's2', 's3', 's4', 's5'])
    expect(r3s5.hidden).toBe(0)
    expect(r3s5.collapsible).toBe(false)

    // 3 routines + 6 sessions: only 1 session past 5 (< MIN_HIDDEN_ROWS = 2), so all show.
    const r3s6 = resolveSidebarGroupRows([...threeRoutines, ...sixSessions], {
      allShown: false,
      shownId: null,
    })
    expect(r3s6.hidden).toBe(0)
    expect(r3s6.collapsible).toBe(false)
    expect(r3s6.rows).toHaveLength(9)

    // 3 routines + 7 sessions: all 3 routines + 5 sessions shown, 2 sessions hidden.
    const r3s7 = resolveSidebarGroupRows([...threeRoutines, ...sevenSessions], {
      allShown: false,
      shownId: null,
    })
    expect(r3s7.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 's1', 's2', 's3', 's4', 's5'])
    expect(r3s7.hidden).toBe(2)
    expect(r3s7.collapsible).toBe(true)

    // Project with only routines (7 routines, 0 sessions): every routine stays visible, never folded.
    const onlyRoutines = Array.from({ length: 7 }, (_, i) => routineRow(`r${i + 1}`))
    const r7s0 = resolveSidebarGroupRows(onlyRoutines, { allShown: false, shownId: null })
    expect(r7s0.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'])
    expect(r7s0.hidden).toBe(0)
    expect(r7s0.collapsible).toBe(false)
  })
})
