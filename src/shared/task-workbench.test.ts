import { describe, expect, it } from 'vitest'
import {
  appendTaskNeedDraftAttachments,
  appendTaskStepDraftAttachments,
  canSubmitTaskStepDraft,
  clearTaskDrafts,
  clearTaskDraftVersions,
  clearTaskNeedDraft,
  clearTaskNeedDrafts,
  clearTaskStepDraft,
  EMPTY_TASK_NEED_DRAFT,
  EMPTY_TASK_STEP_DRAFT,
  getTaskNeedDraft,
  getTaskStepDraft,
  getTaskStepDraftVersion,
  isTaskStepDraftEmpty,
  mergeTaskNeedDraftAttachments,
  mergeTaskStepDraftAttachments,
  pruneTaskNeedDrafts,
  removeTaskNeedDraftAttachment,
  removeTaskStepDraftAttachment,
  resolveDefaultTaskStepId,
  resolveFocusNeedDocumentId,
  resolveTaskComposerStepId,
  resolveTaskStepSendMode,
  resolveTaskWorkbenchLayout,
  setTaskNeedDraftChoice,
  setTaskNeedDraftError,
  setTaskNeedDraftText,
  setTaskStepDraftAttachments,
  setTaskStepDraftError,
  setTaskStepDraftText,
  setTaskStepDraftVersion,
  TASK_INSPECTOR_PANEL_ID,
  TASK_MAIN_MIN_WIDTH,
  TASK_MAIN_PANEL_ID,
  taskNeedDraftKey,
  taskNeedKey,
  taskStepDraftKey,
  type TaskNeedDraftMap,
  type TaskStepDraftAttachmentLike,
  type TaskStepDraftMap,
  type TaskStepDraftVersionMap,
} from './task-workbench'

interface TestAttachment extends TaskStepDraftAttachmentLike {
  readonly id: string
  readonly name: string
  readonly error?: string
}

function makeAttachment(id: string, error?: string): TestAttachment {
  return error ? { id, name: `${id}.txt`, error } : { id, name: `${id}.txt` }
}

describe('resolveTaskWorkbenchLayout', () => {
  it('keeps the main panel in one stable slot across wide details open -> closed -> open toggles', () => {
    const open1 = resolveTaskWorkbenchLayout({ hasView: true, inspectorOpen: true, narrow: false })
    const closed = resolveTaskWorkbenchLayout({
      hasView: true,
      inspectorOpen: false,
      narrow: false,
    })
    const open2 = resolveTaskWorkbenchLayout({ hasView: true, inspectorOpen: true, narrow: false })

    expect(open1).toEqual({
      showInspector: true,
      showWideInspector: true,
      showNarrowInspector: false,
      panelIds: [TASK_MAIN_PANEL_ID, TASK_INSPECTOR_PANEL_ID],
      mainMinSize: TASK_MAIN_MIN_WIDTH,
    })
    expect(closed).toEqual({
      showInspector: false,
      showWideInspector: false,
      showNarrowInspector: false,
      panelIds: [TASK_MAIN_PANEL_ID],
      mainMinSize: undefined,
    })
    expect(open2).toEqual(open1)
    // Referentially stable panelIds avoid unnecessary useDefaultLayout recalculations.
    expect(open2.panelIds).toBe(open1.panelIds)
  })

  it('keeps single-panel sizing and mutual exclusion across narrow overlay open -> closed -> open toggles', () => {
    const open1 = resolveTaskWorkbenchLayout({ hasView: true, inspectorOpen: true, narrow: true })
    const closed = resolveTaskWorkbenchLayout({ hasView: true, inspectorOpen: false, narrow: true })
    const open2 = resolveTaskWorkbenchLayout({ hasView: true, inspectorOpen: true, narrow: true })

    expect(open1).toEqual({
      showInspector: true,
      showWideInspector: false,
      showNarrowInspector: true,
      panelIds: [TASK_MAIN_PANEL_ID],
      mainMinSize: undefined,
    })
    expect(closed).toEqual({
      showInspector: false,
      showWideInspector: false,
      showNarrowInspector: false,
      panelIds: [TASK_MAIN_PANEL_ID],
      mainMinSize: undefined,
    })
    expect(open2).toEqual(open1)
    expect(open1.panelIds).toBe(closed.panelIds)
  })

  it('handles wide <-> narrow breakpoint transitions and unloaded views cleanly', () => {
    const loadingWide = resolveTaskWorkbenchLayout({
      hasView: false,
      inspectorOpen: true,
      narrow: false,
    })
    const loadingNarrow = resolveTaskWorkbenchLayout({
      hasView: false,
      inspectorOpen: true,
      narrow: true,
    })
    expect(loadingWide.showInspector).toBe(false)
    expect(loadingWide.showWideInspector).toBe(false)
    expect(loadingWide.showNarrowInspector).toBe(false)
    expect(loadingNarrow.showInspector).toBe(false)

    // Reserving the wide split inspector while `view` loads keeps two columns from frame 1 on
    // desktop without flashing a full-bleed overlay skeleton on narrow viewports.
    const reservedWide = resolveTaskWorkbenchLayout({
      hasView: false,
      inspectorOpen: true,
      narrow: false,
      reserveInspector: true,
    })
    const reservedNarrow = resolveTaskWorkbenchLayout({
      hasView: false,
      inspectorOpen: true,
      narrow: true,
      reserveInspector: true,
    })
    expect(reservedWide).toEqual({
      showInspector: true,
      showWideInspector: true,
      showNarrowInspector: false,
      panelIds: [TASK_MAIN_PANEL_ID, TASK_INSPECTOR_PANEL_ID],
      mainMinSize: TASK_MAIN_MIN_WIDTH,
    })
    expect(reservedNarrow).toEqual({
      showInspector: false,
      showWideInspector: false,
      showNarrowInspector: false,
      panelIds: [TASK_MAIN_PANEL_ID],
      mainMinSize: undefined,
    })

    for (const hasView of [false, true]) {
      for (const inspectorOpen of [false, true]) {
        for (const narrow of [false, true]) {
          const layout = resolveTaskWorkbenchLayout({ hasView, inspectorOpen, narrow })
          expect(layout.showWideInspector && layout.showNarrowInspector).toBe(false)
          expect(layout.showWideInspector || layout.showNarrowInspector).toBe(layout.showInspector)
        }
      }
    }
  })
})

describe('resolveTaskComposerStepId', () => {
  const workflowView = {
    workflow: {
      steps: [{ id: 'plan' }, { id: 'implement' }, { id: 'review' }],
    },
  } as Parameters<typeof resolveTaskComposerStepId>[0]

  it('returns the selected step when valid and falls back to the first step otherwise', () => {
    expect(resolveTaskComposerStepId(workflowView, 'implement')).toBe('implement')
    expect(resolveTaskComposerStepId(workflowView, 'missing-step')).toBe('plan')
    expect(resolveTaskComposerStepId(workflowView, '')).toBe('plan')
    expect(resolveTaskComposerStepId(undefined, 'implement')).toBe('')
    expect(
      resolveTaskComposerStepId(
        { workflow: { steps: [] } } as unknown as Parameters<typeof resolveTaskComposerStepId>[0],
        'plan',
      ),
    ).toBe('')
  })
})

describe('task step composer drafts', () => {
  it('generates collision-free keys and rejects empty IDs', () => {
    expect(taskStepDraftKey('', 'step-1')).toBeNull()
    expect(taskStepDraftKey('task-1', '')).toBeNull()
    expect(taskStepDraftKey('a:b', 'c')).not.toBe(taskStepDraftKey('a', 'b:c'))
    expect(taskStepDraftKey('1:a', 'b')).not.toBe(taskStepDraftKey('1', 'a:b'))
  })

  it('preserves exact unsent text, attachments, and errors across layout and viewport transitions', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    const exactDraft = '  Keep this unsent draft\nwith newlines & 中文  '
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', exactDraft)
    const added = appendTaskStepDraftAttachments(
      drafts,
      'task-1',
      'step-a',
      [makeAttachment('att-1')],
      5,
    )
    drafts = added.drafts
    drafts = setTaskStepDraftError(drafts, 'task-1', 'step-a', 'temporary error')

    // Simulate wide open -> closed -> open, narrow open -> closed -> open, and breakpoint flips.
    const transitions = [
      { hasView: true, inspectorOpen: true, narrow: false },
      { hasView: true, inspectorOpen: false, narrow: false },
      { hasView: true, inspectorOpen: true, narrow: false },
      { hasView: true, inspectorOpen: true, narrow: true },
      { hasView: true, inspectorOpen: false, narrow: true },
      { hasView: true, inspectorOpen: true, narrow: true },
      { hasView: true, inspectorOpen: true, narrow: false },
    ]
    for (const state of transitions) {
      resolveTaskWorkbenchLayout(state)
      const current = getTaskStepDraft(drafts, 'task-1', 'step-a')
      expect(current.text).toBe(exactDraft)
      expect(current.attachments).toEqual([makeAttachment('att-1')])
      expect(current.error).toBe('temporary error')
    }
  })

  it('isolates drafts per step and per task', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'draft for task-1 step-a')
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-b', 'draft for task-1 step-b')
    drafts = setTaskStepDraftText(drafts, 'task-2', 'step-a', 'draft for task-2 step-a')
    drafts = setTaskStepDraftError(drafts, 'task-1', 'step-a', 'step-a failed')

    // Switching steps returns each step's own independent draft.
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a').text).toBe('draft for task-1 step-a')
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a').error).toBe('step-a failed')
    expect(getTaskStepDraft(drafts, 'task-1', 'step-b').text).toBe('draft for task-1 step-b')
    expect(getTaskStepDraft(drafts, 'task-1', 'step-b').error).toBeNull()
    expect(getTaskStepDraft(drafts, 'task-1', 'step-c')).toBe(EMPTY_TASK_STEP_DRAFT)
    expect(getTaskStepDraft(drafts, 'task-2', 'step-a').text).toBe('draft for task-2 step-a')

    // Clearing step-a leaves step-b and task-2 untouched.
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a')
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toBe(EMPTY_TASK_STEP_DRAFT)
    expect(getTaskStepDraft(drafts, 'task-1', 'step-b').text).toBe('draft for task-1 step-b')
    expect(getTaskStepDraft(drafts, 'task-2', 'step-a').text).toBe('draft for task-2 step-a')
  })

  it('clears submitted drafts cleanly in all and text-only modes without clobbering newer edits', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'first message')
    drafts = setTaskStepDraftAttachments(drafts, 'task-1', 'step-a', [
      makeAttachment('a1'),
      makeAttachment('a2'),
    ])
    drafts = setTaskStepDraftError(drafts, 'task-1', 'step-a', 'old error')

    // text-only submit (running step queue) clears matching text & error while keeping attachments.
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a', {
      mode: 'text-only',
      onlyIfTextEquals: 'first message',
    })
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toEqual({
      text: '',
      attachments: [makeAttachment('a1'), makeAttachment('a2')],
      error: null,
    })

    // If the user typed newer text while a retrigger was in flight, preserve the newer text while
    // removing only the submitted attachment batch.
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'follow-up typed mid-flight')
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a', {
      mode: 'all',
      onlyIfTextEquals: 'earlier text',
      onlyAttachmentIds: new Set(['a1', 'a2']),
    })
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toEqual({
      text: 'follow-up typed mid-flight',
      attachments: [],
      error: null,
    })

    // Matching text clears completely and prunes the map entry.
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a', {
      mode: 'all',
      onlyIfTextEquals: 'follow-up typed mid-flight',
    })
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toBe(EMPTY_TASK_STEP_DRAFT)
    expect(Object.keys(drafts)).toEqual([])
  })

  it('enforces attachment limits, recomputes errors on removal, and prunes empty entries', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    const batch = appendTaskStepDraftAttachments(
      drafts,
      'task-1',
      'step-a',
      [makeAttachment('a1', 'upload failed'), makeAttachment('a2'), makeAttachment('a3')],
      2,
    )
    expect(batch.accepted.map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(batch.overflow.map((a) => a.id)).toEqual(['a3'])
    drafts = setTaskStepDraftError(batch.drafts, 'task-1', 'step-a', 'upload failed')

    // Removing the failed attachment clears the error while preserving the remaining attachment.
    drafts = removeTaskStepDraftAttachment(drafts, 'task-1', 'step-a', 'a1')
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toEqual({
      text: '',
      attachments: [makeAttachment('a2')],
      error: null,
    })

    // Removing the last attachment prunes the draft completely.
    drafts = removeTaskStepDraftAttachment(drafts, 'task-1', 'step-a', 'a2')
    expect(isTaskStepDraftEmpty(getTaskStepDraft(drafts, 'task-1', 'step-a'))).toBe(true)
    expect(Object.keys(drafts)).toEqual([])

    // Removing with empty task/step ID or no-op updates preserves map reference.
    expect(setTaskStepDraftText(drafts, '', 'step-a', 'ignored')).toBe(drafts)
    expect(setTaskStepDraftText(drafts, 'task-1', '', 'ignored')).toBe(drafts)
    const emptyOverflow = appendTaskStepDraftAttachments(
      drafts,
      '',
      'step-a',
      [makeAttachment('x')],
      3,
    )
    expect(emptyOverflow.accepted).toEqual([])
    expect(emptyOverflow.overflow).toEqual([makeAttachment('x')])
  })

  it('drops every step draft for a removed task without touching prefix-similar task IDs', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'one-a')
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-b', 'one-b')
    drafts = setTaskStepDraftText(drafts, 'task-10', 'step-a', 'ten-a')

    const cleaned = clearTaskDrafts(drafts, 'task-1')
    expect(getTaskStepDraft(cleaned, 'task-1', 'step-a')).toBe(EMPTY_TASK_STEP_DRAFT)
    expect(getTaskStepDraft(cleaned, 'task-1', 'step-b')).toBe(EMPTY_TASK_STEP_DRAFT)
    expect(getTaskStepDraft(cleaned, 'task-10', 'step-a').text).toBe('ten-a')
    expect(clearTaskDrafts(cleaned, 'task-missing')).toBe(cleaned)
  })

  it('guards clearing by monotonic text version and merges in-flight attachment updates (#7077)', () => {
    let drafts: TaskStepDraftMap<TestAttachment> = {}
    let versions: TaskStepDraftVersionMap = {}
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'first')
    versions = setTaskStepDraftVersion(versions, 'task-1', 'step-a', 1)
    drafts = setTaskStepDraftAttachments(drafts, 'task-1', 'step-a', [
      makeAttachment('a1'),
      makeAttachment('a2'),
    ])

    // Edit -> clear -> retype identical text bumps version to 3.
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', '')
    versions = setTaskStepDraftVersion(versions, 'task-1', 'step-a', 2)
    drafts = setTaskStepDraftText(drafts, 'task-1', 'step-a', 'first')
    versions = setTaskStepDraftVersion(versions, 'task-1', 'step-a', 3)

    // Resolving version 1 must preserve the re-typed 'first' while removing only submitted a1.
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a', {
      mode: 'all',
      onlyIfTextEquals: 'first',
      onlyIfTextVersion: 1,
      currentTextVersion: getTaskStepDraftVersion(versions, 'task-1', 'step-a'),
      onlyAttachmentIds: new Set(['a1']),
    })
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a')).toEqual({
      text: 'first',
      attachments: [makeAttachment('a2')],
      error: null,
    })

    // Merging updated attachment state updates matching IDs in place and keeps concurrent additions.
    const a2Updated = makeAttachment('a2', 'retryable error')
    drafts = appendTaskStepDraftAttachments(
      drafts,
      'task-1',
      'step-a',
      [makeAttachment('a3')],
      5,
    ).drafts
    drafts = mergeTaskStepDraftAttachments(drafts, 'task-1', 'step-a', [a2Updated])
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a').attachments).toEqual([
      a2Updated,
      makeAttachment('a3'),
    ])

    // Matching version + text clears text cleanly.
    drafts = clearTaskStepDraft(drafts, 'task-1', 'step-a', {
      mode: 'text-only',
      onlyIfTextEquals: 'first',
      onlyIfTextVersion: 3,
      currentTextVersion: getTaskStepDraftVersion(versions, 'task-1', 'step-a'),
    })
    expect(getTaskStepDraft(drafts, 'task-1', 'step-a').text).toBe('')

    // Pruning task versions drops only the removed task without touching prefix-similar IDs.
    versions = setTaskStepDraftVersion(versions, 'task-10', 'step-a', 9)
    const pruned = clearTaskDraftVersions(versions, 'task-1')
    expect(getTaskStepDraftVersion(pruned, 'task-1', 'step-a')).toBe(0)
    expect(getTaskStepDraftVersion(pruned, 'task-10', 'step-a')).toBe(9)
    expect(clearTaskDraftVersions(pruned, 'task-missing')).toBe(pruned)
  })
})

describe('task step send mode and empty-submit guards (#7079)', () => {
  it('resolves queue mode only for locally running steps with a live session ID', () => {
    for (const state of ['working', 'picking', 'starting'] as const) {
      expect(
        resolveTaskStepSendMode({
          taskStatus: 'running',
          viewStatus: 'running',
          round: { state, hostId: null, sessionId: 'sess-local-1' },
        }),
      ).toBe('queue')
    }

    // Remote host, missing/blank session ID, non-running round, or ended task all use retrigger.
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'running',
        round: { state: 'working', hostId: 'peer-1', sessionId: 'sess-remote-1' },
      }),
    ).toBe('retrigger')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'running',
        round: { state: 'working', hostId: null, sessionId: null },
      }),
    ).toBe('retrigger')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'running',
        round: { state: 'working', hostId: null, sessionId: '   ' },
      }),
    ).toBe('retrigger')
    for (const state of ['done', 'stuck', 'reviewing', 'person', 'queued', 'stopped'] as const) {
      expect(
        resolveTaskStepSendMode({
          taskStatus: 'running',
          viewStatus: 'running',
          round: { state, hostId: null, sessionId: 'sess-local-1' },
        }),
      ).toBe('retrigger')
    }
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'done',
        viewStatus: 'done',
        round: { state: 'working', hostId: null, sessionId: 'sess-local-1' },
      }),
    ).toBe('retrigger')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'done',
        round: { state: 'working', hostId: null, sessionId: 'sess-local-1' },
      }),
    ).toBe('retrigger')
    // Stopped (cancelled) workflows must never retrigger from a composer.
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'cancelled',
        viewStatus: 'cancelled',
        round: { state: 'stopped', hostId: null, sessionId: 'sess-local-1' },
      }),
    ).toBe('blocked')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'cancelled',
        round: { state: 'working', hostId: null, sessionId: 'sess-local-1' },
      }),
    ).toBe('blocked')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'cancelled',
        viewStatus: undefined,
        round: undefined,
      }),
    ).toBe('blocked')
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'running',
        round: undefined,
      }),
    ).toBe('retrigger')
  })

  it('resolves queue mode for user-held local steps without retriggering', () => {
    for (const heldByUser of ['stopped', 'talking'] as const) {
      expect(
        resolveTaskStepSendMode({
          taskStatus: 'running',
          viewStatus: 'running',
          round: { state: 'working', hostId: null, sessionId: 'sess-local-1', heldByUser },
        }),
      ).toBe('queue')
      expect(
        resolveTaskStepSendMode({
          taskStatus: 'running',
          viewStatus: 'running',
          round: { state: 'picking', hostId: null, sessionId: 'sess-local-1', heldByUser },
        }),
      ).toBe('queue')
    }

    // Cancelled workflow remains blocked even if a round snapshot still carries heldByUser.
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'cancelled',
        viewStatus: 'cancelled',
        round: { state: 'working', hostId: null, sessionId: 'sess-local-1', heldByUser: 'stopped' },
      }),
    ).toBe('blocked')

    // Remote held step still cannot use local sessions.queue.
    expect(
      resolveTaskStepSendMode({
        taskStatus: 'running',
        viewStatus: 'running',
        round: {
          state: 'working',
          hostId: 'peer-1',
          sessionId: 'sess-remote-1',
          heldByUser: 'stopped',
        },
      }),
    ).toBe('retrigger')
  })

  it('disallows attachment-only submission in text-only queue mode while allowing it in retrigger mode', () => {
    const attachmentOnly = { text: '', attachments: [makeAttachment('sample')] }
    const whitespaceWithAttachment = { text: '  \n\t ', attachments: [makeAttachment('sample')] }
    const withText = { text: 'follow up', attachments: [makeAttachment('sample')] }
    const empty = { text: '   ', attachments: [] }

    // Queue (text-only) mode requires non-empty trimmed text regardless of residual attachments.
    expect(canSubmitTaskStepDraft('queue', attachmentOnly)).toBe(false)
    expect(canSubmitTaskStepDraft('queue', whitespaceWithAttachment)).toBe(false)
    expect(canSubmitTaskStepDraft('queue', empty)).toBe(false)
    expect(canSubmitTaskStepDraft('queue', withText)).toBe(true)

    // Retrigger mode accepts text, attachments, or both.
    expect(canSubmitTaskStepDraft('retrigger', attachmentOnly)).toBe(true)
    expect(canSubmitTaskStepDraft('retrigger', whitespaceWithAttachment)).toBe(true)
    expect(canSubmitTaskStepDraft('retrigger', empty)).toBe(false)
    expect(canSubmitTaskStepDraft('retrigger', withText)).toBe(true)

    // Blocked mode (cancelled workflow) disallows all composer submissions.
    expect(canSubmitTaskStepDraft('blocked', attachmentOnly)).toBe(false)
    expect(canSubmitTaskStepDraft('blocked', withText)).toBe(false)
    expect(canSubmitTaskStepDraft('blocked', empty)).toBe(false)
  })
})

describe('resolveDefaultTaskStepId', () => {
  const step = (
    id: string,
    state: 'not_reached' | 'waiting' | 'running' | 'needs_you' | 'error' | 'done',
    extra?: {
      heldByUser?: 'stopped' | 'talking'
      rounds?: number
      startedAt?: number | null
      sessionId?: string | null
    },
  ) => ({
    id,
    state,
    rounds: extra?.rounds ?? (state === 'not_reached' ? 0 : 1),
    startedAt:
      extra?.startedAt !== undefined ? extra.startedAt : state === 'not_reached' ? null : 1,
    sessionId:
      extra?.sessionId !== undefined ? extra.sessionId : state === 'not_reached' ? null : `s-${id}`,
    ...(extra?.heldByUser ? { heldByUser: extra.heldByUser } : {}),
  })

  it('keeps a user-held step selected instead of jumping back to the last done step', () => {
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [],
        steps: [
          step('find', 'done'),
          step('edit', 'waiting', { heldByUser: 'stopped' }),
          step('review', 'not_reached'),
        ],
      }),
    ).toBe('edit')

    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [],
        steps: [
          step('find', 'done'),
          step('edit', 'waiting', { heldByUser: 'talking' }),
          step('review', 'not_reached'),
        ],
      }),
    ).toBe('edit')

    // Also detects heldByUser from live rounds when omitted on step summaries.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [],
        steps: [step('find', 'done'), step('edit', 'waiting'), step('review', 'not_reached')],
        rounds: [
          { stepId: 'find', state: 'done' },
          { stepId: 'edit', state: 'working', heldByUser: 'stopped' },
        ],
      }),
    ).toBe('edit')
  })

  it('ranks held steps after needs[0] / needs_you / error and before running steps', () => {
    // Held beats running in parallel branches.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [],
        steps: [
          step('plan', 'done'),
          step('api', 'running'),
          step('web', 'waiting', { heldByUser: 'stopped' }),
        ],
      }),
    ).toBe('web')

    // needs[0] beats held.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [{ stepId: 'review' }],
        steps: [
          step('plan', 'done'),
          step('web', 'waiting', { heldByUser: 'stopped' }),
          step('review', 'needs_you'),
        ],
      }),
    ).toBe('review')

    // Summary-only needs_you and error also beat held so TaskSummary matches TaskView.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        steps: [
          step('plan', 'done'),
          step('web', 'waiting', { heldByUser: 'stopped' }),
          step('api', 'error'),
        ],
      }),
    ).toBe('api')

    // Empty or unknown need stepId falls through instead of returning an empty ID.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [{ stepId: '' }],
        steps: [step('plan', 'done'), step('edit', 'waiting', { heldByUser: 'stopped' })],
      }),
    ).toBe('edit')

    // Plain queued/waiting step without heldByUser does not beat a running step.
    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        needs: [],
        steps: [step('plan', 'done'), step('queued', 'waiting'), step('live', 'running')],
      }),
    ).toBe('live')
  })

  it('selects the stopped step (last started/stopped) on cancelled workflows rather than last done', () => {
    // Typical linear cancel during step 2 (engine reports state: 'not_reached' with rounds: 1).
    expect(
      resolveDefaultTaskStepId({
        status: 'cancelled',
        steps: [
          step('find', 'done'),
          step('edit', 'not_reached', { rounds: 1, startedAt: 2_000, sessionId: 's-edit' }),
          step('review', 'not_reached'),
        ],
        rounds: [
          { stepId: 'find', state: 'done' },
          { stepId: 'edit', state: 'stopped' },
        ],
      }),
    ).toBe('edit')

    // Send-back cancel: step 2 stopped on round 2 after step 3 finished round 1.
    expect(
      resolveDefaultTaskStepId({
        status: 'cancelled',
        steps: [
          step('find', 'done'),
          step('edit', 'not_reached', { rounds: 2, startedAt: 2_000, sessionId: 's-edit-2' }),
          step('review', 'done', { rounds: 1, startedAt: 3_000, sessionId: 's-review' }),
          step('ship', 'not_reached'),
        ],
        rounds: [
          { stepId: 'find', state: 'done' },
          { stepId: 'edit', state: 'done' },
          { stepId: 'review', state: 'done' },
          { stepId: 'edit', state: 'stopped' },
        ],
      }),
    ).toBe('edit')

    // Cancelled between steps with no stopped step falls back to the last started/done step.
    expect(
      resolveDefaultTaskStepId({
        status: 'cancelled',
        steps: [step('find', 'done'), step('edit', 'not_reached')],
      }),
    ).toBe('find')

    // Cancelled before any step started falls back to the first step.
    expect(
      resolveDefaultTaskStepId({
        status: 'cancelled',
        steps: [step('find', 'not_reached'), step('edit', 'not_reached')],
      }),
    ).toBe('find')
  })

  it('ignores stale needs/held flags on done workflows and handles empty step arrays', () => {
    expect(
      resolveDefaultTaskStepId({
        status: 'done',
        needs: [{ stepId: 'find' }],
        steps: [
          step('find', 'done', { heldByUser: 'stopped' }),
          step('edit', 'done'),
          step('skipped', 'not_reached'),
        ],
      }),
    ).toBe('edit')

    expect(
      resolveDefaultTaskStepId({
        status: 'running',
        steps: [],
        workflow: { steps: [{ id: 'first' }] },
      }),
    ).toBe('first')

    expect(resolveDefaultTaskStepId({ status: 'running', steps: [] })).toBeNull()
  })
})

describe('task need card drafts (#11329)', () => {
  it('stores text, choice, and attachments per (taskId, needKey) without cross-contamination', () => {
    const personKey = taskNeedKey({ kind: 'person', stepId: 'pick', roundId: 'round-1' })
    const reviewKey = taskNeedKey({ kind: 'review', stepId: 'spec', roundId: 'round-2' })
    expect(personKey).toBe('person:round-1')
    expect(reviewKey).toBe('review:round-2')
    expect(taskNeedDraftKey('task-1', personKey)).not.toBe(taskNeedDraftKey('task-1', reviewKey))
    expect(taskNeedDraftKey('task-1', personKey)).not.toBe(taskNeedDraftKey('task-2', personKey))

    let drafts: TaskNeedDraftMap<TestAttachment> = {}
    drafts = setTaskNeedDraftText(drafts, 'task-1', personKey, 'Option B looks safer')
    drafts = setTaskNeedDraftChoice(drafts, 'task-1', personKey, 'Option B')
    const appended = appendTaskNeedDraftAttachments(
      drafts,
      'task-1',
      personKey,
      [makeAttachment('a'), makeAttachment('b')],
      2,
    )
    drafts = appended.drafts
    drafts = setTaskNeedDraftText(drafts, 'task-1', reviewKey, 'Please add edge-case tests')
    drafts = setTaskNeedDraftError(drafts, 'task-1', personKey, 'upload retry')

    expect(getTaskNeedDraft(drafts, 'task-1', personKey)).toMatchObject({
      text: 'Option B looks safer',
      choice: 'Option B',
      error: 'upload retry',
    })
    expect(getTaskNeedDraft(drafts, 'task-1', personKey).attachments).toHaveLength(2)
    expect(getTaskNeedDraft(drafts, 'task-1', reviewKey)).toEqual({
      text: 'Please add edge-case tests',
      choice: null,
      attachments: [],
      error: null,
    })
    expect(getTaskNeedDraft(drafts, 'task-2', personKey)).toBe(EMPTY_TASK_NEED_DRAFT)

    // Updating and removing attachments keeps text and choice intact.
    drafts = mergeTaskNeedDraftAttachments(drafts, 'task-1', personKey, [
      makeAttachment('a', 'still retrying'),
    ])
    drafts = removeTaskNeedDraftAttachment(drafts, 'task-1', personKey, 'a')
    expect(getTaskNeedDraft(drafts, 'task-1', personKey).attachments.map((a) => a.id)).toEqual([
      'b',
    ])
    expect(getTaskNeedDraft(drafts, 'task-1', personKey).error).toBeNull()
  })

  it('clears answered, invalidated, or deleted task need drafts without affecting other tasks', () => {
    let drafts: TaskNeedDraftMap<TestAttachment> = {}
    drafts = setTaskNeedDraftText(drafts, 'task-1', 'person:r1', 'keep while open')
    drafts = setTaskNeedDraftText(drafts, 'task-1', 'review:r2', 'old review note')
    drafts = setTaskNeedDraftText(drafts, 'task-10', 'person:r1', 'other task draft')

    // Pruning keeps only active needs for task-1 and leaves task-10 untouched.
    drafts = pruneTaskNeedDrafts(drafts, 'task-1', new Set(['person:r1']))
    expect(getTaskNeedDraft(drafts, 'task-1', 'person:r1').text).toBe('keep while open')
    expect(getTaskNeedDraft(drafts, 'task-1', 'review:r2')).toBe(EMPTY_TASK_NEED_DRAFT)
    expect(getTaskNeedDraft(drafts, 'task-10', 'person:r1').text).toBe('other task draft')

    // Clearing a single answered need removes only that entry.
    drafts = clearTaskNeedDraft(drafts, 'task-1', 'person:r1')
    expect(getTaskNeedDraft(drafts, 'task-1', 'person:r1')).toBe(EMPTY_TASK_NEED_DRAFT)
    expect(getTaskNeedDraft(drafts, 'task-10', 'person:r1').text).toBe('other task draft')

    // Deleting a task removes all of its need drafts.
    drafts = clearTaskNeedDrafts(drafts, 'task-10')
    expect(getTaskNeedDraft(drafts, 'task-10', 'person:r1')).toBe(EMPTY_TASK_NEED_DRAFT)
  })
})

describe('resolveFocusNeedDocumentId', () => {
  it('picks the latest visible document deliverable for a waiting person input need', () => {
    const view = {
      deliverables: [
        { kind: 'file' as const, title: 'README', path: 'README.md', detail: null },
        { kind: 'document' as const, artifactId: 'art-draft-1', title: 'Draft 1', version: 1 },
        { kind: 'document' as const, artifactId: 'art-draft-2', title: 'Draft 2', version: 2 },
        { kind: 'link' as const, url: 'https://example.com', title: 'Spec', detail: null },
      ],
      rounds: [],
    }
    expect(
      resolveFocusNeedDocumentId(view, { kind: 'person', stepId: 'pick', roundId: 'r-pick' }),
    ).toBe('art-draft-2')
    // Skips hidden artifacts and falls back to the earlier visible document.
    expect(
      resolveFocusNeedDocumentId(
        view,
        { kind: 'person', stepId: 'pick', roundId: 'r-pick' },
        new Set(['art-draft-2']),
      ),
    ).toBe('art-draft-1')
    expect(
      resolveFocusNeedDocumentId(
        view,
        { kind: 'person', stepId: 'pick', roundId: 'r-pick' },
        new Set(['art-draft-1', 'art-draft-2']),
      ),
    ).toBeNull()
  })

  it('falls back to the latest visible round document when deliverables have no document yet', () => {
    const view = {
      deliverables: [],
      rounds: [
        { id: 'r1', document: { artifactId: 'art-r1', title: 'First', version: 1 } },
        { id: 'r2', document: { artifactId: 'art-r2', title: 'Second', version: 1 } },
      ],
    }
    expect(
      resolveFocusNeedDocumentId(view, { kind: 'person', stepId: 'pick', roundId: 'r3' }),
    ).toBe('art-r2')
    expect(
      resolveFocusNeedDocumentId(
        view,
        { kind: 'person', stepId: 'pick', roundId: 'r3' },
        new Set(['art-r2']),
      ),
    ).toBe('art-r1')
  })

  it('prefers the reviewed round document for a review need before falling back to deliverables', () => {
    const view = {
      deliverables: [
        { kind: 'document' as const, artifactId: 'art-review', title: 'Review', version: 1 },
        { kind: 'document' as const, artifactId: 'art-other', title: 'Other', version: 1 },
      ],
      rounds: [
        { id: 'r-review', document: { artifactId: 'art-review', title: 'Review', version: 1 } },
        { id: 'r-other', document: { artifactId: 'art-other', title: 'Other', version: 1 } },
      ],
    }
    expect(
      resolveFocusNeedDocumentId(view, { kind: 'review', stepId: 'rev', roundId: 'r-review' }),
    ).toBe('art-review')
    // When the reviewed round's document is hidden, fall back to latest visible deliverable.
    expect(
      resolveFocusNeedDocumentId(
        view,
        { kind: 'review', stepId: 'rev', roundId: 'r-review' },
        new Set(['art-review']),
      ),
    ).toBe('art-other')
  })

  it('returns null when there are no document deliverables or for non-input/review needs', () => {
    const noDocs = {
      deliverables: [{ kind: 'file' as const, title: 'a.ts', path: 'a.ts', detail: null }],
      rounds: [{ id: 'r1', document: null }],
    }
    expect(
      resolveFocusNeedDocumentId(noDocs, { kind: 'person', stepId: 'pick', roundId: 'r1' }),
    ).toBeNull()

    const withDocs = {
      deliverables: [{ kind: 'document' as const, artifactId: 'art-1', title: 'Doc', version: 1 }],
      rounds: [],
    }
    expect(
      resolveFocusNeedDocumentId(withDocs, {
        kind: 'blocked',
        stepId: 's1',
        reason: { kind: 'limit', agentId: 'fake-agent', resetsAt: null },
      }),
    ).toBeNull()
    expect(
      resolveFocusNeedDocumentId(withDocs, {
        kind: 'circuit_breaker',
        stepId: 's1',
        reason: 'max_rounds',
        rounds: 5,
        elapsedMs: 1000,
        limit: 5,
        maxRounds: 5,
        maxDurationMinutes: null,
      }),
    ).toBeNull()
  })
})
