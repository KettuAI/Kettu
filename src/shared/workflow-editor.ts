// Pure helpers for WorkflowEditorPage: host-scoped project selection for Run Now and AI rewrite
// (preventing cross-host project leakage and Windows/POSIX path validation failures),
// validation of `workflows.plan` responses before applying in-place rewrites, load/save
// guards preventing failed or empty `workflows.read` results from overwriting files on disk,
// and revision/snapshot-tracked draft/save state transitions preventing stale saves from
// clearing unsaved state or letting Run Now skip newer edits.

import type { WireWorkflowEntry, WorkflowPlanResult, WorkflowProblem } from './workflow'
import {
  canonicalizeWorkflowYaml,
  defaultWorkflowYaml,
  type WorkflowAstInspection,
} from './workflow-ast'

const HOST_PATH_PREFIX = 'kettu-host:'
const HOST_PATH_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]+)$/
const EMPTY_PROBLEMS: readonly WorkflowProblem[] = []
const EMPTY_IN_FLIGHT_SAVES: readonly WorkflowEditorSaveSnapshot[] = []

export interface WorkflowEditorProjectCandidate {
  readonly path: string
  readonly missing?: boolean
  readonly archivedAt?: number | null
}

export interface SelectedWorkflowEditorProject<
  T extends WorkflowEditorProjectCandidate = WorkflowEditorProjectCandidate,
> {
  /** Matched project record belonging to the workflow's target host. */
  readonly project: T
  /** Renderer-scoped path key (qualified on remote hosts, raw on this computer). */
  readonly qualifiedPath: string
  /** Host-native path with any `kettu-host:<id>:` prefix stripped for RPC requests. */
  readonly hostLocalPath: string
}

export interface WorkflowRunNowTarget {
  /** Renderer-scoped project path on the target host, or null when the host has no active project. */
  readonly projectPath: string | null
  /** Target host ID, or null for this computer. */
  readonly hostId: string | null
}

export type WorkflowAiRewriteOutcome =
  | {
      readonly ok: true
      readonly yaml: string
      readonly summary: string
    }
  | {
      readonly ok: false
      readonly message: string | null
    }

export interface WorkflowAiRewriteSnapshot {
  /** Buffer epoch captured when the AI rewrite started. */
  readonly epoch: number
  /** Canonicalized YAML sent to `workflows.plan`. */
  readonly canonicalYaml: string
}

export type WorkflowAiRewriteApplyDecision =
  | { readonly kind: 'apply'; readonly yaml: string; readonly summary: string }
  | { readonly kind: 'conflict'; readonly yaml: string; readonly summary: string }
  | { readonly kind: 'stale' }

export interface WorkflowEditorReadResponse {
  readonly entry: WireWorkflowEntry
  readonly text: string | null
}

export type WorkflowEditorReadFailureReason = 'empty' | 'error'

export type WorkflowEditorReadOutcome =
  | {
      readonly ok: true
      readonly entry: WireWorkflowEntry
      readonly text: string
    }
  | {
      readonly ok: false
      readonly reason: WorkflowEditorReadFailureReason
      readonly message: string | null
    }

export type WorkflowEditorReadRecord =
  | {
      readonly key: string
      readonly status: 'ready'
    }
  | {
      readonly key: string
      readonly status: 'error'
      readonly reason: WorkflowEditorReadFailureReason
      readonly message: string | null
    }

export type WorkflowEditorLoadState =
  | { readonly kind: 'ready' }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'error'
      readonly reason: WorkflowEditorReadFailureReason
      readonly message: string | null
    }

export type WorkflowEditorSaveGuard =
  { readonly allowed: true; readonly targetId: string | undefined } | { readonly allowed: false }

export interface WorkflowEditorSaveSnapshot {
  /** Monotonically increasing save request ID within the editor session. */
  readonly requestId: number
  /** Buffer epoch captured when the save started; invalidated by re-hydration/read errors. */
  readonly epoch: number
  /** `editRevision` captured when this save request was created. */
  readonly revision: number
  /** Raw YAML text submitted to `workflows.save`. */
  readonly yaml: string
  /** Canonicalized YAML of `yaml` for lossless equivalence comparisons. */
  readonly canonicalYaml: string
  /** Target workflow ID passed to `workflows.save` (`undefined` for new, copy, or plugin saves). */
  readonly targetId: string | undefined
  /** Whether this save was triggered as Save as Copy. */
  readonly asCopy: boolean
}

export interface WorkflowEditorDraftState {
  /** Monotonic buffer epoch incremented on hydrate/reset so pre-load saves are ignored. */
  readonly epoch: number
  /** Current YAML text in the editor. */
  readonly yaml: string
  /** Canonicalized form of `yaml`. */
  readonly canonicalYaml: string
  /** Last confirmed saved/loaded baseline YAML text. */
  readonly savedYaml: string
  /** Canonicalized form of `savedYaml`. */
  readonly savedCanonicalYaml: string
  /** Monotonically increasing revision bumped on every edit to `yaml`. */
  readonly editRevision: number
  /** `editRevision` of the latest applied save/load baseline. */
  readonly savedRevision: number
  /** Next save request ID to allocate (starts at 1, monotonically increasing). */
  readonly nextSaveRequestId: number
  /** Highest `requestId` whose server save response has already settled and been applied. */
  readonly lastAppliedSaveId: number
  /** Currently in-flight save snapshots. */
  readonly inFlightSaves: readonly WorkflowEditorSaveSnapshot[]
  /** Latest known persisted workflow entry, or null for an unsaved new workflow / read failure. */
  readonly entry: WireWorkflowEntry | null
  /** Server-reported validation problems matching the current draft. */
  readonly serverProblems: readonly WorkflowProblem[]
}

export type BeginWorkflowEditorSaveResult =
  | {
      readonly allowed: true
      readonly state: WorkflowEditorDraftState
      readonly snapshot: WorkflowEditorSaveSnapshot
    }
  | {
      readonly allowed: false
      readonly state: WorkflowEditorDraftState
    }

export interface SettleWorkflowEditorSaveResult {
  readonly state: WorkflowEditorDraftState
  /** Whether this response was accepted (false if stale epoch or superseded by a newer save). */
  readonly applied: boolean
  /** Whether the save succeeded cleanly without server validation problems (and was applied). */
  readonly saved: boolean
  /** Whether unsaved edits still exist relative to the latest saved baseline after settling. */
  readonly stillDirty: boolean
  /** Whether the editor should navigate to the saved entry ID (only when clean and route ID changed). */
  readonly shouldNavigateToEntry: boolean
}

export type WorkflowEditorRunNowAction =
  | { readonly kind: 'blocked' }
  | { readonly kind: 'save-and-run' }
  | { readonly kind: 'run'; readonly entry: WireWorkflowEntry }

function parseWorkflowProjectPath(
  path: string,
): { readonly hostId: string | null; readonly hostLocalPath: string } | null {
  if (path.trim().length === 0) return null
  if (path.startsWith(HOST_PATH_PREFIX)) {
    const match = HOST_PATH_QUALIFIED.exec(path)
    if (!match) return null
    const hostId = match[1]!
    const hostLocalPath = match[2]!
    if (hostLocalPath.trim().length === 0) return null
    return { hostId, hostLocalPath }
  }
  return { hostId: null, hostLocalPath: path }
}

/**
 * Picks the first active, non-missing project owned strictly by `hostId` (`null` for this
 * computer, or the 32-hex remote host ID). Malformed `kettu-host:` entries never match either
 * local or remote hosts.
 */
export function selectWorkflowEditorProject<T extends WorkflowEditorProjectCandidate>(
  projects: readonly T[],
  hostId: string | null,
): SelectedWorkflowEditorProject<T> | null {
  for (const project of projects) {
    if (project.missing || project.archivedAt != null) continue
    const parsed = parseWorkflowProjectPath(project.path)
    if (!parsed || parsed.hostId !== hostId) continue
    return {
      project,
      qualifiedPath: project.path,
      hostLocalPath: parsed.hostLocalPath,
    }
  }
  return null
}

/**
 * Resolves the project and host arguments passed to `openNewSession` from the workflow editor's
 * Run Now action, keeping the workflow's target `hostId` even when that host has no projects.
 */
export function resolveWorkflowRunNowTarget(
  projects: readonly WorkflowEditorProjectCandidate[],
  hostId: string | null,
): WorkflowRunNowTarget {
  const selected = selectWorkflowEditorProject(projects, hostId)
  return {
    projectPath: selected?.qualifiedPath ?? null,
    hostId,
  }
}

/**
 * Resolves the optional host-local `projectPath` sent to `workflows.plan` during in-place AI
 * rewrite: returns the stripped host-native path for the first eligible project on `hostId`, or
 * `undefined` when `hostId` has no eligible project so paths from other hosts/OSes never leak.
 */
export function resolveWorkflowAiPlanProjectPath(
  projects: readonly WorkflowEditorProjectCandidate[],
  hostId: string | null,
): string | undefined {
  return selectWorkflowEditorProject(projects, hostId)?.hostLocalPath
}

/**
 * Validates a `workflows.plan` response before applying an in-place rewrite in the editor.
 * Rejects empty/whitespace YAML, null parsed workflows, or any reported validation problems so
 * invalid planner output never overwrites or wipes the user's current workflow draft.
 */
export function resolveWorkflowAiRewrite(
  result: Pick<WorkflowPlanResult, 'yaml' | 'workflow' | 'summary' | 'problems'>,
): WorkflowAiRewriteOutcome {
  const problems = Array.isArray(result.problems) ? result.problems : []
  const yaml = typeof result.yaml === 'string' ? result.yaml : ''
  if (!result.workflow || problems.length > 0 || yaml.trim().length === 0) {
    const firstMessage = problems.find((p) => p.message.trim().length > 0)?.message.trim() ?? null
    return { ok: false, message: firstMessage }
  }
  return {
    ok: true,
    yaml,
    summary: typeof result.summary === 'string' ? result.summary.trim() : '',
  }
}

/**
 * Decides whether a validated `workflows.plan` rewrite can replace the current buffer directly or
 * must leave the user's concurrent edits untouched until they choose to apply the AI result.
 */
export function resolveWorkflowAiRewriteApplication(
  state: Pick<WorkflowEditorDraftState, 'epoch' | 'canonicalYaml'>,
  loadState: WorkflowEditorLoadState,
  snapshot: WorkflowAiRewriteSnapshot,
  outcome: Extract<WorkflowAiRewriteOutcome, { readonly ok: true }>,
  hasPendingLocalEdits = false,
): WorkflowAiRewriteApplyDecision {
  if (!isWorkflowEditorReady(loadState) || state.epoch !== snapshot.epoch) {
    return { kind: 'stale' }
  }
  if (hasPendingLocalEdits || state.canonicalYaml !== snapshot.canonicalYaml) {
    return { kind: 'conflict', yaml: outcome.yaml, summary: outcome.summary }
  }
  return { kind: 'apply', yaml: outcome.yaml, summary: outcome.summary }
}

/**
 * Normalizes a workflow YAML draft via the lossless AST serializer (with LF fallback on syntax
 * errors) so reverting visual or YAML edits back to the loaded values clears dirty state.
 */
export function normalizeWorkflowDraftYaml(text: string): string {
  return canonicalizeWorkflowYaml(text)
}

/** Whether a workflow YAML draft differs from its loaded/saved baseline after line-ending normalization. */
export function isWorkflowDraftDirty(currentYaml: string, baselineYaml: string): boolean {
  return normalizeWorkflowDraftYaml(currentYaml) !== normalizeWorkflowDraftYaml(baselineYaml)
}

/**
 * Combines client AST validation problems with host-reported problems without double-counting
 * equivalent issues on the same field path (for example when client and host report the same
 * empty-steps or missing-field problem with different wording). Distinct server-only problems
 * on other paths are preserved.
 */
export function mergeWorkflowProblems(
  localProblems: readonly WorkflowProblem[],
  serverProblems: readonly WorkflowProblem[],
): readonly WorkflowProblem[] {
  if (serverProblems.length === 0) return localProblems
  if (localProblems.length === 0) return serverProblems
  const localPaths = new Set<string>()
  const seenExact = new Set<string>()
  for (const problem of localProblems) {
    const at = problem.at.trim()
    if (at) localPaths.add(at)
    seenExact.add(`${at}\0${problem.message.trim()}`)
  }
  const merged: WorkflowProblem[] = [...localProblems]
  for (const problem of serverProblems) {
    const at = problem.at.trim()
    const key = `${at}\0${problem.message.trim()}`
    if (seenExact.has(key)) continue
    if (at && localPaths.has(at)) continue
    seenExact.add(key)
    merged.push(problem)
  }
  return merged
}

/**
 * Resolves the blocking YAML validation reason shown in the shared unsaved-changes prompt
 * (disabling Save while keeping all three buttons visible).
 */
export function resolveWorkflowValidationError(
  inspection: Pick<WorkflowAstInspection, 'syntaxError' | 'view'>,
  serverProblems: readonly WorkflowProblem[] = [],
): string | null {
  const syntaxError = inspection.syntaxError?.trim()
  if (syntaxError) return syntaxError
  const firstProblem = inspection.view?.problems[0] ?? serverProblems[0] ?? null
  if (!firstProblem) return null
  const at = firstProblem.at.trim()
  const message = firstProblem.message.trim()
  if (!message) return null
  return at && at !== 'yaml' ? `${at}: ${message}` : message
}

/**
 * Returns the starter YAML for a new workflow (`workflowId === null`) or an empty buffer for an
 * existing workflow so the default template never populates state before `workflows.read` succeeds.
 */
export function resolveWorkflowEditorInitialYaml(
  workflowId: string | null,
  defaultYaml: () => string = defaultWorkflowYaml,
): string {
  return workflowId === null ? defaultYaml() : ''
}

/**
 * Validates a `workflows.read` response before hydrating an existing workflow into the editor.
 * Rejects null, empty, or whitespace-only text so the editor stays in a read-failure state
 * instead of falling back to the default template and overwriting the existing file on disk.
 */
export function resolveWorkflowEditorRead(
  result: WorkflowEditorReadResponse,
): WorkflowEditorReadOutcome {
  if (typeof result.text === 'string' && result.text.trim().length > 0) {
    return {
      ok: true,
      entry: result.entry,
      text: result.text,
    }
  }
  const problems = Array.isArray(result.entry?.problems) ? result.entry.problems : []
  const firstMessage = problems.find((p) => p.message.trim().length > 0)?.message.trim() ?? null
  return {
    ok: false,
    reason: 'empty',
    message: firstMessage,
  }
}

/** Normalizes a rejected `workflows.read` failure message into a read-error outcome. */
export function resolveWorkflowEditorReadError(
  message: string | null | undefined,
): Extract<WorkflowEditorReadOutcome, { readonly ok: false }> {
  const trimmed = typeof message === 'string' ? message.trim() : ''
  return {
    ok: false,
    reason: 'error',
    message: trimmed.length > 0 ? trimmed : null,
  }
}

/**
 * Derives the editor's load state for `loadKey` (`null` for a new workflow, or
 * `<hostId>:<workflowId>` for an existing workflow). Existing workflows never enter `ready`
 * unless a matching read record succeeded with non-empty YAML text.
 */
export function resolveWorkflowEditorLoadState(
  loadKey: string | null,
  record: WorkflowEditorReadRecord | null,
): WorkflowEditorLoadState {
  if (loadKey === null) return { kind: 'ready' }
  if (!record || record.key !== loadKey) return { kind: 'loading' }
  if (record.status === 'ready') return { kind: 'ready' }
  return {
    kind: 'error',
    reason: record.reason,
    message: record.message,
  }
}

/** Whether the editor has an editable workflow buffer (brand-new or successfully loaded). */
export function isWorkflowEditorReady(loadState: WorkflowEditorLoadState): boolean {
  return loadState.kind === 'ready'
}

/**
 * Resolves the target workflow ID for `workflows.save`, or blocks saving (`allowed: false`) while
 * an existing workflow is still loading or failed to read.
 */
export function resolveWorkflowEditorSaveGuard(params: {
  readonly loadState: WorkflowEditorLoadState
  readonly workflowId: string | null
  readonly entryId: string | null
  readonly isPlugin: boolean
  readonly asCopy: boolean
}): WorkflowEditorSaveGuard {
  if (!isWorkflowEditorReady(params.loadState)) {
    return { allowed: false }
  }
  const targetId =
    params.isPlugin || params.asCopy
      ? undefined
      : (params.entryId ?? params.workflowId ?? undefined)
  return { allowed: true, targetId }
}

/**
 * Whether the editor has unsaved changes. Loading and failed-read states are never dirty so
 * navigating away never prompts to save an unloaded or unreadable workflow.
 */
export function isWorkflowEditorDirty(
  loadState: WorkflowEditorLoadState,
  currentYaml: string,
  baselineYaml: string,
): boolean {
  return isWorkflowEditorReady(loadState) && isWorkflowDraftDirty(currentYaml, baselineYaml)
}

/** Creates the initial revision-tracked draft state for a new or loading workflow editor. */
export function createWorkflowEditorDraftState(
  workflowId: string | null,
  defaultYaml: () => string = defaultWorkflowYaml,
): WorkflowEditorDraftState {
  const initialYaml = resolveWorkflowEditorInitialYaml(workflowId, defaultYaml)
  const canonicalYaml = normalizeWorkflowDraftYaml(initialYaml)
  return {
    epoch: 0,
    yaml: initialYaml,
    canonicalYaml,
    savedYaml: initialYaml,
    savedCanonicalYaml: canonicalYaml,
    editRevision: 0,
    savedRevision: 0,
    nextSaveRequestId: 1,
    lastAppliedSaveId: 0,
    inFlightSaves: EMPTY_IN_FLIGHT_SAVES,
    entry: null,
    serverProblems: EMPTY_PROBLEMS,
  }
}

/**
 * Hydrates the draft state from a `workflows.read` outcome (either real disk YAML or a
 * cleared read-error buffer), bumping `epoch` so any pre-load in-flight save is ignored.
 */
export function hydrateWorkflowEditorDraft(
  state: WorkflowEditorDraftState,
  outcome: WorkflowEditorReadOutcome,
): WorkflowEditorDraftState {
  const nextEpoch = state.epoch + 1
  if (!outcome.ok) {
    return {
      epoch: nextEpoch,
      yaml: '',
      canonicalYaml: '',
      savedYaml: '',
      savedCanonicalYaml: '',
      editRevision: 0,
      savedRevision: 0,
      nextSaveRequestId: state.nextSaveRequestId,
      lastAppliedSaveId: 0,
      inFlightSaves: EMPTY_IN_FLIGHT_SAVES,
      entry: null,
      serverProblems: EMPTY_PROBLEMS,
    }
  }
  const canonicalYaml = normalizeWorkflowDraftYaml(outcome.text)
  return {
    epoch: nextEpoch,
    yaml: outcome.text,
    canonicalYaml,
    savedYaml: outcome.text,
    savedCanonicalYaml: canonicalYaml,
    editRevision: 0,
    savedRevision: 0,
    nextSaveRequestId: state.nextSaveRequestId,
    lastAppliedSaveId: 0,
    inFlightSaves: EMPTY_IN_FLIGHT_SAVES,
    entry: outcome.entry,
    serverProblems:
      outcome.entry.problems.length > 0 ? [...outcome.entry.problems] : EMPTY_PROBLEMS,
  }
}

/**
 * Applies a user edit (or undo/redo) to the draft state when the editor is ready, bumping
 * `editRevision` monotonically and clearing stale server problems.
 */
export function editWorkflowEditorDraft(
  state: WorkflowEditorDraftState,
  loadState: WorkflowEditorLoadState,
  nextYaml: string,
): WorkflowEditorDraftState {
  if (!isWorkflowEditorReady(loadState)) return state
  if (nextYaml === state.yaml) {
    return state.serverProblems.length === 0 ? state : { ...state, serverProblems: EMPTY_PROBLEMS }
  }
  return {
    ...state,
    yaml: nextYaml,
    canonicalYaml: normalizeWorkflowDraftYaml(nextYaml),
    editRevision: state.editRevision + 1,
    serverProblems: EMPTY_PROBLEMS,
  }
}

/**
 * Whether the draft currently differs from its latest confirmed saved/loaded baseline.
 * Never dirty while loading or after a read failure.
 */
export function isWorkflowEditorDraftDirty(
  state: WorkflowEditorDraftState,
  loadState: WorkflowEditorLoadState,
): boolean {
  return isWorkflowEditorReady(loadState) && state.canonicalYaml !== state.savedCanonicalYaml
}

/** Whether Save & Approve is needed (dirty draft or not yet approved on disk). */
export function needsWorkflowEditorSave(
  state: WorkflowEditorDraftState,
  loadState: WorkflowEditorLoadState,
): boolean {
  return (
    isWorkflowEditorReady(loadState) &&
    (isWorkflowEditorDraftDirty(state, loadState) || state.entry?.approval !== 'approved')
  )
}

/**
 * Captures a save request snapshot (monotonic request ID, epoch, edit revision, and YAML)
 * after verifying the `#7689` read-failure overwrite guard.
 */
export function beginWorkflowEditorSave(
  state: WorkflowEditorDraftState,
  params: {
    readonly loadState: WorkflowEditorLoadState
    readonly workflowId: string | null
    readonly asCopy: boolean
  },
): BeginWorkflowEditorSaveResult {
  const isPlugin = state.entry?.origin?.kind === 'plugin'
  const guard = resolveWorkflowEditorSaveGuard({
    loadState: params.loadState,
    workflowId: params.workflowId,
    entryId: state.entry?.id ?? null,
    isPlugin,
    asCopy: params.asCopy,
  })
  if (!guard.allowed) {
    return { allowed: false, state }
  }
  const snapshot: WorkflowEditorSaveSnapshot = {
    requestId: state.nextSaveRequestId,
    epoch: state.epoch,
    revision: state.editRevision,
    yaml: state.yaml,
    canonicalYaml: state.canonicalYaml,
    targetId: guard.targetId,
    asCopy: params.asCopy,
  }
  return {
    allowed: true,
    snapshot,
    state: {
      ...state,
      nextSaveRequestId: state.nextSaveRequestId + 1,
      inFlightSaves: [...state.inFlightSaves, snapshot],
    },
  }
}

/**
 * Applies a settled `workflows.save` response against its captured snapshot.
 *
 * - Responses from a stale buffer epoch or superseded by a newer settled save (`requestId <=
 *   lastAppliedSaveId`) are ignored so out-of-order replies never roll back the saved baseline.
 * - Clean saves advance `savedYaml` / `savedCanonicalYaml` / `savedRevision` to the snapshot;
 *   `stillDirty` remains `true` whenever edits made during the save still differ from the saved
 *   snapshot, and automatically converges to `false` if the user edited away and reverted back
 *   to the exact saved content.
 * - Server validation problems are only attached when the current draft still matches the saved
 *   snapshot, so stale problems never block a newer valid draft.
 */
export function settleWorkflowEditorSave(
  state: WorkflowEditorDraftState,
  params: {
    readonly loadState: WorkflowEditorLoadState
    readonly snapshot: WorkflowEditorSaveSnapshot
    readonly workflowId: string | null
    readonly entry: WireWorkflowEntry
    readonly problems: readonly WorkflowProblem[]
    readonly navigateOnIdChange?: boolean
    /** Actual text written when host-compatibility stripping adjusted the saved YAML. */
    readonly savedText?: string
  },
): SettleWorkflowEditorSaveResult {
  const { loadState, snapshot, workflowId, entry, problems, savedText } = params
  const remainingInFlight = state.inFlightSaves.filter((s) => s.requestId !== snapshot.requestId)
  const isStale =
    snapshot.epoch !== state.epoch ||
    !isWorkflowEditorReady(loadState) ||
    snapshot.requestId <= state.lastAppliedSaveId
  if (isStale) {
    const nextState: WorkflowEditorDraftState =
      remainingInFlight.length === state.inFlightSaves.length
        ? state
        : { ...state, inFlightSaves: remainingInFlight }
    return {
      state: nextState,
      applied: false,
      saved: false,
      stillDirty: isWorkflowEditorDraftDirty(nextState, loadState),
      shouldNavigateToEntry: false,
    }
  }

  const matchesCurrentDraft = state.canonicalYaml === snapshot.canonicalYaml
  if (problems.length > 0) {
    const nextState: WorkflowEditorDraftState = {
      ...state,
      inFlightSaves: remainingInFlight,
      lastAppliedSaveId: snapshot.requestId,
      entry,
      serverProblems: matchesCurrentDraft ? [...problems] : state.serverProblems,
    }
    return {
      state: nextState,
      applied: true,
      saved: false,
      stillDirty: isWorkflowEditorDraftDirty(nextState, loadState),
      shouldNavigateToEntry: false,
    }
  }

  const persistedYaml = savedText ?? snapshot.yaml
  const persistedCanonical =
    savedText !== undefined ? canonicalizeWorkflowYaml(savedText) : snapshot.canonicalYaml
  const nextState: WorkflowEditorDraftState = {
    ...state,
    ...(savedText !== undefined && matchesCurrentDraft
      ? { yaml: persistedYaml, canonicalYaml: persistedCanonical }
      : {}),
    savedYaml: persistedYaml,
    savedCanonicalYaml: persistedCanonical,
    savedRevision: snapshot.revision,
    lastAppliedSaveId: snapshot.requestId,
    inFlightSaves: remainingInFlight.length > 0 ? remainingInFlight : EMPTY_IN_FLIGHT_SAVES,
    entry,
    serverProblems: matchesCurrentDraft ? EMPTY_PROBLEMS : state.serverProblems,
  }
  const stillDirty = isWorkflowEditorDraftDirty(nextState, loadState)
  const shouldNavigateToEntry =
    (params.navigateOnIdChange ?? true) &&
    !stillDirty &&
    remainingInFlight.length === 0 &&
    workflowId !== entry.id
  return {
    state: nextState,
    applied: true,
    saved: true,
    stillDirty,
    shouldNavigateToEntry,
  }
}

/** Cleans up an in-flight save snapshot after a rejected/failed `workflows.save` call. */
export function failWorkflowEditorSave(
  state: WorkflowEditorDraftState,
  snapshot: WorkflowEditorSaveSnapshot,
): { readonly state: WorkflowEditorDraftState; readonly isCurrentEpoch: boolean } {
  const isCurrentEpoch = snapshot.epoch === state.epoch
  if (!isCurrentEpoch) {
    return { state, isCurrentEpoch: false }
  }
  const remainingInFlight = state.inFlightSaves.filter((s) => s.requestId !== snapshot.requestId)
  return {
    state:
      remainingInFlight.length === state.inFlightSaves.length
        ? state
        : {
            ...state,
            inFlightSaves: remainingInFlight.length > 0 ? remainingInFlight : EMPTY_IN_FLIGHT_SAVES,
          },
    isCurrentEpoch: true,
  }
}

/**
 * Determines whether Run Now is blocked (not ready), must save & approve the current draft
 * first (unsaved edits, in-flight saves, or unapproved entry), or can launch the approved
 * library entry immediately.
 */
export function resolveWorkflowEditorRunNow(
  state: WorkflowEditorDraftState,
  loadState: WorkflowEditorLoadState,
): WorkflowEditorRunNowAction {
  if (!isWorkflowEditorReady(loadState)) {
    return { kind: 'blocked' }
  }
  if (
    state.inFlightSaves.length > 0 ||
    isWorkflowEditorDraftDirty(state, loadState) ||
    !state.entry ||
    state.entry.approval !== 'approved'
  ) {
    return { kind: 'save-and-run' }
  }
  return { kind: 'run', entry: state.entry }
}

/** What a text field holds while it is typed in, and the step or branch it was typed for. */
export interface TypedText {
  owner: string
  text: string
}

/**
 * The text a field shows: as typed, spaces at the ends included, while the document stores the
 * same text without them. Anything else that changed the document, or another owner, shows what
 * is stored.
 */
export function shownFieldText(typed: TypedText | null, owner: string, stored: string): string {
  if (!typed || typed.owner !== owner) return stored
  const clean = (text: string) => text.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim()
  return clean(typed.text) === clean(stored) ? typed.text : stored
}
