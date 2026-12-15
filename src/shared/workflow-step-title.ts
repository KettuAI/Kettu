// Pure structured step-title resolution for cross-surface display (sidebar tree, flat Activity /
// Search / Pinned / Split Topbar / notifications). Keeps the system node prefix immutable and
// separated from the Agent-generated or user-renamed dynamic suffix.

import type { SessionSummary } from './agent-host'
import {
  formatStepTitle,
  stepModeOf,
  stepPrefixOf,
  workflowShortName,
  type FormattedStepTitle,
  type RoundView,
  type StepMode,
  type TaskStepSummary,
  type TaskSummary,
  type TaskView,
} from './workflow'

export type StepTitleDensity = 'tree' | 'flat'

export interface ResolveStepTitleInput {
  density: StepTitleDensity
  locale?: string
  summary?: Pick<SessionSummary, 'title' | 'task'> | null
  step?: Pick<
    TaskStepSummary,
    'id' | 'name' | 'prefix' | 'mode' | 'state' | 'generatedTitle'
  > | null
  round?: Pick<RoundView, 'stepId' | 'n' | 'state' | 'generatedTitle' | 'titleLocked'> | null
  task?: Pick<TaskSummary, 'title' | 'workflowName' | 'workflowShortName' | 'steps'> | null
  view?: Pick<TaskView, 'workflow' | 'title' | 'workflowName' | 'workflowShortName'> | null
  roundNumber?: number | null
  workingLabel: string
  waitingInputLabel: string
}

export interface ResolvedStepTitle extends FormattedStepTitle {
  /** Immutable prefix text (e.g. `02 Design`), without scope or round tag. */
  prefix: string
  /** Optional workflow/task scope shown in flat views (`density === 'flat'`). */
  scopeLabel: string | null
  /** 1-based round number when > 1, otherwise null. */
  round: number | null
  /** Whether the suffix is an actual dynamic/custom title rather than a transient status fallback. */
  hasDynamicTitle: boolean
  /** True when the user manually renamed this step's suffix. */
  titleLocked: boolean
}

function stripLeadingPrefixBracket(raw: string): string {
  return raw.replace(/^\[[^\]]+\]\s*/, '').trim()
}

function isLegacyCompositeTitle(
  rawTitle: string,
  taskTitle: string | null | undefined,
  stepName: string | null | undefined,
  prefix: string,
): boolean {
  const trimmed = rawTitle.trim()
  if (!trimmed) return true
  if (trimmed === prefix) return true
  if (stepName && trimmed === stepName.trim()) return true
  if (taskTitle && stepName && trimmed === `${taskTitle.trim()} · ${stepName.trim()}`) return true
  if (stepName && trimmed.endsWith(` · ${stepName.trim()}`)) return true
  return false
}

/**
 * Extracts only the editable dynamic suffix of a step session so renaming never exposes or alters
 * the system-locked prefix.
 */
export function extractEditableStepSuffix(summary: Pick<SessionSummary, 'title' | 'task'>): string {
  const ref = summary.task
  if (!ref) return summary.title?.trim() ?? ''
  const raw = summary.title?.trim() ?? ''
  const stripped = raw ? stripLeadingPrefixBracket(raw) : ''
  if (ref.titleLocked && stripped) return stripped
  if (ref.generatedTitle?.trim()) return ref.generatedTitle.trim()
  if (!stripped) return ''
  const prefix = ref.stepPrefix?.trim() ?? ''
  if (
    !ref.titleLocked &&
    isLegacyCompositeTitle(stripped, ref.taskTitle, prefix.replace(/^\d+\s+/, ''), prefix)
  ) {
    return ''
  }
  return stripped
}

/**
 * Resolves the structured immutable prefix badge + dynamic suffix for any workflow step across
 * both tree views (inside a TaskRow) and flat views (Activity, Search, Pinned, Split Topbar).
 */
export function resolveStepTitleParts(input: ResolveStepTitleInput): ResolvedStepTitle {
  const { density, locale, summary, step, round, task, view, workingLabel, waitingInputLabel } =
    input
  const ref = summary?.task ?? null
  const stepId = step?.id ?? round?.stepId ?? ref?.stepId ?? ''

  // 1. Immutable node prefix (`02 Design` or explicit `step.prefix`)
  const workflowPrefix =
    view?.workflow && stepId ? stepPrefixOf(view.workflow, stepId, locale) : null
  const stepIndexFromTask =
    task && stepId ? task.steps.findIndex((candidate) => candidate.id === stepId) : -1
  const fallbackIndex =
    ref?.stepIndex ?? (stepIndexFromTask >= 0 ? stepIndexFromTask + 1 : undefined)
  const rawStepName = step?.name?.trim() || stepId
  const computedFallbackPrefix =
    fallbackIndex !== undefined && fallbackIndex >= 1 && rawStepName
      ? `${String(fallbackIndex).padStart(2, '0')} ${rawStepName}`
      : rawStepName
  const prefix =
    workflowPrefix?.trim() ||
    ref?.stepPrefix?.trim() ||
    step?.prefix?.trim() ||
    computedFallbackPrefix

  // 2. Round number
  const roundNum = input.roundNumber ?? round?.n ?? ref?.round ?? null
  const normalizedRound = roundNum !== null && roundNum > 1 ? roundNum : null

  // 3. Scope label (workflow short name / task title) — shown ONLY in flat surfaces
  const scopeLabel =
    density === 'flat'
      ? (view?.workflow ? workflowShortName(view.workflow, locale) : null) ||
        ref?.workflowShortName?.trim() ||
        task?.workflowShortName?.trim() ||
        view?.workflowShortName?.trim() ||
        ref?.taskTitle?.trim() ||
        task?.workflowName?.trim() ||
        view?.workflowName?.trim() ||
        task?.title?.trim() ||
        null
      : null

  // 4. Step mode & lifecycle for localized fallback status (`Waiting for input…` vs `Working…`).
  // Terminal or unstarted steps without a dynamic title fall back to the step name (when distinct
  // from the prefix) or an empty suffix so completed steps never claim "Working…".
  const wfStep = view?.workflow?.steps.find((candidate) => candidate.id === stepId)
  const mode: StepMode = ref?.stepMode ?? step?.mode ?? (wfStep ? stepModeOf(wfStep) : 'auto')
  const isTerminal = step?.state === 'done' || round?.state === 'done' || round?.state === 'stopped'
  const isInactive = step?.state === 'not_reached' || (step?.state === 'waiting' && !round)
  const isWaitingInput =
    !isTerminal &&
    (round?.state === 'person' ||
      (mode === 'input' &&
        (step?.state === 'needs_you' || step?.state === 'running' || step?.state === undefined)))
  const distinctStepName =
    step?.name?.trim() && !prefix.endsWith(step.name.trim()) ? step.name.trim() : ''
  const fallbackStatus = isWaitingInput
    ? waitingInputLabel
    : isTerminal || isInactive
      ? distinctStepName
      : workingLabel

  // 5. Dynamic title (prefer user-locked title, then structured generatedTitle, then non-legacy session title)
  const titleLocked = Boolean(ref?.titleLocked || round?.titleLocked)
  const structuredDynamic =
    ref?.generatedTitle?.trim() ||
    round?.generatedTitle?.trim() ||
    step?.generatedTitle?.trim() ||
    ''
  const rawSummaryTitle = summary?.title?.trim() ?? ''
  const strippedSummaryTitle = stripLeadingPrefixBracket(rawSummaryTitle)
  const inferredStepName = step?.name ?? wfStep?.name ?? prefix.replace(/^\d+\s+/, '')
  const summaryDynamic =
    strippedSummaryTitle &&
    (titleLocked ||
      !isLegacyCompositeTitle(
        strippedSummaryTitle,
        ref?.taskTitle ?? task?.title ?? view?.title,
        inferredStepName,
        prefix,
      ))
      ? strippedSummaryTitle
      : ''

  const dynamicTitle =
    (titleLocked ? summaryDynamic || structuredDynamic : structuredDynamic || summaryDynamic) ||
    null
  const formatted = formatStepTitle({
    prefix,
    dynamicTitle,
    fallbackStatus,
    round: normalizedRound,
    scopeLabel,
  })

  return {
    ...formatted,
    prefix,
    scopeLabel,
    round: normalizedRound,
    hasDynamicTitle: Boolean(dynamicTitle),
    titleLocked,
  }
}
