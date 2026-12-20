import { describe, expect, it } from 'vitest'
import {
  appendTaskStepDraftAttachments,
  clearTaskDrafts,
  clearTaskStepDraft,
  EMPTY_TASK_STEP_DRAFT,
  getTaskStepDraft,
  isTaskStepDraftEmpty,
  removeTaskStepDraftAttachment,
  resolveTaskComposerStepId,
  resolveTaskWorkbenchLayout,
  setTaskStepDraftAttachments,
  setTaskStepDraftError,
  setTaskStepDraftText,
  TASK_INSPECTOR_PANEL_ID,
  TASK_MAIN_MIN_WIDTH,
  TASK_MAIN_PANEL_ID,
  taskStepDraftKey,
  type TaskStepDraftAttachmentLike,
  type TaskStepDraftMap,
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
})
