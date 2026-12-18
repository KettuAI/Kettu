// Pure helpers for WorkflowEditorPage: host-scoped project selection for Run Now and AI rewrite
// (preventing cross-host project leakage and Windows/POSIX path validation failures), and
// validation of `workflows.plan` responses before applying in-place rewrites.

import type { WorkflowPlanResult, WorkflowProblem } from './workflow'
import { canonicalizeWorkflowYaml, type WorkflowAstInspection } from './workflow-ast'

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
