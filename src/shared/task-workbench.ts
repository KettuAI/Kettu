// Pure layout and per-(taskId, stepId) composer draft helpers for the Task workbench.
// Keeping the main sheet in one stable tree position prevents details toggles or width changes
// from unmounting the composer, and keying drafts by (taskId, stepId) isolates unsent state per
// step across switches, remounts, and in-flight submissions.

import type { TaskView } from './workflow'

export const TASK_MAIN_PANEL_ID = 'task-main'
export const TASK_INSPECTOR_PANEL_ID = 'task-inspector'
export const TASK_MAIN_MIN_WIDTH = 420
export const TASK_INSPECTOR_MIN_WIDTH = 320
export const TASK_INSPECTOR_DEFAULT_SIZE = '384px'

const SINGLE_PANEL_IDS: string[] = [TASK_MAIN_PANEL_ID]
const SPLIT_PANEL_IDS: string[] = [TASK_MAIN_PANEL_ID, TASK_INSPECTOR_PANEL_ID]

export interface TaskWorkbenchLayoutInput {
  readonly hasView: boolean
  readonly inspectorOpen: boolean
  readonly narrow: boolean
}

export interface TaskWorkbenchLayout {
  /** Whether the inspector is active (either wide split or narrow overlay). */
  readonly showInspector: boolean
  /** Whether the inspector renders in the wide horizontal resizable split. */
  readonly showWideInspector: boolean
  /** Whether the inspector renders as the narrow full-bleed overlay over the main sheet. */
  readonly showNarrowInspector: boolean
  /** Referentially stable panel ID list for react-resizable-panels persistence. */
  readonly panelIds: string[]
  /** Minimum pixel width for the main panel; omitted when single-panel so narrow widths fit. */
  readonly mainMinSize: number | undefined
}

/**
 * Resolves TaskPage's inspector presentation while keeping the main sheet mounted in one stable
 * ResizablePanelGroup slot across wide toggles, narrow overlays, and breakpoint changes.
 */
export function resolveTaskWorkbenchLayout(input: TaskWorkbenchLayoutInput): TaskWorkbenchLayout {
  const showInspector = input.hasView && input.inspectorOpen
  const showWideInspector = showInspector && !input.narrow
  const showNarrowInspector = showInspector && input.narrow
  return {
    showInspector,
    showWideInspector,
    showNarrowInspector,
    panelIds: showWideInspector ? SPLIT_PANEL_IDS : SINGLE_PANEL_IDS,
    mainMinSize: showWideInspector ? TASK_MAIN_MIN_WIDTH : undefined,
  }
}

/** Resolves the canonical workflow step ID targeted by the bottom step composer. */
export function resolveTaskComposerStepId(
  view: Pick<TaskView, 'workflow'> | undefined,
  selectedStepId: string,
): string {
  const steps = view?.workflow.steps
  if (!steps || steps.length === 0) return ''
  return steps.find((step) => step.id === selectedStepId)?.id ?? steps[0]!.id
}

export interface TaskStepDraftAttachmentLike {
  readonly id: string
  readonly error?: string
}

export interface TaskStepDraft<
  TAttachment extends TaskStepDraftAttachmentLike = TaskStepDraftAttachmentLike,
> {
  readonly text: string
  readonly attachments: readonly TAttachment[]
  readonly error: string | null
}

export type TaskStepDraftMap<
  TAttachment extends TaskStepDraftAttachmentLike = TaskStepDraftAttachmentLike,
> = Readonly<Record<string, TaskStepDraft<TAttachment>>>

export interface ClearTaskStepDraftOptions {
  /**
   * `'all'` clears text, attachments, and error (after `tasks.retriggerStep`).
   * `'text-only'` clears text and error while keeping unsubmitted attachments (after `sessions.queue`).
   */
  readonly mode?: 'all' | 'text-only'
  /**
   * When set, clears `text` only if the current draft text still equals this snapshot so edits
   * typed while a request was in flight are never wiped.
   */
  readonly onlyIfTextEquals?: string
  /**
   * When set in `'all'` mode, removes only attachments whose IDs were part of the submitted batch.
   */
  readonly onlyAttachmentIds?: ReadonlySet<string>
}

export interface AppendTaskStepDraftAttachmentsResult<
  TAttachment extends TaskStepDraftAttachmentLike,
> {
  readonly drafts: TaskStepDraftMap<TAttachment>
  readonly accepted: readonly TAttachment[]
  readonly overflow: readonly TAttachment[]
}

const EMPTY_ATTACHMENTS: readonly never[] = Object.freeze([])

export const EMPTY_TASK_STEP_DRAFT: TaskStepDraft<never> = Object.freeze({
  text: '',
  attachments: EMPTY_ATTACHMENTS,
  error: null,
})

function taskPrefix(taskId: string): string {
  return `${taskId.length}:${taskId}:`
}

/**
 * Collision-free map key for `(taskId, stepId)`. Returns `null` when either identifier is empty so
 * unloaded views never share a placeholder slot.
 */
export function taskStepDraftKey(taskId: string, stepId: string): string | null {
  if (!taskId || !stepId) return null
  return `${taskPrefix(taskId)}${stepId}`
}

export function isTaskStepDraftEmpty<TAttachment extends TaskStepDraftAttachmentLike>(
  draft: TaskStepDraft<TAttachment>,
): boolean {
  return draft.text === '' && draft.attachments.length === 0 && draft.error === null
}

export function getTaskStepDraft<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
): TaskStepDraft<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return EMPTY_TASK_STEP_DRAFT
  return drafts[key] ?? EMPTY_TASK_STEP_DRAFT
}

function writeTaskStepDraft<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  key: string,
  nextDraft: TaskStepDraft<TAttachment>,
): TaskStepDraftMap<TAttachment> {
  const prev = drafts[key]
  if (isTaskStepDraftEmpty(nextDraft)) {
    if (prev === undefined) return drafts
    const copy: Record<string, TaskStepDraft<TAttachment>> = { ...drafts }
    delete copy[key]
    return copy
  }
  if (
    prev !== undefined &&
    prev.text === nextDraft.text &&
    prev.attachments === nextDraft.attachments &&
    prev.error === nextDraft.error
  ) {
    return drafts
  }
  return { ...drafts, [key]: nextDraft }
}

export function setTaskStepDraftText<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  text: string,
): TaskStepDraftMap<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key] ?? EMPTY_TASK_STEP_DRAFT
  if (prev.text === text) return drafts
  return writeTaskStepDraft(drafts, key, { ...prev, text })
}

export function setTaskStepDraftAttachments<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  attachments: readonly TAttachment[],
): TaskStepDraftMap<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key] ?? EMPTY_TASK_STEP_DRAFT
  const nextAttachments = attachments.length === 0 ? EMPTY_ATTACHMENTS : [...attachments]
  if (prev.attachments.length === 0 && nextAttachments.length === 0) return drafts
  return writeTaskStepDraft(drafts, key, { ...prev, attachments: nextAttachments })
}

export function appendTaskStepDraftAttachments<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  incoming: readonly TAttachment[],
  maxAttachments: number,
): AppendTaskStepDraftAttachmentsResult<TAttachment> {
  if (incoming.length === 0) {
    return { drafts, accepted: [], overflow: [] }
  }
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) {
    return { drafts, accepted: [], overflow: [...incoming] }
  }
  const prev = drafts[key] ?? EMPTY_TASK_STEP_DRAFT
  const room = Math.max(0, maxAttachments - prev.attachments.length)
  const accepted = incoming.slice(0, room)
  const overflow = incoming.slice(room)
  if (accepted.length === 0) {
    return { drafts, accepted: [], overflow }
  }
  const nextDrafts = writeTaskStepDraft(drafts, key, {
    ...prev,
    attachments: [...prev.attachments, ...accepted],
  })
  return { drafts: nextDrafts, accepted, overflow }
}

export function removeTaskStepDraftAttachment<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  attachmentId: string,
): TaskStepDraftMap<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key]
  if (!prev) return drafts
  const remaining = prev.attachments.filter((item) => item.id !== attachmentId)
  if (remaining.length === prev.attachments.length) return drafts
  const remainingErrors = remaining.flatMap((item) => (item.error ? [item.error] : []))
  const nextError = remainingErrors.length > 0 ? remainingErrors.join(' · ') : null
  return writeTaskStepDraft(drafts, key, {
    ...prev,
    attachments: remaining.length === 0 ? EMPTY_ATTACHMENTS : remaining,
    error: nextError,
  })
}

export function setTaskStepDraftError<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  error: string | null,
): TaskStepDraftMap<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key] ?? EMPTY_TASK_STEP_DRAFT
  if (prev.error === error) return drafts
  return writeTaskStepDraft(drafts, key, { ...prev, error })
}

export function clearTaskStepDraft<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  options: ClearTaskStepDraftOptions = {},
): TaskStepDraftMap<TAttachment> {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key]
  if (!prev) return drafts
  const mode = options.mode ?? 'all'
  const shouldClearText =
    options.onlyIfTextEquals === undefined || prev.text === options.onlyIfTextEquals
  const nextText = shouldClearText ? '' : prev.text
  let nextAttachments: readonly TAttachment[]
  if (mode === 'text-only') {
    nextAttachments = prev.attachments
  } else if (options.onlyAttachmentIds) {
    const remaining = prev.attachments.filter((item) => !options.onlyAttachmentIds!.has(item.id))
    nextAttachments = remaining.length === 0 ? EMPTY_ATTACHMENTS : remaining
  } else {
    nextAttachments = EMPTY_ATTACHMENTS
  }
  return writeTaskStepDraft(drafts, key, {
    text: nextText,
    attachments: nextAttachments,
    error: null,
  })
}

/** Drops every step draft belonging to `taskId` (for example when a task is deleted). */
export function clearTaskDrafts<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
): TaskStepDraftMap<TAttachment> {
  if (!taskId) return drafts
  const prefix = taskPrefix(taskId)
  let changed = false
  const next: Record<string, TaskStepDraft<TAttachment>> = {}
  for (const [key, value] of Object.entries(drafts)) {
    if (key.startsWith(prefix)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? next : drafts
}
