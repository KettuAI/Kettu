// Pure layout and per-(taskId, stepId) composer draft helpers for the Task workbench.
// Keeping the main sheet in one stable tree position prevents details toggles or width changes
// from unmounting the composer, and keying drafts by (taskId, stepId) isolates unsent state per
// step across switches, remounts, and in-flight submissions.

import type { RoundView, TaskSummary, TaskView } from './workflow'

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

export type TaskStepSendMode = 'queue' | 'retrigger'

export interface ResolveTaskStepSendModeInput {
  readonly taskStatus: TaskSummary['status']
  readonly viewStatus?: TaskView['status']
  readonly round: Pick<RoundView, 'hostId' | 'sessionId' | 'state'> | undefined
}

/**
 * Determines whether submitting the selected step's composer queues a text-only message into a
 * live local step session (`'queue'`) or retriggers the step with text and/or attachments
 * (`'retrigger'`).
 */
export function resolveTaskStepSendMode(input: ResolveTaskStepSendModeInput): TaskStepSendMode {
  const { taskStatus, viewStatus, round } = input
  if (
    taskStatus === 'running' &&
    (viewStatus === undefined || viewStatus === 'running') &&
    round !== undefined &&
    !round.hostId &&
    typeof round.sessionId === 'string' &&
    round.sessionId.trim().length > 0 &&
    (round.state === 'working' || round.state === 'picking' || round.state === 'starting')
  ) {
    return 'queue'
  }
  return 'retrigger'
}

/**
 * Checks whether a step draft has valid submittable content for the current send mode.
 * In `'queue'` (text-only) mode, attachments alone never enable submission so `sessions.queue`
 * can never receive an empty text payload.
 */
export function canSubmitTaskStepDraft<TAttachment extends TaskStepDraftAttachmentLike>(
  mode: TaskStepSendMode,
  draft: Pick<TaskStepDraft<TAttachment>, 'text' | 'attachments'>,
): boolean {
  const hasText = draft.text.trim().length > 0
  if (mode === 'queue') return hasText
  return hasText || draft.attachments.length > 0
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

/** Monotonic per-`(taskId, stepId)` text edit versions for in-flight send/retrigger guards. */
export type TaskStepDraftVersionMap = Readonly<Record<string, number>>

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
   * When set alongside `currentTextVersion`, clears `text` only if the draft's monotonic text
   * version still matches this submitted version (protects edit-then-retype-same-text races).
   */
  readonly onlyIfTextVersion?: number
  /** Current monotonic text version for `(taskId, stepId)` when checking `onlyIfTextVersion`. */
  readonly currentTextVersion?: number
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

export function getTaskStepDraftVersion(
  versions: TaskStepDraftVersionMap,
  taskId: string,
  stepId: string,
): number {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return 0
  return versions[key] ?? 0
}

export function setTaskStepDraftVersion(
  versions: TaskStepDraftVersionMap,
  taskId: string,
  stepId: string,
  version: number,
): TaskStepDraftVersionMap {
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null || versions[key] === version) return versions
  return { ...versions, [key]: version }
}

/** Drops every step draft text version belonging to `taskId` (for example when a task is deleted). */
export function clearTaskDraftVersions(
  versions: TaskStepDraftVersionMap,
  taskId: string,
): TaskStepDraftVersionMap {
  if (!taskId) return versions
  const prefix = taskPrefix(taskId)
  let changed = false
  const next: Record<string, number> = {}
  for (const [key, value] of Object.entries(versions)) {
    if (key.startsWith(prefix)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? next : versions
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

/**
 * Updates existing attachments in place by `id` while preserving any attachments added concurrently
 * (for example while preparing a retrigger upload batch).
 */
export function mergeTaskStepDraftAttachments<TAttachment extends TaskStepDraftAttachmentLike>(
  drafts: TaskStepDraftMap<TAttachment>,
  taskId: string,
  stepId: string,
  updated: readonly TAttachment[],
): TaskStepDraftMap<TAttachment> {
  if (updated.length === 0) return drafts
  const key = taskStepDraftKey(taskId, stepId)
  if (key === null) return drafts
  const prev = drafts[key]
  if (!prev || prev.attachments.length === 0) return drafts
  const byId = new Map<string, TAttachment>()
  for (const item of updated) byId.set(item.id, item)
  let changed = false
  const merged = prev.attachments.map((item) => {
    const replacement = byId.get(item.id)
    if (replacement === undefined || replacement === item) return item
    changed = true
    return replacement
  })
  if (!changed) return drafts
  return writeTaskStepDraft(drafts, key, { ...prev, attachments: merged })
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
  const versionMatches =
    options.onlyIfTextVersion === undefined ||
    (options.currentTextVersion ?? 0) === options.onlyIfTextVersion
  const textMatches =
    options.onlyIfTextEquals === undefined || prev.text === options.onlyIfTextEquals
  const shouldClearText = versionMatches && textMatches
  const nextText = shouldClearText ? '' : prev.text
  let nextAttachments: readonly TAttachment[]
  if (mode === 'text-only') {
    nextAttachments = prev.attachments
  } else if (options.onlyAttachmentIds) {
    const remaining = prev.attachments.filter((item) => !options.onlyAttachmentIds!.has(item.id))
    nextAttachments =
      remaining.length === 0
        ? EMPTY_ATTACHMENTS
        : remaining.length === prev.attachments.length
          ? prev.attachments
          : remaining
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
