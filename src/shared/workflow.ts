// Workflows and the tasks that run through them: a workflow is a flowchart of steps, a task runs one
// requirement through it, each agent step in a session of its own. Shared by the agent host and
// its clients.

import type { ContinuePausedInfo, SessionPinScope } from './agent-host'
import type { WorktreeHold, WorktreeInspection, WorktreeSavedCommits } from './git'
import { HARNESS_IDS, harnessOf, isAgentId } from './agents'
import { pickLocalized } from './listing-locale'
import type { CatalogServer, SkillSource } from './marketplace'
import {
  isWorkflowPermissionMode,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
} from './permission-modes'
import { hostIsSince } from './project-menu'
import type { AgentId, HarnessId } from './thread'

/** How a step names an MCP server, a skill or a role. */
export const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export const WORKFLOW_FORMAT_V1 = 1
export const WORKFLOW_FORMAT_V2 = 2
export const WORKFLOW_FORMAT = WORKFLOW_FORMAT_V2
export const SUPPORTED_WORKFLOW_FORMATS = [WORKFLOW_FORMAT_V1, WORKFLOW_FORMAT_V2] as const
export type WorkflowFormat = (typeof SUPPORTED_WORKFLOW_FORMATS)[number]
export const WORKFLOW_FILE_BYTES = 256 * 1024
export const MAX_WORKFLOW_STEPS = 30
export const MAX_OUTCOMES = 8
export const MAX_TOOLS = 20
export const DEFAULT_SEND_BACK_LIMIT = 3
export const MAX_SEND_BACK_LIMIT = 20
export const WORKFLOW_SHORT_NAME_CHARS = 32
export const STEP_PREFIX_CHARS = 32
export const STEP_INPUT_PLACEHOLDER_CHARS = 240
export const STEP_INPUT_CHOICE_CHARS = 80
export const MAX_STEP_INPUT_CHOICES = 12
export const MAX_STEP_INPUT_ATTACHMENTS = 10
export const STEP_INPUT_ATTACHMENT_NAME_CHARS = 255
export const STEP_INPUT_ATTACHMENT_PATH_CHARS = 1_024
export const STEP_INPUT_ATTACHMENT_DATA_CHARS = 512 * 1024
/** Upper bound for optional global max_rounds circuit breaker in workflow definitions / start options. */
export const MAX_WORKFLOW_ROUNDS = 500
/** Upper bound for optional global max_duration_minutes circuit breaker (7 days). */
export const MAX_WORKFLOW_DURATION_MINUTES = 10_080
/** Default incremental rounds granted when resuming from a global round circuit breaker. */
export const DEFAULT_EXTEND_ROUNDS = 5
/** Default incremental minutes granted when resuming from a global duration circuit breaker. */
export const DEFAULT_EXTEND_DURATION_MINUTES = 30
/** Step sessions working at once in one task by default, so one task never holds every free session. */
export const MAX_TASK_STEPS = 3
/** Upper bound for optional per-task `limits.parallel` in workflow definitions. */
export const MAX_WORKFLOW_PARALLEL = 12
/** First Kettu version whose workflow parser accepts `limits.parallel`. */
export const WORKFLOW_PARALLEL_SINCE = '0.1.109'
/** Step sessions working at once across every task of the host, as the user may set it. */
export const WORKING_STEP_LIMITS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const
export type WorkingStepLimit = (typeof WORKING_STEP_LIMITS)[number]
export const DEFAULT_WORKING_STEPS: WorkingStepLimit = 6

/** Whether a host reporting `version` accepts `limits.parallel` in workflow YAML. */
export function hostSupportsWorkflowParallel(version: string | null | undefined): boolean {
  return hostIsSince(version, WORKFLOW_PARALLEL_SINCE)
}

/** Effective concurrent step cap for one task: workflow `limits.parallel` (default 3) capped by host limit. */
export function effectiveTaskParallelLimit(
  workflow: Pick<Workflow, 'parallel'>,
  globalLimit: number,
): number {
  return Math.min(workflow.parallel ?? MAX_TASK_STEPS, globalLimit)
}

/** Minimum Kettu version required by `workflow`'s `limits.parallel`, or null when not set. */
export function workflowParallelMinKettuVersion(
  workflow: Pick<Workflow, 'parallel'> | null | undefined,
): string | null {
  return workflow?.parallel !== undefined ? WORKFLOW_PARALLEL_SINCE : null
}

/** Every harness Kettu supports can run workflow steps. */
export const WORKFLOW_STEP_HARNESSES: readonly HarnessId[] = HARNESS_IDS.filter(
  (id) => id !== 'external',
)

/** Whether an agent's harness can execute workflow steps. */
export function canRunWorkflowSteps(agentId: AgentId): boolean {
  return WORKFLOW_STEP_HARNESSES.includes(harnessOf(agentId))
}

/** 用户给自定义/中转模型标注的能力档位，供 Auto 选模型模式参考。 */
export const CUSTOM_MODEL_TIERS = ['fast', 'balanced', 'strong'] as const
export type CustomModelTier = (typeof CUSTOM_MODEL_TIERS)[number]

/**
 * Host-level default agent strategy for workflow steps without an explicit pin or role:
 * - `session`: follow the originating session or New session tray's agent, model and reasoning effort (default).
 * - `pinned`: always run unpinned steps with one dedicated agent, model (including custom model IDs) and optional effort.
 * - `auto`: let the preceding agent pick from the allowed Auto agent list.
 */
export type WorkflowDefaultStepAgent =
  | { mode: 'auto' }
  | { mode: 'session' }
  | { mode: 'pinned'; agentId: AgentId; model: string; effort?: string | null }

export const DEFAULT_WORKFLOW_STEP_AGENT: WorkflowDefaultStepAgent = { mode: 'session' }

/** Maximum number of `(Agent, Model)` pairs kept in an Auto candidate pool. */
export const MAX_AUTO_MODEL_POOL = 64
export const AUTO_MODEL_ID_CHARS = 200

/** One `(Agent, Model)` candidate pair permitted during Auto selection. */
export interface AutoModelCandidate {
  agentId: AgentId
  model: string
}

/** Where a task's effective Auto candidate pool came from. */
export type AutoPoolSource = 'settings' | 'override'

/**
 * Per-task step model policy (collapsed to 2 layers: task default `follow` | `auto` + per-step overrides):
 * - `follow`: follow the originating session / New session tray Agent, model and effort (default);
 *   optional `pick` pins a specific baseline when overriding the tray selection.
 * - `auto`: dynamic per-step selection; `pool` optionally overrides the host default candidate pool
 *   (`undefined` inherits settings, `null` explicitly lifts any pool restriction for this task,
 *   and an array strictly locks Auto to those `(agentId, model)` pairs).
 * - `locked`: legacy alias preserved for older persisted tasks and older clients; behaves like `follow` with an explicit `pick`.
 */
export type TaskStepModelPolicy =
  | { mode: 'follow'; pick?: StepPick | null }
  | {
      mode: 'auto'
      pool?: AutoModelCandidate[] | null
      poolSource?: AutoPoolSource
    }
  | { mode: 'locked'; pick: StepPick }
export const WORKFLOW_NAME_CHARS = 80
export const WORKFLOW_DESCRIPTION_CHARS = 2_000
export const STEP_PROMPT_CHARS = 20_000
export const STEP_HINT_CHARS = 500
/** 跨机步骤声明目标主机名称/别名/ID 的最大长度。 */
export const STEP_HOST_CHARS = 120
/** 跨机步骤声明远端项目路径或名称的最大长度。 */
export const STEP_PROJECT_CHARS = 500
export const WORKFLOW_ID_CHARS = 64
export const TASK_TEXT_CHARS = 100_000
export const TASK_TITLE_CHARS = 120
export const TASK_NOTE_CHARS = 8_000
export const STEP_SPEED_CHARS = 60
export const REPORT_NOTE_CHARS = 8_000
export const PICK_REASON_CHARS = 300
/** A task's notes, kept whole for the steps that come after them. */
export const MAX_TASK_NOTES = 50

export const PACES = ['quick', 'balanced', 'thorough'] as const
/** How fast or careful a task should be; handed to every agent that picks, nothing more. */
export type Pace = (typeof PACES)[number]

export const STEP_MODES = ['auto', 'input', 'collab', 'review'] as const
/** Execution mode for a workflow step (`format: 2`), unifying legacy `by`, `you_review`, and `interactive`. */
export type StepMode = (typeof STEP_MODES)[number]

export const STEP_OUTPUTS = ['note', 'document'] as const
/** Expected output artifact type for a workflow step (`format: 2`). */
export type StepOutput = (typeof STEP_OUTPUTS)[number]

/**
 * Optional step-level permission ceiling declared in workflow YAML (`options.permission`).
 * Intentionally excludes `'full-access'`: workflow files may narrow a step below the task
 * permission policy, never widen or escalate privileges.
 */
export const STEP_PERMISSION_CAPS = ['read-only', 'ask', 'accept-edits', 'auto'] as const
export type StepPermissionCap = (typeof STEP_PERMISSION_CAPS)[number]
export const MAX_STEP_ALLOWED_PATHS = 20
export const STEP_ALLOWED_PATH_CHARS = 260
/** Entries one check of a step's files takes: its own and those of steps in the same folder. */
export const MAX_CHECKED_STEP_PATHS = 200
/** Files listed of those a step changed outside its `allowed_paths`; the rest are counted. */
export const MAX_OUTSIDE_LISTED = 50

/** Optional input widget configuration for a `mode: 'input'` step. */
export interface StepInputConfig {
  placeholder?: string
  allowAttachments?: boolean
  required?: boolean
  choices?: string[]
}

/** One attachment (image or file reference) submitted with a user trigger or retrigger action. */
export interface StepInputAttachment {
  kind: 'image' | 'file'
  name: string
  /** Optional local file path on the host. */
  path?: string
  mimeType?: string
  /** Optional inline image data URL preview (bounded size). */
  dataUrl?: string
  /** Optional host attachment id uploaded via `attachments.add`. */
  attachmentId?: string
}

/** Structured user input captured when triggering an `input` step or retriggering a node. */
export interface StepUserInput {
  text: string | null
  choice?: string | null
  attachments?: StepInputAttachment[]
  at: number
}

export type StepBy = 'agent' | 'you'
/** What a step must hand in: a document artifact, a conclusion among its outcomes, or a note. */
export type HandIn = 'document' | 'outcome' | 'note'
export type TaskEnd = 'done' | 'dropped'

/** One arrow of a step: where an outcome goes, to steps or to the task's end. */
export interface WorkflowOutcome {
  name: string
  /** The steps it starts, several at once for parallel work; empty when it ends the task. */
  to: string[]
  end: TaskEnd | null
  /** This arrow's own send-back limit, when it points back; the workflow's otherwise. */
  limit: number | null
}

/** The MCP servers and Skills a step's session is handed, by the names Kettu knows them by. */
export interface StepTools {
  mcp: string[]
  skills: string[]
}

export interface WorkflowStep {
  id: string
  name: string
  /** Optional immutable node title prefix (e.g. "02 Design"); omitted falls back to zero-padded index + name. */
  prefix?: string
  /** Canonical v2 step mode (`auto` | `input` | `collab` | `review`); omitted on pre-v2 stored records. */
  mode?: StepMode
  /** Canonical v2 output kind (`note` | `document`); omitted on pre-v2 stored records. */
  output?: StepOutput
  /** What to do; on a `mode: 'input'` / person's step, the guidance shown to the user. */
  prompt: string
  /** Optional input widget settings for `mode: 'input'` steps. */
  input?: StepInputConfig
  by: StepBy
  handIn: HandIn
  outcomes: WorkflowOutcome[]
  /** The person approves what it hands in before its arrow is followed. */
  youReview: boolean
  /** Optional: whether this step supports multi-turn user collaboration before completing (`mode: 'collab'`). */
  interactive?: boolean
  /** Free text for whoever picks the step's agent (`options.model_hint` in v2, `hint` in v1). */
  hint: string | null
  /** The steps it reviews, whose agent and model it must not share. */
  reviewOf: string[]
  tools: StepTools
  /** A role, by its reference, whose instructions the step's session is given. */
  role?: string
  /** Optional remote host name, alias or host id; omitted or `local` runs locally. */
  host?: string
  /** Optional project path or name on the target host (used only with `host`). */
  project?: string
  /** Optional step-level permission ceiling (`options.permission` in v2); narrows only, never widens. */
  permission?: StepPermissionCap
  /** Optional relative file/folder allowlist (`options.allowed_paths` in v2) constraining edits. */
  allowedPaths?: string[]
}

/** A workflow's text, step names, prefixes and outcome names in another language. */
export interface WorkflowLocale {
  name?: string
  shortName?: string
  description?: string
  when?: string
  steps?: Record<string, string>
  prefixes?: Record<string, string>
  /** By step id, each outcome/branch label in the file to its translation; shown only, never reported. */
  outcomes?: Record<string, Record<string, string>>
}

export interface Workflow {
  format: WorkflowFormat
  name: string
  /** Optional compact prefix used in flat views (Activity, Search, Topbar, Island); falls back to `name`. */
  shortName?: string
  description: string
  when?: string
  /** The Marketplace category it is listed under, such as `dev`. */
  category?: string
  /** Words it is found by in the Marketplace. */
  tags?: string[]
  locales: Record<string, WorkflowLocale>
  sendBackLimit: number
  /** Optional per-task parallel step limit (`limits.parallel`, 1..12); omitted defaults to `MAX_TASK_STEPS` (3). */
  parallel?: number
  /** Optional global circuit breaker: max total step rounds across a task; omitted = unlimited. */
  maxRounds?: number
  /** Optional global circuit breaker: max total active duration in minutes; omitted = unlimited. */
  maxDurationMinutes?: number
  /** In forward order; the first is the start. An arrow to itself or an earlier step sends back. */
  steps: WorkflowStep[]
}

/** Where the validator found a problem: a path such as `steps[2].outcomes[0].to`, and why. */
export interface WorkflowProblem {
  at: string
  message: string
}

// The library.

/** How a workflow came into the user's library. */
export const WORKFLOW_SOURCES = ['github', 'file', 'agent', 'user', 'community', 'plugin'] as const

export type WorkflowSource = (typeof WORKFLOW_SOURCES)[number]

export type WorkflowOrigin =
  | { kind: 'github'; url: string } // the file's page or raw URL as given
  | { kind: 'file'; name: string } // the file name the user picked
  | { kind: 'agent'; sessionId: string; agentId: AgentId }
  // A listing of the Kettu Marketplace and the version installed; `official` when Kettu's own
  // publisher published it.
  | {
      kind: 'community'
      listingId: string
      version: string
      handle: string
      slug: string
      official: boolean
    }
  // A plugin's workflow, by its name in the package; removed with the plugin.
  | { kind: 'plugin'; pluginId: string; name: string; plugin: string }

/**
 * Whether a workflow may start tasks: only while its content is the one the user approved.
 * `changed` was approved, then changed.
 */
export type WorkflowApproval = 'approved' | 'pending' | 'changed'

/** Who does a step: an agent with its model, effort and optional fast mode; null ones leave the agent's own. */
export interface StepPick {
  agentId: AgentId
  model: string | null
  effort: string | null
  /** Optional per-step fast-mode override; omitted or null leaves the agent's own default. */
  fast?: boolean | null
  /**
   * A speed tier `fast` cannot say, such as `ultrafast`. It wins over `fast`, which then holds what
   * a host before 0.1.102 runs the step at, since that host drops this field.
   */
  serviceTier?: string | null
  /** 可选：固定或覆盖该步骤的目标主机名/ID（省略或 null 表示遵循步骤声明或本机）。 */
  host?: string | null
  /** 可选：固定或覆盖该步骤在目标主机上的项目路径或项目名。 */
  project?: string | null
  /** Optional per-step permission mode override; omitted or null inherits the task policy. */
  permissionMode?: WorkflowPermissionMode | null
}

export interface WorkflowEntry {
  id: string
  source: WorkflowSource
  /** Null when the file does not read; `problems` says why. */
  workflow: Workflow | null
  /** The workflow's name, or the file's when it does not read. */
  name: string
  /** Empty for one that can be used; the tools' names are checked against the host's. */
  problems: WorkflowProblem[]
  approval: WorkflowApproval
  /** SHA-256 of the file as read, hex; what an approval names. */
  hash: string
  origin: WorkflowOrigin | null
  /** The file on the host. */
  file: string
  addedAt: number | null
  /** When the current or last approved version was approved; null before approval or on an older record. */
  approvedAt: number | null
  /** When an approved workflow's file changed; null while unchanged or unapproved. */
  changedAt: number | null
  /** Who does each step for every task of this workflow, by step id; Auto for the rest. */
  pins: Record<string, StepPick>
  /** 是否启用（缺省为 true）；关闭后新建会话与 Agent 建议列表自动隐藏该工作流。 */
  enabled?: boolean
  /**
   * Whether the file differs from what its source last wrote. Absent from an older host, and when
   * the host cannot tell.
   */
  edited?: boolean
  /**
   * A newer version that arrived while this one is approved or may hold the user's edits: kept
   * beside it until the user approves it or keeps their own, while tasks keep using an approved
   * file. Absent from an older host.
   */
  pending?: PendingWorkflowVersion | null
  /** The version the user last kept their own file over; `version` is null without a listing. */
  kept?: { version: string | null }
}

/** A new version of a workflow, waiting for the user's approval. */
export interface PendingWorkflowVersion {
  /** SHA-256 of the waiting file, hex; what approving it names. */
  hash: string
  /** The listing's version for one from the Kettu Marketplace; null for other sources. */
  version: string | null
  /** When it arrived. */
  at: number
  /**
   * Whether the user edited the file, so approving this replaces their changes. Absent from an
   * older host, and when the host cannot tell.
   */
  edited?: boolean
  /** The host takes `workflows.keepMine` for it. Absent from an older host. */
  keepable?: boolean
}

/** The waiting version as read, for the approval view to draw beside the approved one. */
export interface PendingWorkflowRead extends PendingWorkflowVersion {
  text: string
  /** Null when it no longer reads. */
  workflow: Workflow | null
  /** What keeps it from being approved, empty when nothing does. Absent from an older host. */
  problems?: WorkflowProblem[]
}

/**
 * What a changed workflow was when the user last approved it, returned when the workflow is read
 * so clients can show what changed, when it was approved and when it changed.
 */
export interface ApprovedWorkflow {
  /** SHA-256 of the approved file as read, hex. */
  hash: string
  /** The approved YAML file; null when the approval predates keeping a copy. */
  text: string | null
  /** The parsed approved workflow; null when `text` is absent or no longer reads. */
  workflow: Workflow | null
  /** When this version was approved; null when the record predates keeping the time. */
  approvedAt: number | null
  /** When the file changed after approval; null while unchanged. */
  changedAt: number | null
}

/**
 * Wire-only: the source and approval a host before v0.1.2 sends for the workflows it shipped with,
 * which start tasks without approval and have no file. No host sends it now; clients still read it
 * so they keep working with such a host.
 */
export const LEGACY_OFFICIAL = 'official'
export type LegacyOfficial = typeof LEGACY_OFFICIAL

/** A workflow entry as a client reads it from a host of any version. */
export interface WireWorkflowEntry extends Omit<
  WorkflowEntry,
  'source' | 'approval' | 'file' | 'approvedAt' | 'changedAt'
> {
  source: WorkflowSource | LegacyOfficial
  approval: WorkflowApproval | LegacyOfficial
  /** Null for a workflow an older host shipped with. */
  file: string | null
  /** Absent from an older host. */
  approvedAt?: number | null
  /** Absent from an older host. */
  changedAt?: number | null
}

/** What an approval answers. */
export type ApprovedWorkflowEntry<T = WorkflowEntry> = T & {
  /**
   * The copy kept of the user's own file the approval replaced, which `workflows.undoApprove`
   * puts back. Absent when nothing of theirs was replaced, and from an older host.
   */
  replacedCopy?: string
}

/**
 * A workflow is usable for a new task: it reads, has no problem, is enabled and is approved, or
 * shipped with an older host.
 */
export function usableWorkflow(
  entry: Pick<WireWorkflowEntry, 'workflow' | 'problems' | 'approval' | 'enabled'>,
): boolean {
  return (
    entry.enabled !== false &&
    entry.workflow !== null &&
    entry.problems.length === 0 &&
    (entry.approval === 'approved' || entry.approval === LEGACY_OFFICIAL)
  )
}

export interface WorkflowSettings {
  /** Agents of ordinary sessions see list_workflows and suggest_workflow. */
  suggest: boolean
  /** Enabled agents and whether Auto may pick them; disabled ones are left out. */
  agents: { agentId: AgentId; allowed: boolean; byDefault: boolean }[]
  /**
   * Persisted default Auto `(Agent, Model)` candidate pool.
   * `null` (or absent from an older host) means unrestricted across allowed agents;
   * an array restricts Auto strictly to those pairs.
   */
  autoModelPool?: AutoModelCandidate[] | null
}

export interface WorkflowSettingsChange {
  suggest?: boolean
  /** By agent; null goes back to the default: subscriptions on, API keys off. */
  autoPick?: Partial<Record<AgentId, boolean | null>>
  /** Sets the persisted default Auto `(Agent, Model)` pool, or `null` to lift the restriction. */
  autoModelPool?: AutoModelCandidate[] | null
}

export type WorkflowAddSource =
  { kind: 'url'; url: string } | { kind: 'file'; name: string; text: string }

/** Parameters for creating or saving a user-authored workflow YAML from the editor. */
export interface WorkflowSaveParams {
  /** Existing workflow id to overwrite; omitted to create a new workflow file. */
  workflowId?: string
  /** Raw `format: 2` (or compatible `format: 1`) YAML text. */
  text: string
  /** Approve the saved revision immediately when parsing succeeds without format errors. */
  approve?: boolean
}

export interface WorkflowSaveResult {
  entry: WireWorkflowEntry
  text: string
  problems: WorkflowProblem[]
}

export interface WorkflowPlanHistoryItem {
  role: 'user' | 'assistant'
  text: string
}

export interface WorkflowPlanPrefs {
  addReview?: boolean
  allowParallel?: boolean
}

export interface WorkflowPlanParams {
  /** Optional client token so an abandoned or superseded planning request can be cancelled. */
  planId?: string
  prompt: string
  currentYaml?: string
  history?: WorkflowPlanHistoryItem[]
  prefs?: WorkflowPlanPrefs
  language?: string
  projectPath?: string
  agentId?: AgentId
}

export interface WorkflowPlanResult {
  yaml: string
  workflow: Workflow | null
  summary: string
  problems: WorkflowProblem[]
}

// Tasks.

export type TaskStatus = 'running' | 'done' | 'dropped' | 'cancelled'

/**
 * A step's state as the progress ring draws it: `done` green, `running` fox orange, `needs_you`
 * amber, `error` red, the rest gray.
 */
export type StepState = 'not_reached' | 'waiting' | 'running' | 'needs_you' | 'error' | 'done'

/** How a round's agent was chosen. */
export type PickedBy =
  | { kind: 'first' } // New session's tray or the suggestion card
  | { kind: 'task_pin' }
  | { kind: 'workflow_pin' }
  | { kind: 'default_session' } // Host default setting: follow the starting session
  | { kind: 'default_pinned' } // Host default setting: pinned agent and model
  | { kind: 'agent'; stepId: string; roundId: string; agentId: AgentId } // the step that handed off
  | { kind: 'previous'; roundId: string } // a step sent back keeps its person
  | { kind: 'person' } // a person's step

/**
 * A round's state: `queued` waits for a free session, `starting` opens its session, `working` until
 * its report, `picking` until it picked who does the next steps, `reviewing` while the person
 * reviews what it handed in, `person` while a person's step waits for its answer, `stuck` while it
 * waits for Retry, `done` once its arrow was followed, `stopped` when a send back, the end or a
 * cancel stopped it.
 */
export type RoundState =
  | 'queued'
  | 'starting'
  | 'working'
  | 'picking'
  | 'reviewing'
  | 'person'
  | 'stuck'
  | 'done'
  | 'stopped'

export { heldByUserForText, isStopIntent } from './workflow-stop-intent'

/** The user holds the step: they stopped it, or spoke into it. It waits until they let it go on. */
export type HeldByUser = 'stopped' | 'talking'

export function isHeldByUser(value: unknown): value is HeldByUser {
  return value === 'stopped' || value === 'talking'
}

/** Normalizes a step or round's `heldByUser` value; unrecognized values are treated as `talking`. */
export function normalizeHeldByUser(value: unknown): HeldByUser | null {
  if (value === undefined || value === null) return null
  return value === 'stopped' ? 'stopped' : 'talking'
}

export type StuckReason =
  | 'send_back_limit' // an arrow back was taken as often as it may be
  | 'no_report' // the session stopped without reporting: after a reminder, non-user cancel, or error
  | 'no_pick' // the session stopped without picking, in the same ways
  | 'picks_refused' // three picks in a row did not hold
  | 'session_gone' // its session was deleted
  | 'start_failed' // its session could not start
  | 'merge_failed' // merging a branch at the end conflicted or failed
  | 'paths_outside' // it changed files outside its `allowed_paths`, which the detail lists

/** What a round was sent back with, shown on top of its session and given to its agent. */
export interface SentBack {
  stepId: string // the step that sent it back, or its own for a review
  roundId: string
  outcome: string | null // null for a review sent back
  note: string | null
  /** The open comments on the document it handed in, for a review sent back. */
  comments: string[]
  by: 'agent' | 'person'
  /** Times this arrow was taken now, and how often it may be. */
  count: number
  limit: number
}

/** Files and links a report may hand over, and how long their text may be. */
export const MAX_STEP_DELIVERABLES = 10
export const DELIVERABLE_TITLE_CHARS = 120
export const DELIVERABLE_DETAIL_CHARS = 160
export const DELIVERABLE_PATH_CHARS = 1_024
export const DELIVERABLE_URL_CHARS = 2_048
/** What a step that waits for the user may ask. */
export const QUESTION_CHARS = 2_000

/**
 * What a step hands over beside its document: a file it made, with its absolute path on the host,
 * or a link to where its work went, such as a store's build page.
 */
export type StepDeliverable =
  | { kind: 'file'; title: string; detail: string | null; path: string }
  | { kind: 'link'; title: string; detail: string | null; url: string }

/**
 * What a task delivered, as its page and the conversation it started from list it: the pull
 * requests of its steps, the latest document of each step, then the files and links they reported.
 */
export type TaskDeliverable =
  | { kind: 'pull_request'; url: string }
  | { kind: 'document'; artifactId: string; version: number; title: string }
  | StepDeliverable

export interface RoundView {
  id: string
  stepId: string
  n: number // the step's round, from 1
  state: RoundState
  by: StepPick | null // null on a person's step
  pickedBy: PickedBy
  reason: string | null // why the picking agent chose it
  sessionId: string | null
  /** 该轮次运行所在的远端主机 ID；本机步骤省略或为 null。 */
  hostId?: string | null
  /** 该轮次运行所在的远端主机名称；本机步骤省略或为 null。 */
  hostName?: string | null
  /** 该轮次在远端主机上的工作项目路径；本机步骤省略或为 null。 */
  projectPath?: string | null
  /** The branch it works on: the task's, or a parallel branch's; null outside Git. */
  branch: string | null
  queuedAt: number
  startedAt: number | null
  endedAt: number | null
  outcome: string | null
  note: string | null
  document: { artifactId: string; version: number; title: string } | null
  /** Absent from an older host. */
  deliverables?: StepDeliverable[]
  sentBack: SentBack | null
  stuck: { reason: StuckReason; detail: string | null } | null
  /** The session asks the person something: a permission, a question or a plan. */
  asking: boolean
  /** 仅交互式步骤：Agent 已正常结束本轮回复，正在等待用户在会话内继续多轮对话。 */
  awaitingUser?: boolean
  /** Set while the user holds this round after stopping or speaking into it; omitted otherwise. */
  heldByUser?: HeldByUser
  /** What it asked the user and waits for, with `asking` set; absent otherwise and before 0.1.103. */
  question?: string
  /** True while this round is gracefully paused because the task's global circuit breaker tripped. */
  pausedByCircuitBreaker?: boolean
  /** Structured user input submitted on an `input` step or retrigger; absent when none. */
  userInput?: StepUserInput | null
  /** Agent-generated short dynamic title (6-14 chars) separate from the immutable node prefix. */
  generatedTitle?: string | null
  /** True once the user manually renamed this step session's suffix. */
  titleLocked?: boolean
  /** Named skills or MCP servers the paired computer lacked when this remote round started. */
  missingTools?: string[]
  /** Branches still to merge at a join, and the files that conflict. */
  merge: { branches: string[]; conflicts: string[]; error: string | null } | null
}

/** Why one candidate in a restricted Auto pool cannot run a step right now. */
export type PoolCandidateIssue =
  'disabled' | 'removed' | 'harness' | 'not_allowed' | 'model' | 'tools' | 'limit'

export interface PoolCandidateDiagnostic {
  agentId: AgentId
  model: string
  why: PoolCandidateIssue
  missingTools?: string[]
  resetsAt?: number | null
}

/** Why a step that should start cannot. */
export type BlockedReason =
  | {
      kind: 'limit'
      agentId: AgentId
      /** Auto-continue timestamp when scheduled, or null when the step will not continue on its own. */
      resetsAt: number | null
      /** Structured reason when Kettu paused auto-continue (such as guaranteed cold prompt cache). */
      continuePaused?: ContinuePausedInfo
      /** Holding plan-limit reset timestamp when `resetsAt` is null due to `continuePaused`. */
      limitResetsAt?: number | null
    } // starts at the reset
  | {
      kind: 'unusable'
      agentId: AgentId
      why: 'disabled' | 'removed' | 'harness' | 'model' | 'effort' | 'no_kettu' | 'not_ready'
    }
  | { kind: 'tools'; missing: string[] } // named MCP servers or Skills not installed and on
  | { kind: 'no_agent' } // no agent Auto may pick
  | { kind: 'no_picker' } // no agent handed off to it, so it needs a pin
  | { kind: 'picking'; roundId: string } // waits for that round's agent to pick
  | { kind: 'host_offline'; host: string; hostId: string | null } // 目标远端主机当前离线
  | { kind: 'host_unknown'; host: string } // 目标远端主机未找到或未配对
  | { kind: 'project_unknown'; host: string; project: string } // Explicit remote project did not match on target host
  | { kind: 'pool_unavailable'; empty: boolean; issues: PoolCandidateDiagnostic[] }
  | {
      kind: 'pool_conflict'
      conflict: 'pin' | 'review'
      agentId?: AgentId
      model?: string | null
      reviewedSteps?: string[]
    }

/** A step waiting to start: at a join, for a pick, or blocked. */
export interface WaitingView {
  stepId: string
  since: number
  blocked: BlockedReason | null
  /** The pick it will start with, when one was made ahead. */
  pick: { by: StepPick; pickedBy: PickedBy; reason: string | null } | null
}

/** Which global circuit breaker limit paused a task. */
export type CircuitBreakerKind = 'max_rounds' | 'max_duration'

export interface CircuitBreakerTripped {
  kind: CircuitBreakerKind
  at: number
  rounds: number
  /** Counted non-stopped rounds when the breaker tripped. */
  effectiveRounds?: number
  /** Counted stopped rounds (started before stopping) when the breaker tripped. */
  stoppedRounds?: number
  elapsedMs: number
  limit: number
}

export interface CircuitBreakerRoundCounts {
  /** Rounds counted toward `max_rounds` (active, completed, stuck, or stopped after starting). */
  counted: number
  /** Non-stopped rounds included in `counted`. */
  effective: number
  /** Stopped rounds that had already started (included in `counted` to bound token spend). */
  stopped: number
  /** Stopped rounds that never started and are excluded from `max_rounds`. */
  excluded: number
}

/** Counts rounds for the global `max_rounds` circuit breaker, excluding never-started stopped rounds. */
export function countCircuitBreakerRounds(
  rounds: readonly Pick<RoundView, 'state' | 'startedAt' | 'outcome'>[],
): CircuitBreakerRoundCounts {
  let effective = 0
  let stopped = 0
  let excluded = 0
  for (const round of rounds) {
    if (round.state === 'stopped') {
      if (round.startedAt !== null || round.outcome !== null) stopped++
      else excluded++
    } else {
      effective++
    }
  }
  return { counted: effective + stopped, effective, stopped, excluded }
}

export interface TaskCircuitBreaker {
  /** Effective max total step rounds for this task; null means unlimited. */
  maxRounds: number | null
  /** Effective max total active duration in minutes; null means unlimited. */
  maxDurationMinutes: number | null
  /** Non-null while the task is gracefully paused awaiting user extension or cancellation. */
  tripped: CircuitBreakerTripped | null
  /** Cumulative milliseconds spent paused in circuit-breaker wait, excluded from active runtime. */
  pausedMs: number
}

/** What waits for the person on a task, newest last; the sidebar's amber. */
export type TaskNeed =
  | { kind: 'person'; stepId: string; roundId: string }
  | { kind: 'review'; stepId: string; roundId: string }
  | {
      kind: 'asking'
      stepId: string
      roundId: string
      sessionId: string
      hostId?: string | null
      hostName?: string | null
      projectPath?: string | null
      /** What the step waits for an answer to; absent for a request its session shows. */
      question?: string
    }
  | { kind: 'blocked'; stepId: string; reason: BlockedReason }
  | { kind: 'stuck'; stepId: string; roundId: string; reason: StuckReason; detail: string | null }
  | { kind: 'end_merge'; stepId: string; conflicts: string[]; error: string | null }
  | {
      kind: 'circuit_breaker'
      stepId: string
      reason: CircuitBreakerKind
      rounds: number
      effectiveRounds?: number
      stoppedRounds?: number
      elapsedMs: number
      limit: number
      maxRounds: number | null
      maxDurationMinutes: number | null
    }

/**
 * What a task's summary says waits on it: a need's kind, or `question` for a step's own question,
 * which no request in its session counts.
 */
export type TaskNeedKind = TaskNeed['kind'] | 'question'

/** An arrow the task took: solid lines on the flowchart; a send back counts its trips. */
export interface ArrowView {
  from: string
  outcome: string
  to: string[]
  back: boolean
  taken: number
  limit: number | null // for an arrow back
}

export interface TaskNote {
  at: number
  text: string
}

/** One explicit workflow edge carried by `TaskSummary` so lists draw real flowcharts without `tasks.get`. */
export interface TaskSummaryEdge {
  /** Source step id matching `TaskSummary.steps[].id`. */
  from: string
  /** Raw outcome name declared in the workflow file (`WorkflowOutcome.name`). */
  outcome: string
  /** Localized outcome label in the host's locale when it differs from `outcome`. */
  label?: string
  /** Target step ids; multiple entries mean a parallel fork, empty array means an end edge. */
  to: string[]
  /** Task end reached by this edge (`done` or `dropped`); omitted or null for step targets. */
  end?: TaskEnd | null
  /** True when this edge points back to its own step or an earlier step (`isBackArrow`). */
  back?: boolean
  /** How many times this edge has been taken; 0 or omitted when not yet taken. */
  taken?: number
  /** Maximum send-back trips allowed on a back edge (`outcome.limit ?? workflow.sendBackLimit`). */
  limit?: number | null
}

/** A distinct historical round session for a workflow step, preserved across retries and reviews. */
export interface StepRoundSessionRef {
  roundId: string
  n: number
  sessionId: string
  agentId: AgentId | null
  hostId?: string | null
  hostName?: string | null
  projectPath?: string | null
  generatedTitle?: string | null
  titleLocked?: boolean
}

export interface TaskStepSummary {
  id: string
  name: string
  /** Localized step display name without numeric prefix when it differs from `name`. */
  displayName?: string
  /** Immutable node prefix for this step (e.g. "02 Design"). */
  prefix?: string
  /** Canonical execution mode (`auto` | `input` | `collab` | `review`). */
  mode?: StepMode
  /** Dynamic title of its latest round (separate from `prefix`). */
  generatedTitle?: string | null
  state: StepState
  /** Set while the user holds this step's active round; omitted otherwise. */
  heldByUser?: HeldByUser
  /** What it asked the user and waits for; absent otherwise and before 0.1.103. */
  question?: string
  /** The user left this step out: the task passes through it. Omitted otherwise. */
  skipped?: true
  /**
   * Its agent was stopped before it handed anything in, as the task ended or the user left the step
   * out: what it changed is still in its folder. So is a step whose work was sent back when the task
   * ended early. Omitted otherwise.
   */
  stoppedHalfway?: true
  /**
   * It handed in its work and only waits for the user's review, picks who does the next steps or may
   * not send the work back again, so it is done where the task ends early. Omitted otherwise and by
   * older hosts.
   */
  handedIn?: true
  /** What its latest finished round brought about, in one short line; absent without one. */
  did?: string
  rounds: number
  /** The agent of its latest round; null before one, or on a person's step. */
  agentId: AgentId | null
  sessionId: string | null
  /** Historical distinct round sessions (oldest to latest) so retries/approvals never drop prior sessions. */
  roundSessions?: StepRoundSessionRef[]
  /** 最新轮次所在的远端主机 ID；本机步骤省略或为 null。 */
  hostId?: string | null
  /** 最新轮次所在的远端主机名；本机步骤省略或为 null。 */
  hostName?: string | null
  /** 最新轮次在远端主机上的工作项目路径；本机步骤省略或为 null。 */
  projectPath?: string | null
  startedAt: number | null
  /** Start timestamp of the latest round when a step ran more than once; falls back to `startedAt`. */
  roundStartedAt?: number | null
  endedAt: number | null
}

/** How many of these steps are done; one the user left out is not. */
export const doneSteps = (steps: readonly Pick<TaskStepSummary, 'state' | 'skipped'>[]): number =>
  steps.filter((step) => step.state === 'done' && !step.skipped).length

/** A task as the sidebar row and its hover card show it. */
export interface TaskSummary {
  id: string
  projectPath: string
  title: string
  /** True once the user explicitly named or renamed this task. */
  titleManuallySet?: boolean
  workflowId: string
  workflowName: string
  /** Compact workflow prefix for flat views (Activity, Search, Topbar, Island). */
  workflowShortName?: string
  status: TaskStatus
  end: TaskEnd | null
  steps: TaskStepSummary[]
  /** Explicit workflow edges with send-back trip counts and limits; absent from older hosts. */
  edges?: TaskSummaryEdge[]
  /** Workflow default send-back limit; absent from older hosts. */
  sendBackLimit?: number
  /** The step furthest along the workflow that started, 1-based, for step/total; null before any. */
  at: number | null
  needsYou: boolean
  /** The kinds of what waits for the user on it; absent from an older host. */
  needKinds?: TaskNeedKind[]
  error: boolean
  running: boolean
  /** The task's own branch and worktree; null outside Git. */
  branch: string | null
  worktreePath: string | null
  agents: AgentId[]
  pinnedAt: number | null
  pinScope?: SessionPinScope
  archivedAt: number | null
  unread: boolean
  /** The user marked it unread, until they open it again; absent otherwise and from older hosts. */
  manualUnread?: true
  createdAt: number
  updatedAt: number
  /** When it ended, done, dropped or cancelled; absent from an older host. */
  endedAt?: number | null
  /** The user ended it as done before its last step ("good as it is"); omitted otherwise. */
  endedEarly?: true
  /**
   * What came out of a task that ended done, in one or two sentences; absent without any, and when
   * it was ended early with a step halfway.
   */
  result?: string
  /**
   * The session whose suggestion card started it, whose row it takes in the sidebar; absent from
   * an older host.
   */
  from?: { sessionId: string } | null
}

/** Why a remote workflow step stop could not complete yet. */
export type PendingRemoteStopReason = 'offline' | 'failed'

/** A remote step session whose stop failed and waits to be retried. */
export interface PendingRemoteStop {
  hostId: string
  hostName: string | null
  sessionId: string
  roundId: string
  stepId: string
  since: number
  /** Why the stop failed; omitted on records stored before this field (treated as `'offline'`). */
  reason?: PendingRemoteStopReason
  /** Remote `turnStartedAt` (remote host clock) of the step's active turn when known. */
  turnStartedAt?: number | null
  /** Latest remote `userTurnAt` (remote host clock) observed while this step ran. */
  userTurnAt?: number | null
}

function isOptionalNullableFinite(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value))
  )
}

export function isPendingRemoteStop(value: unknown): value is PendingRemoteStop {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.hostId === 'string' &&
    o.hostId.length > 0 &&
    (o.hostName === null || typeof o.hostName === 'string') &&
    typeof o.sessionId === 'string' &&
    o.sessionId.length > 0 &&
    typeof o.roundId === 'string' &&
    o.roundId.length > 0 &&
    typeof o.stepId === 'string' &&
    o.stepId.length > 0 &&
    typeof o.since === 'number' &&
    Number.isFinite(o.since) &&
    (o.reason === undefined || o.reason === 'offline' || o.reason === 'failed') &&
    isOptionalNullableFinite(o.turnStartedAt) &&
    isOptionalNullableFinite(o.userTurnAt)
  )
}

export interface TaskView extends TaskSummary {
  text: string
  /** Legacy pace hint kept optional for older records; omitted on new tasks. */
  pace?: Pace
  /** Legacy pace reason kept optional for older records; omitted on new tasks. */
  paceReason?: string | null
  /** The workflow as it was when the task started; later changes never reach it. */
  workflow: Workflow
  workflowHash: string
  pins: Record<string, StepPick>
  /** Alias of per-step overrides (`stepOverrides[stepId]`) for the simplified 2-layer policy. */
  stepOverrides?: Record<string, StepPick>
  notes: TaskNote[]
  rounds: RoundView[]
  waiting: WaitingView[]
  arrows: ArrowView[]
  needs: TaskNeed[]
  /** The session whose agent suggested it, when it came from a suggestion card. */
  from: { sessionId: string } | null
  /** Task-level permission policy applied across steps; absent from an older host. */
  permission?: TaskPermissionPolicy | null
  /** Per-task step model policy chosen at task start; absent from an older host. */
  stepModel?: TaskStepModelPolicy | null
  /** Effective Auto candidate pool snapshotted at task start (or updated on this task); null = unrestricted. */
  autoPool?: AutoModelCandidate[] | null
  /** Whether the task's effective Auto pool came from host settings or a per-task override. */
  autoPoolSource?: AutoPoolSource | null
  /** 本次工作流是否已标记跳过本地套餐限额预检；旧宿主或未开启时省略。 */
  ignorePlanLimits?: boolean
  /** Optional global circuit breaker config and pause state; absent from an older host. */
  circuitBreaker?: TaskCircuitBreaker | null
  /** What it delivered so far; absent from an older host. */
  deliverables?: TaskDeliverable[]
  /** Worktrees of its parallel branches that were not removed; absent when there are none. */
  keptWorktrees?: TaskKeptWorktree[]
  /** Remote step sessions that could not be stopped while offline and wait to retry on reconnect. */
  pendingRemoteStops?: PendingRemoteStop[]
}

/** A parallel branch's worktree that an ended task left on disk, since it holds work. */
export interface TaskKeptWorktree {
  lane: string
  path: string
  branch: string
  holds: WorktreeHold[]
}

/** A worktree of an ended task that is still on disk, as looked at before the task is deleted. */
export interface TaskLeftWorktree {
  lane: string
  path: string
  branch: string
  /** The task's own, which stays with its branch however the task ended. */
  own?: true
  /** What in it is kept nowhere else; `unknown` when its drive is not there. */
  holds: WorktreeHold[]
  /** Why it could not be looked at. */
  unchecked?: string
  /** How many sessions outside the task work in it. */
  others?: number
  /** What removing it would lose, to send back as shown; absent when it cannot be removed. */
  state?: WorktreeInspection
}

export interface TaskWorktreeRemoved {
  task: TaskView
  /** What keeps the rest of it on disk, when not all of it could go. */
  kept?: WorktreeHold[]
  /** Commits no branch has any more, and where they stay for a while. */
  saved?: WorktreeSavedCommits[]
}

/**
 * Workspace selection for starting a task: `false` runs directly in the project folder without
 * creating a worktree; an object creates a new worktree (optionally naming the base ref, branch
 * name, and selected sub-repositories in multi-repo projects).
 */
export type TaskWorktreeChoice = false | { base?: string; branch?: string; repositories?: string[] }

export interface TaskStart {
  projectPath: string
  workflowId: string
  text: string
  title?: string
  /** Optional legacy pace hint; defaults to balanced while agents pick models from the prompt. */
  pace?: Pace
  paceReason?: string
  /** The first step's agent and its option values, as New session's tray chose them. */
  agentId: AgentId
  /** When true, the host picks the first step's agent automatically from the allowed Auto pool. */
  autoAgent?: boolean
  options: Record<string, string | boolean>
  /**
   * Explicit task-level permission mode override, or `'inherit'` to inherit the originating
   * session's effective permission mode. When omitted, tasks started from a session inherit that
   * session's effective mode while tasks from New session use any mode in `options` or defaults.
   */
  permissionMode?: WorkflowPermissionMode | 'inherit'
  /** Who does steps for this task only, by step id. */
  pins?: Record<string, StepPick>
  /** Simplified 2-layer per-step overrides (Agent/Model/Effort/Host/Permission); merged with `pins`. */
  stepOverrides?: Record<string, StepPick>
  /** Steps the user left out before the start, by id; the workflow itself stays as it is. */
  skip?: string[]
  /** Roles for this task only, by step id: another role's reference, or null for none. */
  stepRoles?: Record<string, string | null>
  /**
   * The client ran `tasks.checkRoles` and the user saw its answer. Without it, the start checks
   * the roles itself and refuses when one is missing.
   */
  rolesChecked?: boolean
  /** Optional per-task step model policy (`follow` or `auto` with optional `pool`). */
  stepModel?: TaskStepModelPolicy
  /** 为本次工作流跳过本地套餐限额预检（默认关闭，保留套餐耗尽时的保护等待）。 */
  ignorePlanLimits?: boolean
  /** Optional global circuit breaker override: max total rounds (`null` clears workflow default). */
  maxRounds?: number | null
  /** Optional global circuit breaker override: max active duration in minutes (`null` clears workflow default). */
  maxDurationMinutes?: number | null
  /** The task's worktree choice: `false` to run in the project folder, or worktree creation options. */
  worktree?: TaskWorktreeChoice
  /** Optional BCP 47 UI language tag of the client starting the task, for auto-generated titles. */
  language?: string
}

/** A step that names a role, with the computer it runs on: null for the task's own. */
export interface RoleCheckStep {
  id: string
  hostId: string | null
  host: string | null
}

/** A role its steps' computers do not have. */
export interface MissingRole {
  role: string
  steps: RoleCheckStep[]
  /** The roles every one of those computers has, to choose another from. */
  roles: { ref: string; title: string }[]
  /** An agent there with the same name, which may be what the workflow meant. */
  sameNameAgent: string | null
}

/** Why a computer could not say which roles it has. */
export type RoleCheckGap = 'offline' | 'unsupported' | 'failed'

export interface UncheckedRoles {
  /** The computer's name; null for the task's own. */
  host: string | null
  why: RoleCheckGap
  steps: RoleCheckStep[]
}

export interface RoleCheck {
  missing: MissingRole[]
  /** Steps whose computer could not be asked, which does not keep the task from starting. */
  unchecked: UncheckedRoles[]
}

/** The workflow with a task's own `stepRoles` in place of what its steps name. */
export function withStepRoles(
  workflow: Workflow,
  roles: Readonly<Record<string, string | null>> | undefined,
): Workflow {
  if (!roles || Object.keys(roles).length === 0) return workflow
  return {
    ...workflow,
    steps: workflow.steps.map((step) => {
      if (step.by !== 'agent' || !Object.hasOwn(roles, step.id)) return step
      const next = { ...step }
      const role = roles[step.id]
      if (role) next.role = role
      else delete next.role
      return next
    }),
  }
}

// Suggestions: the cards an agent's suggest_workflow and create_workflow show in its session.

/** Where a suggested workflow comes from. */
export type SuggestedSource =
  | { kind: 'library'; workflowId: string }
  | {
      kind: 'marketplace'
      listingId: string
      version: string
      handle: string
      slug: string
      official: boolean
      installs: number | null
    }
  // Written by the session's agent for this one requirement, kept outside the library.
  | { kind: 'draft'; draftId: string }

/** A tool a suggested workflow names, as its card shows it. */
export interface SuggestedTool {
  kind: 'mcp' | 'skill'
  /** As the workflow names it: a name the host keeps, or a Marketplace entry's id. */
  ref: string
  title: string
  description: string | null
  /** The server Start installs, or the one the host keeps; null for a skill. */
  server: CatalogServer | null
  /** The skill Start installs; null for a server or one the host keeps. */
  skill: SkillSource | null
  /** What the user does on the card before Start: sign in, fill in keys, or nothing. */
  setup: 'none' | 'sign-in' | 'keys'
}

/** One thing Start does, in the order it does them; the card ticks each off. */
export type StartItem =
  | { kind: 'connected'; ref: string; title: string } // a tool that signs in is connected
  | { kind: 'add'; name: string; version: string } // a Marketplace workflow goes into the library
  | { kind: 'install'; ref: string; tool: 'mcp' | 'skill'; title: string }
  | { kind: 'start'; step: string } // approves what the card drew and starts the task

export interface StartProgress {
  item: StartItem
  state: 'waiting' | 'running' | 'done' | 'failed'
  error: string | null
}

/**
 * The user's answer to a card, kept on the host: still waiting, Start under way, stopped at a
 * failed item, the task started, Do it here, or a workflow to keep saved or not.
 */
export type SuggestionAnswer =
  | { kind: 'waiting' }
  | { kind: 'starting' | 'failed'; items: StartProgress[] }
  | { kind: 'started'; taskId: string; items: StartProgress[] }
  | { kind: 'declined' }
  | { kind: 'superseded'; replacedBy: string; at: number }
  | { kind: 'revoked'; by: 'user' | 'agent'; reason?: string | null; at: number }
  | { kind: 'saved'; workflowId: string }
  | { kind: 'not_saved' }

/** What the card says under the chart. */
export interface SuggestionFacts {
  /** How long the workflow took on this host, the middle of its finished runs; null before one. */
  pastMs: number | null
  runs: number
  /** The task works in a new worktree; false in the project folder; null for a workflow to keep. */
  worktree: boolean | null
}

/** A card as clients draw it. `purpose` save is a workflow written for the user to keep. */
export interface WorkflowSuggestion {
  id: string
  sessionId: string
  purpose: 'start' | 'save'
  source: SuggestedSource
  /** The workflow the card draws; Start and Save approve this and nothing else. */
  workflow: Workflow
  hash: string
  /** The library is short of an approval of this hash, so Start or Save approves it. */
  approves: boolean
  task: string
  title: string | null
  /** Legacy pace hint kept optional for older persisted cards. */
  pace?: Pace
  /** Legacy pace reason kept optional for older persisted cards. */
  paceReason?: string | null
  /** The agent that suggested or wrote it. */
  agentId: AgentId
  tools: SuggestedTool[]
  facts: SuggestionFacts
  answer: SuggestionAnswer
  /** Set when a paired device gave the answer. */
  device?: { id: string; name: string }
  createdAt: number
}

const SKILL_CATALOG_REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/
const REGISTRY_REF = /^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/
const KETTU_REF = /^kettu:[a-z2-7]{10}$/

/**
 * Whether a tool a workflow names is a Marketplace entry Start can install: a Kettu Marketplace
 * listing, an MCP Registry server's name or a skills catalog id, as the Marketplace keeps them.
 */
export function marketToolRef(kind: 'mcp' | 'skill', ref: string): boolean {
  if (KETTU_REF.test(ref)) return true
  return kind === 'mcp' ? REGISTRY_REF.test(ref) : SKILL_CATALOG_REF.test(ref)
}

/** The kept server or skill a workflow's name for it means: by its name, or its entry's id. */
export function keptTool<T extends { id: string; name: string }>(
  kept: readonly T[],
  ref: string,
): T | undefined {
  return kept.find((item) => item.name === ref) ?? kept.find((item) => item.id === ref)
}

/** A step session's link to its task and immutable node title metadata, on its summary. */
export interface SessionTaskRef {
  taskId: string
  stepId: string
  roundId: string
  /** 1-based position of this step in the workflow. */
  stepIndex?: number
  /** Step display name (distinct from `stepPrefix` when a custom prefix is set). */
  stepName?: string
  /** Immutable system node prefix (e.g. "02 Design"); never overwritten by models. */
  stepPrefix?: string
  /** 1-based round number for this step. */
  round?: number
  /** Compact workflow name for flat views (Activity, Search, Split Topbar, Island). */
  workflowShortName?: string
  /** Current task title for flat views fallback and tooltips. */
  taskTitle?: string
  /** Step execution mode (`auto` | `input` | `collab` | `review`). */
  stepMode?: StepMode
  /** Agent-generated short dynamic title (6-14 chars), separate from `stepPrefix`. */
  generatedTitle?: string | null
  /** True once the user manually renamed this step session's suffix. */
  titleLocked?: boolean
  /** The turn that started the workflow was set off by someone else's text, so its steps are too. */
  outside?: true
}

// The checks Kettu shows on a report's or a pick's card.

export type ReportCheck =
  | 'step_open'
  | 'answered'
  | 'outcome'
  | 'note'
  | 'document'
  | 'deliverables'
  | 'committed'
  | 'merged'
  | 'allowed_paths'
  | 'picks'

export type PickCheck =
  'step' | 'agent' | 'allowed' | 'model' | 'effort' | 'tools' | 'limit' | 'review'

export interface CheckLine<C extends string> {
  check: C
  ok: boolean
  /** What did not hold, for the agent and the card. */
  detail: string | null
}

/** Waiting branch details when one or more next steps did not start yet. */
export interface CheckNextWait {
  steps: string[]
  /** Why the step(s) did not start yet when blocked or paused (omitted for plain branch joins). */
  reason?: string
  /** Whether user intervention is required before the waiting step(s) can start. */
  needsUser?: boolean
}

/** What happens after an accepted report or pick, for the card's last line. */
export type CheckNext =
  | { kind: 'review' } // the person reviews what it handed in
  | { kind: 'user' } // no report: the step waits for the user's answer to its question
  | { kind: 'pick'; steps: string[] } // it picks who does these
  | { kind: 'start'; steps: string[] }
  | ({ kind: 'wait' } & CheckNextWait) // these wait for other branches, a circuit breaker, or a blocker
  | { kind: 'person'; steps: string[] }
  | {
      kind: 'mixed'
      /** Parallel targets that started (queued for execution), when any. */
      started?: string[]
      /** Parallel targets waiting for a join, circuit breaker, or blocker, when any. */
      waiting?: CheckNextWait
      /** Parallel targets waiting for user input (`by: you`), when any. */
      person?: string[]
    } // parallel split where targets ended in different states
  | { kind: 'end'; end: TaskEnd }
  | { kind: 'retry' } // refused: fix and report or pick again
  | { kind: 'stop' } // refused permanently (step closed or task ended): do not retry report_step
  | { kind: 'stuck' } // refused too often: the task waits for the person

// Helpers both the host and its clients use.

/** The step's index in the workflow, -1 when it has none. */
export function stepIndex(workflow: Workflow, stepId: string): number {
  return workflow.steps.findIndex((step) => step.id === stepId)
}

/** Whether an outcome of `from` points back: to itself or an earlier step. */
export function isBackArrow(workflow: Workflow, from: string, outcome: WorkflowOutcome): boolean {
  const at = stepIndex(workflow, from)
  return outcome.to.some((to) => stepIndex(workflow, to) <= at)
}

/**
 * The one way forward from a step, which a task takes when the step is left out: its outcomes that
 * neither point back nor give the task up must all lead to the same place. Null when they differ,
 * since only the user can choose then.
 */
export function wayForward(workflow: Workflow, stepId: string): WorkflowOutcome | null {
  const step = workflow.steps.find((s) => s.id === stepId)
  if (!step) return null
  const forward = step.outcomes.filter(
    (outcome) => outcome.end !== 'dropped' && !isBackArrow(workflow, step.id, outcome),
  )
  const places = new Set(forward.map((o) => (o.end !== null ? `end:${o.end}` : o.to.join('\n'))))
  return places.size === 1 ? forward[0]! : null
}

/**
 * Whether parallel branches may come together at a step, or before it at steps nobody works in:
 * only the next step that does work can merge them, so nothing may split in between.
 */
function bringsTogether(workflow: Workflow, stepId: string, skipped: ReadonlySet<string>): boolean {
  const from = workflow.steps.filter((step) =>
    step.outcomes.some((o) => o.to.includes(stepId) && !isBackArrow(workflow, step.id, o)),
  )
  if (from.length > 1) return true
  return from.some(
    (step) =>
      (skipped.has(step.id) || step.by === 'you') && bringsTogether(workflow, step.id, skipped),
  )
}

/**
 * Whether the user can leave a step out, with `skipped` left out already: it has one way forward,
 * another step remains, and no parallel branches come together only to split again before a step
 * that works. The host refuses exactly what this does; workflow-skip.test.ts has its cases.
 */
export function canSkipStep(
  workflow: Workflow,
  stepId: string,
  skipped: Iterable<string> = [],
): boolean {
  if (!wayForward(workflow, stepId)) return false
  const out = new Set(skipped).add(stepId)
  if (workflow.steps.every((step) => out.has(step.id))) return false
  return ![...out].some(
    (id) => (wayForward(workflow, id)?.to.length ?? 0) > 1 && bringsTogether(workflow, id, out),
  )
}

/** Every arrow back the workflow draws, with how often it may be taken. */
export function backArrows(
  workflow: Workflow,
): { from: string; outcome: string; to: string[]; limit: number }[] {
  return workflow.steps.flatMap((step) =>
    step.outcomes
      .filter((outcome) => isBackArrow(workflow, step.id, outcome))
      .map((outcome) => ({
        from: step.id,
        outcome: outcome.name,
        to: [...outcome.to],
        limit: outcome.limit ?? workflow.sendBackLimit,
      })),
  )
}

// A file's maps are plain objects, so a key such as `constructor` must not reach their prototype.
function ownEntry<T>(map: Record<string, T> | undefined, key: string | undefined): T | undefined {
  return map !== undefined && key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined
}

/**
 * The workflow's locale for `locale` in the listing fallback order: that language, then another
 * region of it, then English; none when it has no such locale, so each field falls back to the
 * file's own.
 */
function localeEntry(
  locales: Record<string, WorkflowLocale> | undefined,
  locale: string | undefined,
): WorkflowLocale | undefined {
  if (!locales || !locale) return undefined
  return pickLocalized(locales, locale)?.value
}

/** Canonical execution mode of a step, safely derived for both v2 and pre-v2 stored steps. */
export function stepModeOf(
  step: Pick<WorkflowStep, 'by' | 'youReview' | 'interactive' | 'mode'>,
): StepMode {
  if (step.mode && STEP_MODES.includes(step.mode)) return step.mode
  if (step.by === 'you') return 'input'
  if (step.youReview) return 'review'
  if (step.interactive) return 'collab'
  return 'auto'
}

/** Canonical output kind of a step, safely derived for both v2 and pre-v2 stored steps. */
export function stepOutputOf(step: Pick<WorkflowStep, 'handIn' | 'output'>): StepOutput {
  if (step.output && STEP_OUTPUTS.includes(step.output)) return step.output
  return step.handIn === 'document' ? 'document' : 'note'
}

/** Text from the workflow's locale, falling back to the file's own field by field. */
export function workflowText(
  workflow: Pick<Workflow, 'name' | 'shortName' | 'description' | 'when' | 'locales'>,
  locale: string,
): { name: string; shortName: string; description: string; when?: string } {
  const own = localeEntry(workflow.locales, locale)
  const when = own?.when ?? workflow.when
  const name = own?.name ?? workflow.name
  const shortName = own?.shortName ?? workflow.shortName ?? name
  return {
    name,
    shortName,
    description: own?.description ?? workflow.description,
    ...(when === undefined ? {} : { when }),
  }
}

/** Compact workflow name for flat views (Activity, Search, Pinned, Split Topbar, Island). */
export function workflowShortName(
  workflow: Pick<Workflow, 'name' | 'shortName' | 'locales'>,
  locale?: string,
): string {
  const own = localeEntry(workflow.locales, locale)
  return (own?.shortName ?? workflow.shortName ?? own?.name ?? workflow.name).trim()
}

export function stepName(
  workflow: Pick<Workflow, 'locales'> & { steps: Pick<WorkflowStep, 'id' | 'name'>[] },
  stepId: string,
  locale?: string,
): string {
  const own = ownEntry(localeEntry(workflow.locales, locale)?.steps, stepId)
  return own ?? workflow.steps.find((step) => step.id === stepId)?.name ?? stepId
}

/**
 * Immutable system node prefix for `stepId` (e.g. `02 Design` or an explicit `step.prefix`).
 * Always keeps a stable prefix that models cannot overwrite.
 */
export function stepPrefixOf(
  workflow: Pick<Workflow, 'locales'> & { steps: Pick<WorkflowStep, 'id' | 'name' | 'prefix'>[] },
  stepId: string,
  locale?: string,
): string {
  const idx = workflow.steps.findIndex((step) => step.id === stepId)
  const step = idx >= 0 ? workflow.steps[idx] : undefined
  const localizedPrefix = ownEntry(localeEntry(workflow.locales, locale)?.prefixes, stepId)?.trim()
  if (localizedPrefix) return localizedPrefix
  if (step?.prefix?.trim()) return step.prefix.trim()
  const label = stepName(workflow, stepId, locale)
  if (idx < 0) return label
  const num = String(idx + 1).padStart(2, '0')
  return `${num} ${label}`
}

export interface FormattedStepTitle {
  /** Immutable bracketed badge text without surrounding brackets, e.g. `02 Design` or `Flow · 02 Design · R2`. */
  badge: string
  /** Dynamic suffix (user custom title, generated title, or localized status fallback). */
  suffix: string
  /** Full plain-text title `[badge] suffix` for tooltips, window titles and notifications. */
  full: string
}

/**
 * Builds adaptive step titles with immutable system prefix + dynamic suffix:
 * - Tree view (`scopeLabel` omitted): `[02 Design]` (or `[02 Design · R2]`) + dynamic suffix
 * - Flat view (`scopeLabel` provided, e.g. workflow short name): `[Flow · 02 Design]` + dynamic suffix
 */
export function formatStepTitle(parts: {
  prefix: string
  dynamicTitle?: string | null
  fallbackStatus?: string | null
  round?: number | null
  scopeLabel?: string | null
}): FormattedStepTitle {
  const prefix = parts.prefix.trim()
  const scope = parts.scopeLabel?.trim() || ''
  const roundTag =
    parts.round !== undefined && parts.round !== null && parts.round > 1 ? `R${parts.round}` : ''
  const badgeParts = [scope, prefix, roundTag].filter(Boolean)
  const badge = badgeParts.join(' · ')
  const suffix = (parts.dynamicTitle?.trim() || parts.fallbackStatus?.trim() || '').trim()
  const full = badge ? (suffix ? `[${badge}] ${suffix}` : `[${badge}]`) : suffix
  return { badge, suffix, full }
}

/**
 * An outcome's name in the workflow's locale, falling back to the file's own. Only for showing it:
 * a step reports, and a task stores, the file's own name.
 */
export function outcomeName(
  workflow: Pick<Workflow, 'locales'>,
  stepId: string,
  outcome: string,
  locale?: string,
): string {
  const step = ownEntry(localeEntry(workflow.locales, locale)?.outcomes, stepId)
  return ownEntry(step, outcome) ?? outcome
}

const PICKED_KINDS: ReadonlySet<string> = new Set([
  'first',
  'task_pin',
  'workflow_pin',
  'default_session',
  'default_pinned',
  'agent',
  'previous',
  'person',
])

export function isPace(value: unknown): value is Pace {
  return PACES.includes(value as Pace)
}

export function isPickedBy(value: unknown): value is PickedBy {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as { kind?: unknown }).kind
  return typeof kind === 'string' && PICKED_KINDS.has(kind)
}

/** 判断主机引用是否指向本机（空值或 local/self/this 别名）。 */
export function isLocalHostAlias(value: string | null | undefined): boolean {
  if (value === undefined || value === null) return true
  const normalized = value.trim().toLowerCase()
  return (
    normalized === '' || normalized === 'local' || normalized === 'self' || normalized === 'this'
  )
}

export function isStepPick(value: unknown): value is StepPick {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const pick = value as Record<string, unknown>
  const name = (v: unknown): boolean => v === null || (typeof v === 'string' && v.length <= 200)
  const optionalText = (v: unknown, max: number): boolean =>
    v === undefined ||
    v === null ||
    (typeof v === 'string' && v.trim().length > 0 && v.length <= max)
  return (
    isAgentId(pick.agentId) &&
    name(pick.model) &&
    name(pick.effort) &&
    (pick.fast === undefined || pick.fast === null || typeof pick.fast === 'boolean') &&
    optionalText(pick.serviceTier, STEP_SPEED_CHARS) &&
    optionalText(pick.host, STEP_HOST_CHARS) &&
    optionalText(pick.project, STEP_PROJECT_CHARS) &&
    (pick.permissionMode === undefined ||
      pick.permissionMode === null ||
      isWorkflowPermissionMode(pick.permissionMode))
  )
}

export function isAutoModelCandidate(value: unknown): value is AutoModelCandidate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    isAgentId(entry.agentId) &&
    typeof entry.model === 'string' &&
    entry.model.trim().length > 0 &&
    entry.model.length <= AUTO_MODEL_ID_CHARS
  )
}

export function isAutoModelPool(value: unknown): value is AutoModelCandidate[] {
  return (
    Array.isArray(value) && value.length <= MAX_AUTO_MODEL_POOL && value.every(isAutoModelCandidate)
  )
}

/** Normalizes, trims, and deduplicates `(agentId, model)` pairs while preserving order. */
export function normalizeAutoModelPool(
  pool: readonly AutoModelCandidate[] | null | undefined,
): AutoModelCandidate[] | null {
  if (pool === null || pool === undefined) return null
  const seen = new Set<string>()
  const out: AutoModelCandidate[] = []
  for (const item of pool) {
    const model = item.model.trim()
    if (!model || !isAgentId(item.agentId)) continue
    const key = `${item.agentId}\0${model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ agentId: item.agentId, model })
    if (out.length >= MAX_AUTO_MODEL_POOL) break
  }
  return out
}

/** Whether an exact `(agentId, model)` combination belongs to the candidate pool. */
export function isInAutoModelPool(
  pool: readonly AutoModelCandidate[],
  agentId: AgentId,
  model: string | null,
): boolean {
  if (model === null) return false
  const trimmed = model.trim()
  if (!trimmed) return false
  return pool.some((candidate) => candidate.agentId === agentId && candidate.model === trimmed)
}

export function autoModelPoolsEqual(
  a: readonly AutoModelCandidate[] | null | undefined,
  b: readonly AutoModelCandidate[] | null | undefined,
): boolean {
  const na = normalizeAutoModelPool(a)
  const nb = normalizeAutoModelPool(b)
  if (na === null && nb === null) return true
  if (na === null || nb === null) return false
  if (na.length !== nb.length) return false
  return na.every((item, i) => item.agentId === nb[i]!.agentId && item.model === nb[i]!.model)
}

export function isStepMode(value: unknown): value is StepMode {
  return typeof value === 'string' && (STEP_MODES as readonly string[]).includes(value)
}

export function isStepOutput(value: unknown): value is StepOutput {
  return typeof value === 'string' && (STEP_OUTPUTS as readonly string[]).includes(value)
}

export function isStepPermissionCap(value: unknown): value is StepPermissionCap {
  return typeof value === 'string' && (STEP_PERMISSION_CAPS as readonly string[]).includes(value)
}

/** Maps a step-level permission cap to the corresponding cross-harness workflow permission tier. */
export function stepPermissionCapMode(cap: StepPermissionCap): WorkflowPermissionMode {
  return cap === 'read-only' ? 'ask' : cap
}

/**
 * Validates and normalizes one relative file/folder entry for a workflow step's `allowed_paths`.
 * Rejects non-strings, empty or overly long entries, NUL/line breaks, absolute roots, and `..`.
 */
export function normalizeStepAllowedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (
    !raw ||
    raw.length > STEP_ALLOWED_PATH_CHARS ||
    raw.includes('\0') ||
    /[\r\n\u2028\u2029]/u.test(raw) ||
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    raw.startsWith('~') ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return null
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const segments = normalized.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.length === 0 || segments.some((segment) => segment === '..')) {
    return null
  }
  return normalized.endsWith('/') ? `${segments.join('/')}/` : segments.join('/')
}

/**
 * Whether a normalized `allowed_paths` entry uses pattern syntax that is not supported, a leading
 * `!` or a `{a,b}` list, which would otherwise be read as a plain name that matches nothing.
 */
export function hasUnsupportedPathPattern(entry: string): boolean {
  return entry.startsWith('!') || /\{[^{}/]*,[^{}/]*\}/.test(entry)
}

/** Greedy wildcard match in at most `pattern.length * value.length` steps. */
function wildcardMatch(
  pattern: readonly string[],
  value: readonly string[],
  star: string,
  same: (pattern: string, value: string) => boolean,
): boolean {
  let p = 0
  let v = 0
  let starAt = -1
  let resume = 0
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === star) {
      starAt = p++
      resume = v
    } else if (p < pattern.length && same(pattern[p]!, value[v]!)) {
      p++
      v++
    } else if (starAt >= 0) {
      p = starAt + 1
      v = ++resume
    } else return false
  }
  while (pattern[p] === star) p++
  return p === pattern.length
}

/**
 * Whether a file, relative to the project with `/` separators, is covered by an `allowed_paths`
 * entry. A plain entry covers that file or everything in that folder. In a pattern, `*` and `?`
 * match within one name and `**` matches any number of folders; every other character is literal.
 */
export function matchesStepAllowedPath(entry: string, file: string): boolean {
  const segments = entry.split('/').filter(Boolean)
  const last = segments.at(-1)
  if (last === undefined) return false
  if (entry.endsWith('/') || !/[*?]/.test(last)) segments.push('**')
  return wildcardMatch(segments, file.split('/'), '**', (pattern, name) =>
    wildcardMatch([...pattern], [...name], '*', (a, b) => a === '?' || a === b),
  )
}

/**
 * Normalizes and deduplicates a persisted `allowed_paths` list, dropping invalid entries.
 * Returns undefined when no valid relative paths remain.
 */
export function parseStepAllowedPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value.slice(0, MAX_STEP_ALLOWED_PATHS)) {
    const clean = normalizeStepAllowedPath(item)
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out.length > 0 ? out : undefined
}

const STEP_INPUT_ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,128}$/

export function isStepInputAttachment(value: unknown): value is StepInputAttachment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (item.kind !== 'image' && item.kind !== 'file') return false
  if (
    typeof item.name !== 'string' ||
    item.name.includes('\0') ||
    item.name.trim().length === 0 ||
    item.name.length > STEP_INPUT_ATTACHMENT_NAME_CHARS
  ) {
    return false
  }
  if (
    item.path !== undefined &&
    (typeof item.path !== 'string' ||
      item.path.includes('\0') ||
      item.path.trim().length === 0 ||
      item.path.length > STEP_INPUT_ATTACHMENT_PATH_CHARS)
  ) {
    return false
  }
  if (
    item.mimeType !== undefined &&
    (typeof item.mimeType !== 'string' ||
      item.mimeType.includes('\0') ||
      item.mimeType.length > 120)
  ) {
    return false
  }
  if (
    item.dataUrl !== undefined &&
    (typeof item.dataUrl !== 'string' ||
      !item.dataUrl.startsWith('data:image/') ||
      item.dataUrl.length > STEP_INPUT_ATTACHMENT_DATA_CHARS)
  ) {
    return false
  }
  if (
    item.attachmentId !== undefined &&
    (typeof item.attachmentId !== 'string' || !STEP_INPUT_ATTACHMENT_ID.test(item.attachmentId))
  ) {
    return false
  }
  return true
}

export function isStepUserInput(value: unknown): value is StepUserInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  if (input.text !== null && typeof input.text !== 'string') return false
  if (input.choice !== undefined && input.choice !== null && typeof input.choice !== 'string') {
    return false
  }
  if (
    input.attachments !== undefined &&
    (!Array.isArray(input.attachments) ||
      input.attachments.length > MAX_STEP_INPUT_ATTACHMENTS ||
      !input.attachments.every(isStepInputAttachment))
  ) {
    return false
  }
  return typeof input.at === 'number' && Number.isFinite(input.at) && input.at >= 0
}

/** Validates a per-task step model policy (`follow`, `auto` with optional pool, or legacy `locked`). */
export function isTaskStepModelPolicy(value: unknown): value is TaskStepModelPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const policy = value as Record<string, unknown>
  if (policy.mode === 'follow') {
    return policy.pick === undefined || policy.pick === null || isStepPick(policy.pick)
  }
  if (policy.mode === 'auto') {
    const poolOk = policy.pool === undefined || policy.pool === null || isAutoModelPool(policy.pool)
    const sourceOk =
      policy.poolSource === undefined ||
      policy.poolSource === 'settings' ||
      policy.poolSource === 'override'
    return poolOk && sourceOk
  }
  if (policy.mode === 'locked') return isStepPick(policy.pick)
  return false
}

/** Validates a persisted `TaskCircuitBreaker` object. */
export function isTaskCircuitBreaker(value: unknown): value is TaskCircuitBreaker {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const cb = value as Record<string, unknown>
  const positiveIntOrNull = (v: unknown): boolean =>
    v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1)
  const nonNegFinite = (v: unknown): boolean =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0
  if (!positiveIntOrNull(cb.maxRounds) || !positiveIntOrNull(cb.maxDurationMinutes)) return false
  if (!nonNegFinite(cb.pausedMs)) return false
  if (cb.tripped === null) return true
  if (typeof cb.tripped !== 'object' || cb.tripped === null || Array.isArray(cb.tripped)) {
    return false
  }
  const tripped = cb.tripped as Record<string, unknown>
  const optionalNonNegInt = (v: unknown): boolean =>
    v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
  return (
    (tripped.kind === 'max_rounds' || tripped.kind === 'max_duration') &&
    nonNegFinite(tripped.at) &&
    typeof tripped.rounds === 'number' &&
    Number.isSafeInteger(tripped.rounds) &&
    tripped.rounds >= 0 &&
    optionalNonNegInt(tripped.effectiveRounds) &&
    optionalNonNegInt(tripped.stoppedRounds) &&
    nonNegFinite(tripped.elapsedMs) &&
    typeof tripped.limit === 'number' &&
    Number.isSafeInteger(tripped.limit) &&
    tripped.limit >= 1
  )
}
