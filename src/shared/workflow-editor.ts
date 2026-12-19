// Pure helpers for WorkflowEditorPage: host-scoped project selection for Run Now and AI rewrite
// (preventing cross-host project leakage and Windows/POSIX path validation failures),
// validation of `workflows.plan` responses before applying in-place rewrites, and load/save
// guards preventing failed or empty `workflows.read` results from overwriting files on disk.

import type { WireWorkflowEntry, WorkflowPlanResult, WorkflowProblem } from './workflow'
import {
  canonicalizeWorkflowYaml,
  defaultWorkflowYaml,
  type WorkflowAstInspection,
} from './workflow-ast'

const HOST_PATH_PREFIX = 'kettu-host:'
const HOST_PATH_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]+)$/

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
