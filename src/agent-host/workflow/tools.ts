// The workflow tools of Kettu's MCP server. An ordinary session's agent lists workflows, suggests one for
// the user to start and writes new ones for the user to approve; a step's agent reports its step
// and picks who does the next ones. Kettu checks every call; the agents never move a task.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { narrowTaskPermissionPolicy, type TaskPermissionPolicy } from '@shared/permission-modes'
import {
  DELIVERABLE_DETAIL_CHARS,
  DELIVERABLE_PATH_CHARS,
  DELIVERABLE_TITLE_CHARS,
  DELIVERABLE_URL_CHARS,
  MAX_STEP_DELIVERABLES,
  MAX_TASK_STEPS,
  PICK_REASON_CHARS,
  REPORT_NOTE_CHARS,
  QUESTION_CHARS,
  WORKFLOW_FILE_BYTES,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
  isPace,
  stepModeOf,
  stepName,
  stepPermissionCapMode,
  stepPrefixOf,
  usableWorkflow,
  workflowShortName,
  workflowText,
  type CheckNext,
  type CheckNextWait,
  type StepDeliverable,
  type StepPick,
  type TaskStatus,
  type TaskSummary,
  type TaskView,
  type Workflow,
  type WorkflowEntry,
  type WorkflowProblem,
  type WorkflowStep,
} from '@shared/workflow'
import { kettuId, listingIdOf } from '@shared/market-community'
import type { Platform } from '@shared/platform'
import { pluginOfCaller } from '@shared/plugin-caller'
import type { AgentId, ApprovedWorkflowNotice } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import { currentLocale } from '../i18n'
import type { MarketCommunityService } from '../marketplace/community'
import { samePath } from '../paths'
import {
  DEFAULT_REPORT_TIMEOUT_MS,
  ReportAbortError,
  type PickResult,
  type ReportInput,
  type ReportOptions,
  type ReportResult,
} from './engine'
import type { WorkflowLibrary } from './library'
import type { PickInput } from './picks'
import { SuggestionRefused, type SuggestReason, type WorkflowSuggestions } from './suggestions'
import { questionOf, WAIT_FIELD } from './ask-user'
import { PICK_TOOL, REPORT_TOOL } from './prompts'

export const LIST_WORKFLOWS_TOOL = 'list_workflows'
export const GET_WORKFLOW_TOOL = 'get_workflow'
export const LIST_TASKS_TOOL = 'list_tasks'
export const GET_TASK_TOOL = 'get_task'
export const SUGGEST_WORKFLOW_TOOL = 'suggest_workflow'
export const REVOKE_WORKFLOW_SUGGESTION_TOOL = 'revoke_workflow_suggestion'
export const CREATE_WORKFLOW_TOOL = 'create_workflow'
export { PICK_TOOL, REPORT_TOOL }

/** The tools a step's session gets, and only it. */
export const STEP_TOOL_NAMES: readonly string[] = [REPORT_TOOL, PICK_TOOL]
/** Read-only inspection tools for workflows and workflow tasks. */
export const INSPECT_TOOL_NAMES: readonly string[] = [
  GET_WORKFLOW_TOOL,
  LIST_TASKS_TOOL,
  GET_TASK_TOOL,
]
/** The tools an ordinary session gets while agents may suggest workflows. */
export const SUGGEST_TOOL_NAMES: readonly string[] = [
  LIST_WORKFLOWS_TOOL,
  SUGGEST_WORKFLOW_TOOL,
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
]
export const WORKFLOW_TOOL_NAMES: readonly string[] = [
  ...SUGGEST_TOOL_NAMES,
  ...INSPECT_TOOL_NAMES,
  CREATE_WORKFLOW_TOOL,
  ...STEP_TOOL_NAMES,
]

const MAX_PICKS = 10
const OUTCOME_CHARS = 60
const ID_CHARS = 64
const TASK_LIST_DEFAULT = 30
const TASK_LIST_MAX = 100
const TASK_STATUS_FILTERS = ['all', 'running', 'queued', 'done', 'dropped', 'cancelled'] as const
type TaskStatusFilter = (typeof TASK_STATUS_FILTERS)[number]

const CHECKS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      check: { type: 'string' },
      ok: { type: 'boolean' },
      detail: { type: ['string', 'null'] },
    },
    required: ['check', 'ok', 'detail'],
  },
}

export const WORKFLOW_TOOLS: Tool[] = [
  {
    name: LIST_WORKFLOWS_TOOL,
    title: 'List workflows',
    description:
      'Lists usable library and public Marketplace workflows (roles, permissions, allowlists). ' +
      'Use only when asked for a workflow or for very large multi-part work.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    // 它和 suggest_workflow 都不预先加载：Claude Code 每次请求都要带上预加载工具的完整 schema，
    // 而建议 workflow 只在少数回合发生。对照实测（Sonnet、Opus 共 60 次）中，按需加载时 agent
    // 读完 kettu-workflows 后照样找到并调用它们，建议率与预先加载相同，没有因缺 schema 失败的调用。
  },
  {
    name: GET_WORKFLOW_TOOL,
    title: 'Inspect a workflow',
    description:
      'Reads one workflow definition in read-only detail (from the user library, your session ' +
      'drafts, or public Marketplace): limits, every step role, permission cap/pin metadata, ' +
      'file allowlists (allowed_paths), pinned agent/model overrides, tools, and routing.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: 'Workflow id from list_workflows, create_workflow, or list_tasks.',
        },
      },
      required: ['workflow_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: LIST_TASKS_TOOL,
    title: 'List workflow tasks',
    description:
      'Reads a read-only ledger of workflow tasks visible to this session or Bot — including ' +
      'running, queued/waiting, completed, dropped, and cancelled tasks — with task permission ' +
      'policy, step role/permission metadata, queued step counts, and duplicate-task detection.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...TASK_STATUS_FILTERS],
          description: 'Optional status filter (all, running, queued, done, dropped, cancelled).',
        },
        workflow_id: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: 'Optional workflow id filter.',
        },
        include_archived: {
          type: 'boolean',
          default: false,
          description: 'Include archived tasks (default false).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: TASK_LIST_MAX,
          default: TASK_LIST_DEFAULT,
          description: `Max tasks returned (default ${TASK_LIST_DEFAULT}, max ${TASK_LIST_MAX}).`,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: GET_TASK_TOOL,
    title: 'Inspect a workflow task',
    description:
      'Reads one workflow task in read-only detail (including terminated, cancelled, dropped, ' +
      'and queued tasks): task permission policy, every step role, effective permission mode, ' +
      'allowed_paths, active/queued/waiting rounds, deliverables, and related active/queued ' +
      'duplicate tasks for the same workflow.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: 'Task id from list_tasks or a workflow completion/termination receipt.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: SUGGEST_WORKFLOW_TOOL,
    title: 'Suggest a workflow',
    description:
      'Shows a workflow approval card (from list_workflows or create_workflow); nothing runs ' +
      'until Start. Replaces unstarted cards. Wait while it is pending.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: {
          type: 'string',
          maxLength: ID_CHARS,
          description: 'Id from list_workflows or create_workflow.',
        },
        task: {
          type: 'string',
          minLength: 1,
          maxLength: TASK_TEXT_CHARS,
          description: 'Self-contained requirement for every step.',
        },
        reason: {
          type: 'string',
          enum: ['user_asked', 'very_large'],
          description:
            'user_asked: asked for a workflow, stage approval, or multi-agent stages (not just ' +
            'multi-step/tests/release). very_large: splits into separately accepted parts (not ' +
            'the same change on web+mobile or bug fix+release).',
        },
        title: {
          type: 'string',
          maxLength: TASK_TITLE_CHARS,
          description: 'Optional short task name.',
        },
      },
      required: ['workflow_id', 'task', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: REVOKE_WORKFLOW_SUGGESTION_TOOL,
    title: 'Revoke a workflow suggestion card',
    description:
      'Invalidates an unstarted workflow suggestion card in this session so its Start button is ' +
      'locked while keeping a read-only record in the thread. Pass suggestion_id to revoke a ' +
      'specific card, or omit it to revoke all unstarted workflow suggestion cards in this session.',
    inputSchema: {
      type: 'object',
      properties: {
        suggestion_id: {
          type: 'string',
          maxLength: ID_CHARS,
          description:
            'Optional workflow suggestion card id (e.g. wfs-...). Omit to revoke all unstarted suggestion cards in this session.',
        },
        reason: {
          type: 'string',
          maxLength: PICK_REASON_CHARS,
          description: 'Optional short reason shown on the invalidated card.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CREATE_WORKFLOW_TOOL,
    title: 'Write a workflow',
    description:
      'Writes a workflow as YAML (format: 2; format: 1 is also accepted for backward compatibility). ' +
      "By default it is for the requirement at hand: Kettu keeps it outside the user's library and " +
      'gives its id for suggest_workflow. With keep, when the user asked for a workflow to keep, ' +
      'the user sees a card that saves it to their library; in Full access and Auto it is saved ' +
      'and approved at once, with Undo in the thread. A file with problems is refused with ' +
      'each problem and where it is; fix them and call again. ' +
      'Format (`format: 2`): `format: 2`, `name`, optional `short_name` (compact prefix for flat views), ' +
      '`description`, optional `when` (one line), optional `limits`: `{ send_back?, max_rounds?, max_minutes? }`, ' +
      'optional `locales`, and `steps` in order, the first being the start. ' +
      'A step has `id` (kebab-case), `name`, optional `prefix` (immutable node title prefix, e.g. `01 Research`), ' +
      '`mode` (`auto` default, `input` waits for user text/attachments/choices and triggers downstream, ' +
      '`collab` multi-turn user-agent collaboration with an explicit Complete button, `review` pauses for user approval or send-back), ' +
      'optional `output` (`note` default or `document`), `prompt`, optional `input` (for `mode: input`: `{ placeholder?, allow_attachments?, required?, choices? }`), ' +
      'and routing via EITHER `next` (step id, `[step1, step2]` parallel list, `done` or `dropped`) OR ' +
      '`branches` (`[{ label, to?, end?, limit? }]`). Optional `options` holds low-frequency engineering settings: ' +
      '`review_of`, `tools` (`mcp`, `skills`), `host`, `project`, `role`, `model_hint`, ' +
      '`permission` (`read-only`, `ask`, `accept-edits`, `auto`; narrows only, never `full-access`), ' +
      'and `allowed_paths` (relative file/folder edit allowlist, with `*`, `**` and `?`; the workflow stops ' +
      'after a step that changed files outside it). Never name an agent, harness or model.',
    inputSchema: {
      type: 'object',
      properties: {
        yaml: { type: 'string', minLength: 1, maxLength: WORKFLOW_FILE_BYTES },
        keep: {
          type: 'boolean',
          description: 'The user asked for a workflow to keep in their library; false by default.',
        },
      },
      required: ['yaml'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: REPORT_TOOL,
    title: 'Report the step',
    description:
      'Reports that your workflow step is done, with one of its outcomes and what it hands in. Kettu ' +
      'checks the report and refuses it with what to fix; when it is accepted, Kettu moves the ' +
      'task. When the result asks you to pick who does the next steps, call pick_step_agents. When ' +
      'you cannot go on without the user, pass only waiting_for_user and end your turn.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: {
          type: 'string',
          maxLength: OUTCOME_CHARS,
          description: "One of the step's outcomes, as your first message lists them.",
        },
        [WAIT_FIELD]: {
          type: 'string',
          maxLength: QUESTION_CHARS,
          description:
            'In place of a report: what you ask the user, such as to approve an action. The step ' +
            'stays open until they reply in this session.',
        },
        note: { type: 'string', maxLength: REPORT_NOTE_CHARS },
        artifact_id: {
          type: 'string',
          maxLength: ID_CHARS,
          description: 'The document artifact the step hands in, when it hands in a document.',
        },
        deliverables: {
          type: 'array',
          maxItems: MAX_STEP_DELIVERABLES,
          description:
            'What the step made for the user beyond its document, which the task lists when it ' +
            'ends: a file, such as an installer, by its path, absolute or from your folder, or a ' +
            "link to where the work went, such as a store's build page. Leave out pull requests " +
            'and documents, which Kettu lists by itself.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: DELIVERABLE_TITLE_CHARS },
              detail: {
                type: 'string',
                maxLength: DELIVERABLE_DETAIL_CHARS,
                description: 'A short fact beside the title, such as the platforms or build.',
              },
              path: { type: 'string', minLength: 1, maxLength: DELIVERABLE_PATH_CHARS },
              url: { type: 'string', minLength: 1, maxLength: DELIVERABLE_URL_CHARS },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        accepted: { type: 'boolean' },
        checks: CHECKS_SCHEMA,
        next: { type: 'object' },
        facts: { type: ['object', 'null'] },
      },
      required: ['accepted', 'checks', 'next', 'facts'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true },
  },
  {
    name: PICK_TOOL,
    title: 'Pick who does the next steps',
    description:
      'Picks the agent, model and effort for each step your report listed, from the facts it ' +
      "gave: the user's task prompt complexity, what each step and its hint need (a role's " +
      "suggestions are only hints), the task's inherited main-session model and effort, the " +
      "agents you may pick with their models, efforts and plan limits, Kettu's notes on the " +
      'models and who did the step before. Infer whether a step needs a faster or stronger model ' +
      'directly from the user prompt and step hint. Omit model and effort (or pass null) to ' +
      'inherit the main session model and effort when offered by the chosen agent, or fall back to ' +
      'its configured/default model; only pass model or effort to override them for that step. ' +
      'Give a one-line reason for each. Kettu checks that each pick can run, never whether it is ' +
      'a good one; a refused pick says why.',
    inputSchema: {
      type: 'object',
      properties: {
        picks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PICKS,
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', maxLength: ID_CHARS },
              agent: { type: 'string', maxLength: ID_CHARS, description: 'An agent id.' },
              model: {
                type: 'string',
                maxLength: 200,
                description:
                  'Optional model override; omit or pass null to inherit the main session model ' +
                  'when offered by the chosen agent, or fall back to its default model.',
              },
              effort: {
                type: 'string',
                maxLength: 64,
                description:
                  'Optional effort override; omit or pass null to inherit the main session ' +
                  'effort when offered for that model.',
              },
              reason: { type: 'string', minLength: 1, maxLength: PICK_REASON_CHARS },
            },
            required: ['step', 'agent', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['picks'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        accepted: { type: 'boolean' },
        checks: { type: 'array' },
        next: { type: 'object' },
      },
      required: ['accepted', 'checks', 'next'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true },
  },
]

export function isWorkflowToolName(name: string): boolean {
  return WORKFLOW_TOOL_NAMES.includes(name)
}

/**
 * The structured content of a workflow tool's call as a harness passed it on, Claude Code as JSON
 * text, for the call's card; the facts a report gives to pick from stay in the call's text.
 */
export function workflowToolStructured(
  tool: string,
  structured: unknown,
): Record<string, unknown> | undefined {
  if (!isWorkflowToolName(tool)) return undefined
  let value = structured
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const kept = { ...(value as Record<string, unknown>) }
  delete kept.facts
  return kept
}

export interface WorkflowCallOptions {
  /** MCP 请求取消或客户端断连触发的取消信号。 */
  signal?: AbortSignal
  /** 服务端单次调用超时上限（毫秒），目前用于 `report_step`。 */
  timeoutMs?: number
}

export interface WorkflowToolsDeps {
  library: Pick<WorkflowLibrary, 'list' | 'suggest'>
  marketplace: Pick<MarketCommunityService, 'publicWorkflows'>
  suggestions: Pick<
    WorkflowSuggestions,
    'suggest' | 'draft' | 'keep' | 'revoke' | 'revokeSession'
  > &
    Partial<Pick<WorkflowSuggestions, 'inspectDraft'>>
  /** Optional read-only task ledger access for `list_tasks` and `get_task`. */
  tasks?: {
    list(): TaskSummary[]
    get(taskId: string): TaskView
    /** Settles any overdue duration circuit breakers before reading task snapshots. */
    syncBreakers?(): Promise<void>
    /**
     * Authoritative caller isolation check for workflow tasks. When omitted, defaults to tasks
     * originated from `caller.sessionId` or matching `caller.project`.
     */
    canAccess?(caller: Caller, task: Pick<TaskSummary, 'id' | 'projectPath' | 'from'>): boolean
  }
  report(sessionId: string, input: ReportInput, options?: ReportOptions): Promise<ReportResult>
  pick(sessionId: string, picks: PickInput[]): Promise<PickResult>
  /** The session works for a workflow step. */
  isStep(sessionId: string): boolean
  /** The agent of a session Kettu has. */
  agentOf(sessionId: string): AgentId | null
  /** Host platform for path comparisons; defaults to `process.platform`. */
  platform?: Platform
  /** Workflow 功能总开关（#2853）；未提供时默认开启。 */
  enabled?(): boolean
  /** Whether Kettu's shared gate lets the session approve workflows at the moment of the call. */
  approvesWorkflows?(sessionId: string): boolean
  /**
   * Saves a workflow the agent wrote to the user's library, approved, and records it in the thread
   * with Undo: what keep does in place of the card when the gate passes. Null when it cannot.
   */
  saveApproved?(
    sessionId: string,
    text: string,
  ): Promise<ApprovedWorkflowNotice | { problems: WorkflowProblem[] } | null>
}

type ErrorCode = 'invalid' | 'not_allowed' | 'not_found' | 'timeout' | 'cancelled'

class WorkflowToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WorkflowToolError'
  }
}

function failure(error: WorkflowToolError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  }
}

function objectOf(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new WorkflowToolError('invalid', 'The arguments must be an object.')
  }
  const extra = Object.keys(input).find((key) => !allowed.includes(key))
  if (extra !== undefined) throw new WorkflowToolError('invalid', `Unknown argument ${extra}.`)
  return input as Record<string, unknown>
}

function text(o: Record<string, unknown>, key: string, max: number, required: boolean) {
  const value = o[key]
  if (value === undefined || value === null) {
    if (required) throw new WorkflowToolError('invalid', `${key} is required.`)
    return null
  }
  if (typeof value !== 'string') throw new WorkflowToolError('invalid', `${key} must be a string.`)
  if (value.length > max) throw new WorkflowToolError('invalid', `${key} is longer than ${max}.`)
  if (required && value.trim() === '') throw new WorkflowToolError('invalid', `${key} is empty.`)
  return value
}

function result(text: string, structured: Record<string, unknown>, error = false): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
    ...(error ? { isError: true } : {}),
  }
}

function workflowListing(
  workflow: Parameters<typeof workflowText>[0] & {
    steps: (Pick<WorkflowStep, 'id' | 'name' | 'by' | 'youReview'> &
      Partial<
        Pick<
          WorkflowStep,
          | 'prefix'
          | 'mode'
          | 'output'
          | 'interactive'
          | 'handIn'
          | 'role'
          | 'permission'
          | 'allowedPaths'
          | 'host'
          | 'project'
        >
      >)[]
  },
  locale: string,
  pins?: Readonly<Record<string, StepPick>>,
) {
  const { name, description, when } = workflowText(workflow, locale)
  return {
    name,
    short_name: workflowShortName(workflow, locale),
    description,
    when: when ?? null,
    steps: workflow.steps.map((step) => {
      const pin = pins?.[step.id]
      const host = pin?.host ?? step.host ?? null
      const project = pin?.project ?? step.project ?? null
      return {
        id: step.id,
        name: stepName(workflow, step.id, locale),
        prefix: stepPrefixOf(workflow, step.id, locale),
        mode: stepModeOf(step),
        output: step.output ?? (step.handIn === 'document' ? 'document' : 'note'),
        by: step.by,
        you_review: step.youReview,
        role: step.role ?? null,
        permission: pin?.permissionMode ?? step.permission ?? 'inherit',
        ...(pin?.agentId ? { pinned_agent: pin.agentId } : {}),
        ...(step.allowedPaths && step.allowedPaths.length > 0
          ? { allowed_paths: [...step.allowedPaths] }
          : {}),
        ...(host ? { host } : {}),
        ...(project ? { project } : {}),
      }
    }),
  }
}

function resolveTaskPermissionSummary(policy: TaskPermissionPolicy | null | undefined) {
  if (!policy) return null
  return {
    source: policy.source,
    level: policy.level,
    agent_id: policy.agentId ?? null,
    mode: policy.mode ?? null,
    read_only: policy.readOnly === true,
    effective: policy.readOnly ? 'read-only' : (policy.level ?? policy.mode ?? 'inherit'),
  }
}

function resolveTaskStepPermission(
  step: WorkflowStep,
  taskPolicy: TaskPermissionPolicy | null | undefined,
  taskPin: StepPick | undefined,
  workflowPin: StepPick | undefined,
) {
  const pinOverride =
    taskPin?.permissionMode !== undefined
      ? taskPin.permissionMode
      : workflowPin?.permissionMode !== undefined
        ? workflowPin.permissionMode
        : null
  const taskLevel = taskPolicy?.readOnly ? 'read-only' : (taskPolicy?.level ?? 'inherit')
  let effective: string
  if (pinOverride !== null) {
    effective = pinOverride
  } else if (step.permission) {
    const narrowed = narrowTaskPermissionPolicy(taskPolicy ?? null, {
      level: stepPermissionCapMode(step.permission),
      ...(step.permission === 'read-only' ? { readOnly: true } : {}),
    })
    effective = narrowed?.readOnly ? 'read-only' : (narrowed?.level ?? step.permission)
  } else {
    effective = taskLevel
  }
  return {
    task_level: taskLevel,
    step_cap: step.permission ?? null,
    pin_override: pinOverride,
    effective,
  }
}

function formatStepPin(pin: StepPick | undefined) {
  if (!pin) return null
  return {
    agent: pin.agentId,
    model: pin.model,
    effort: pin.effort,
    ...(pin.fast !== undefined && !pin.serviceTier ? { fast: pin.fast } : {}),
    ...(pin.serviceTier ? { service_tier: pin.serviceTier } : {}),
    ...(pin.permissionMode !== undefined ? { permission_mode: pin.permissionMode } : {}),
    ...(pin.host !== undefined ? { host: pin.host } : {}),
    ...(pin.project !== undefined ? { project: pin.project } : {}),
  }
}

function isTaskQueued(view: Pick<TaskView, 'status' | 'rounds' | 'waiting'>): boolean {
  if (view.status !== 'running') return false
  return view.rounds.some((round) => round.state === 'queued') || view.waiting.length > 0
}

function queuedStepIdsOf(view: Pick<TaskView, 'rounds' | 'waiting'>): string[] {
  const ids = new Set<string>()
  for (const round of view.rounds) {
    if (round.state === 'queued') ids.add(round.stepId)
  }
  for (const waiting of view.waiting) ids.add(waiting.stepId)
  return [...ids]
}

function isoTime(ms: number | null | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** The files and links a report hands over, each a path or an http(s) URL. */
export function deliverablesOf(value: unknown): StepDeliverable[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length > MAX_STEP_DELIVERABLES) {
    throw new WorkflowToolError(
      'invalid',
      `deliverables must list at most ${MAX_STEP_DELIVERABLES} files or links.`,
    )
  }
  return value.map((item, i): StepDeliverable => {
    const o = objectOf(item, ['title', 'detail', 'path', 'url'])
    const where = `deliverables[${i}]`
    const title = text(o, 'title', DELIVERABLE_TITLE_CHARS, true)!.trim()
    const detail = text(o, 'detail', DELIVERABLE_DETAIL_CHARS, false)?.trim() || null
    const file = text(o, 'path', DELIVERABLE_PATH_CHARS, false)?.trim() || null
    const url = text(o, 'url', DELIVERABLE_URL_CHARS, false)?.trim() || null
    if ((file === null) === (url === null)) {
      throw new WorkflowToolError('invalid', `${where} needs a path or a url, not both.`)
    }
    if (url !== null) {
      const protocol = URL.parse(url)?.protocol
      if (protocol !== 'https:' && protocol !== 'http:') {
        throw new WorkflowToolError('invalid', `${where}.url must be an http(s) URL.`)
      }
      return { kind: 'link', title, detail, url }
    }
    return { kind: 'file', title, detail, path: file! }
  })
}

function checksText(lines: { check: string; ok: boolean; detail: string | null }[]): string {
  return lines
    .filter((line) => !line.ok)
    .map((line) => `- ${line.detail ?? line.check}`)
    .join('\n')
}

function stepSubject(steps: readonly string[]): { subject: string; plural: boolean } {
  if (steps.length === 0) return { subject: 'The next step', plural: false }
  if (steps.length === 1) return { subject: `Next step ${steps[0]}`, plural: false }
  return { subject: `Next steps ${steps.join(', ')}`, plural: true }
}

function formatStartClause(steps: readonly string[]): string {
  if (steps.length === 0) return 'Kettu started the next step.'
  const label = steps.length === 1 ? 'next step' : 'next steps'
  return `Kettu started the ${label}: ${steps.join(', ')}.`
}

function formatWaitClause(wait: CheckNextWait): string {
  const { subject, plural } = stepSubject(wait.steps)
  const verb = plural
    ? 'have not started yet and are waiting'
    : 'has not started yet and is waiting'
  const reason = wait.reason?.trim()
  if (reason) {
    const cleanReason = reason.replace(/\.+$/, '')
    const userHint =
      wait.needsUser === true
        ? plural
          ? ' User intervention is required before they can start.'
          : ' User intervention is required before it can start.'
        : wait.needsUser === false
          ? ' No user action is needed.'
          : ''
    return `${subject} ${verb}: ${cleanReason}.${userHint}`
  }
  if (wait.needsUser === true) {
    return `${subject} ${verb} for user intervention before starting.`
  }
  return `${subject} ${verb} for other parallel branches to finish before starting (no user action needed).`
}

function formatPersonClause(steps: readonly string[]): string {
  const { subject, plural } = stepSubject(steps)
  const verb = plural ? 'are waiting' : 'is waiting'
  return `${subject} ${verb} for user input before the task can continue.`
}

function formatAcceptedNext(
  prefix: 'Report accepted.' | 'Picked.' | 'Asked.',
  next: CheckNext,
  facts: ReportResult['facts'] = null,
): string {
  switch (next.kind) {
    case 'user':
      return (
        `${prefix} Kettu shows the user your question. End your turn now: this step stays open, ` +
        'and their reply comes here as your next message.'
      )
    case 'pick':
      return prefix === 'Picked.'
        ? `Picked. Still to pick: ${next.steps.join(', ')}.`
        : `Report accepted. Now pick who does ${next.steps.join(', ')} with ${PICK_TOOL}, ` +
            `from these facts:\n${JSON.stringify(facts)}`
    case 'start':
      return `${prefix} ${formatStartClause(next.steps)} You are done.`
    case 'wait':
      return `${prefix} ${formatWaitClause(next)} Your step is done.`
    case 'person':
      return `${prefix} ${formatPersonClause(next.steps)} Your step is done.`
    case 'mixed': {
      const clauses: string[] = []
      if (next.started && next.started.length > 0) {
        clauses.push(formatStartClause(next.started))
      }
      if (next.waiting && next.waiting.steps.length > 0) {
        clauses.push(formatWaitClause(next.waiting))
      }
      if (next.person && next.person.length > 0) {
        clauses.push(formatPersonClause(next.person))
      }
      if (clauses.length === 0) return `${prefix} Your step is done.`
      return `${prefix} ${clauses.join(' ')} Your step is done.`
    }
    case 'review':
      return `${prefix} The user reviews what you handed in; your step is done for now.`
    case 'end':
      return `${prefix} The task ends as ${next.end}; you are done.`
    case 'stuck':
      return (
        `${prefix.slice(0, -1)}, but this arrow back was taken as often as it may be; ` +
        'the task waits for the user. You are done for now.'
      )
    case 'stop':
      return `${prefix} This step is closed; stop now and do not report again.`
    case 'retry':
      return `${prefix.slice(0, -1)}, but another action is needed before the task can continue.`
    default: {
      const exhaustive: never = next
      return `${prefix} Next state: ${String(exhaustive)}.`
    }
  }
}

/**
 * 为 `report_step` 的底层调用提供外层取消与超时兜底：
 * 真实 `TaskEngine.report` 会在 `timeoutMs` 精准抛出带阶段的 `ReportAbortError`；
 * 若底层实现未响应超时或取消，此处再加 25ms 余量兜底，防止 MCP 工具静默挂起。
 */
async function awaitReportWithGuard(
  promise: Promise<ReportResult>,
  options: ReportOptions,
): Promise<ReportResult> {
  const signal = options.signal
  if (signal?.aborted) {
    promise.catch(() => {})
    throw new ReportAbortError(
      'cancelled',
      'preflight',
      'report_step was cancelled before execution started.',
    )
  }
  const effectiveTimeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_REPORT_TIMEOUT_MS
  promise.catch(() => {})
  return await new Promise<ReportResult>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new ReportAbortError(
          'cancelled',
          'commit',
          'report_step was cancelled while committing the step report. Check the step status before retrying.',
        ),
      )
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new ReportAbortError(
          'timeout',
          'commit',
          `report_step timed out after ${effectiveTimeoutMs}ms on the server. Please retry report_step.`,
        ),
      )
    }, effectiveTimeoutMs + 25)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

export class WorkflowTools {
  constructor(private readonly deps: WorkflowToolsDeps) {}

  /** Workflow 总开关是否开启。 */
  get enabled(): boolean {
    return this.deps.enabled ? this.deps.enabled() : true
  }

  /** Whether the user lets agents suggest workflows, which lists the tools for it. */
  get suggests(): boolean {
    return this.enabled && this.deps.library.suggest
  }

  /** 判断指定会话是否属于工作流步骤会话。 */
  isStep(sessionId: string): boolean {
    return this.deps.isStep(sessionId)
  }

  /** 计算共享目录授权下所有活跃会话的工作流工具暴露形态，用于检测步骤会话加入或离开。 */
  folderExposure(sessionIds: Iterable<string>): 'ordinary' | 'step' | 'mixed' {
    let hasStep = false
    let hasOrdinary = false
    for (const id of sessionIds) {
      if (this.deps.isStep(id)) hasStep = true
      else hasOrdinary = true
      if (hasStep && hasOrdinary) return 'mixed'
    }
    return hasStep ? 'step' : 'ordinary'
  }

  /**
   * 共享目录授权（如 OpenCode）的 `tools/list` 工作流工具列表：
   * - 仅普通会话时列出普通工作流工具；
   * - 仅步骤会话时列出步骤工具（`report_step` / `pick_step_agents`）；
   * - 两者共存时列出并集，实际调用时仍由 `call()` 按 `caller.sessionId` 严格鉴权隔离。
   */
  listedForSessions(sessionIds: Iterable<string>): Tool[] {
    const exposure = this.folderExposure(sessionIds)
    if (exposure === 'ordinary') return this.listed(null)
    if (exposure === 'step') {
      return WORKFLOW_TOOLS.filter((tool) => STEP_TOOL_NAMES.includes(tool.name))
    }
    const ordinaryNames = new Set(this.listed(null).map((tool) => tool.name))
    return WORKFLOW_TOOLS.filter(
      (tool) => ordinaryNames.has(tool.name) || STEP_TOOL_NAMES.includes(tool.name),
    )
  }

  /** The tools the session sees: a step's own two, or the others. */
  listed(sessionId: string | null): Tool[] {
    if (sessionId !== null && this.deps.isStep(sessionId)) {
      return WORKFLOW_TOOLS.filter((tool) => STEP_TOOL_NAMES.includes(tool.name))
    }
    if (!this.enabled) return []
    const hasTasks = this.deps.tasks !== undefined
    return WORKFLOW_TOOLS.filter(
      (tool) =>
        tool.name === CREATE_WORKFLOW_TOOL ||
        tool.name === GET_WORKFLOW_TOOL ||
        (hasTasks && (tool.name === LIST_TASKS_TOOL || tool.name === GET_TASK_TOOL)) ||
        (this.suggests && SUGGEST_TOOL_NAMES.includes(tool.name)),
    )
  }

  async call(
    caller: Caller,
    name: string,
    input: unknown,
    options?: WorkflowCallOptions,
  ): Promise<CallToolResult> {
    try {
      if (caller.subagent) {
        throw new WorkflowToolError(
          'not_allowed',
          'Only the main agent of a session uses the workflow tools.',
        )
      }
      const step = this.deps.isStep(caller.sessionId)
      if (STEP_TOOL_NAMES.includes(name)) {
        if (!step) {
          throw new WorkflowToolError(
            'not_allowed',
            `${name} is only for the session of a workflow step.`,
          )
        }
        return name === REPORT_TOOL
          ? await this.report(caller.sessionId, input, options)
          : await this.pick(caller.sessionId, input)
      }
      if (step) {
        throw new WorkflowToolError(
          'not_allowed',
          `A step's session reports with ${REPORT_TOOL} only.`,
        )
      }
      switch (name) {
        case LIST_WORKFLOWS_TOOL:
          return await this.list(input)
        case GET_WORKFLOW_TOOL:
          return await this.getWorkflow(caller, input)
        case LIST_TASKS_TOOL:
          return await this.listTasks(caller, input)
        case GET_TASK_TOOL:
          return await this.getTask(caller, input)
        case SUGGEST_WORKFLOW_TOOL:
          return await this.suggest(caller.sessionId, input)
        case REVOKE_WORKFLOW_SUGGESTION_TOOL:
          return await this.revokeSuggestion(caller.sessionId, input)
        case CREATE_WORKFLOW_TOOL:
          return await this.create(caller.sessionId, input)
        default:
          throw new Error(`Unknown tool ${name}`)
      }
    } catch (error) {
      if (error instanceof WorkflowToolError) return failure(error)
      if (error instanceof ReportAbortError) {
        return {
          content: [{ type: 'text', text: error.message }],
          structuredContent: { code: error.code, stage: error.stage, message: error.message },
          isError: true,
        }
      }
      if (error instanceof SuggestionRefused) {
        return failure(
          new WorkflowToolError(
            error.code === 'not_found' ? 'not_found' : 'not_allowed',
            error.message,
          ),
        )
      }
      if (error instanceof HostError)
        return failure(new WorkflowToolError('invalid', error.message))
      throw error
    }
  }

  private async usable(): Promise<WorkflowEntry[]> {
    if (!this.deps.library.suggest) {
      throw new WorkflowToolError('not_allowed', 'The user turned off workflow suggestions.')
    }
    return (await this.deps.library.list()).filter(usableWorkflow)
  }

  private async list(input: unknown): Promise<CallToolResult> {
    objectOf(input ?? {}, [])
    const entries = await this.usable()
    const { items, status } = await this.deps.marketplace.publicWorkflows()
    const locale = currentLocale()
    const installs = new Map(items.map((item) => [item.id, item.installs]))
    const library = entries.map((entry) => {
      const origin = entry.origin?.kind === 'community' ? entry.origin : null
      return {
        id: entry.id,
        ...workflowListing(entry.workflow!, locale, entry.pins),
        publisher: origin?.handle ?? null,
        official: origin?.official ?? false,
        installs: origin ? (installs.get(origin.listingId) ?? null) : null,
        version: origin?.version ?? null,
      }
    })
    const marketplace = items.map((item) => ({
      id: kettuId(item.id),
      ...(item.workflow
        ? workflowListing(item.workflow, locale)
        : {
            name: item.name,
            description: item.description,
            when: null,
            steps: (item.steps ?? []).map((name) => ({ name })),
          }),
      publisher: item.handle,
      official: item.official,
      installs: item.installs,
      version: item.version,
    }))
    const listed = { library, marketplace, marketplace_status: status }
    const why =
      status === 'signed_out'
        ? 'Kettu’s Marketplace catalog is turned off on this host.'
        : status === 'unavailable'
          ? 'The Kettu Marketplace workflow catalog is unavailable.'
          : ''
    return result(why ? `${why}\n${JSON.stringify(listed)}` : JSON.stringify(listed), listed)
  }

  private get platform(): Platform {
    return this.deps.platform ?? (process.platform as Platform)
  }

  private canAccessTask(
    caller: Caller,
    task: Pick<TaskSummary, 'id' | 'projectPath' | 'from'>,
  ): boolean {
    if (this.deps.tasks?.canAccess) return this.deps.tasks.canAccess(caller, task)
    if (task.from?.sessionId === caller.sessionId) return true
    if (caller.project !== '' && samePath(task.projectPath, caller.project, this.platform)) {
      return true
    }
    return false
  }

  private visibleTaskViews(caller: Caller): TaskView[] {
    if (!this.deps.tasks) return []
    const views: TaskView[] = []
    for (const summary of this.deps.tasks.list()) {
      if (!this.canAccessTask(caller, summary)) continue
      try {
        views.push(this.deps.tasks.get(summary.id))
      } catch {
        // Task was removed concurrently while listing; skip cleanly.
      }
    }
    return views
  }

  private async getWorkflow(caller: Caller, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input, ['workflow_id'])
    const workflowId = text(o, 'workflow_id', ID_CHARS, true)!.trim()
    const locale = currentLocale()

    type InspectableStep = Pick<WorkflowStep, 'id' | 'name' | 'by' | 'youReview'> &
      Partial<Omit<WorkflowStep, 'id' | 'name' | 'by' | 'youReview'>>
    type InspectableWorkflow = Pick<Workflow, 'name' | 'description' | 'when' | 'locales'> &
      Partial<
        Pick<
          Workflow,
          'shortName' | 'sendBackLimit' | 'parallel' | 'maxRounds' | 'maxDurationMinutes'
        >
      > & {
        steps: InspectableStep[]
      }

    const formatDetail = (params: {
      id: string
      workflow: InspectableWorkflow
      source: string
      approval: string
      usable: boolean
      pins?: Readonly<Record<string, StepPick>>
      publisher?: string | null
      official?: boolean
      version?: string | null
    }): CallToolResult => {
      const { id, workflow, source, approval, usable, pins } = params
      const { name, description, when } = workflowText(workflow, locale)
      const steps = workflow.steps.map((step) => {
        const pin = pins?.[step.id]
        const stepCap = step.permission ?? null
        const pinOverride = pin?.permissionMode ?? null
        const effectivePerm = pinOverride ?? stepCap ?? 'inherit'
        return {
          id: step.id,
          name: stepName(workflow, step.id, locale),
          prefix: stepPrefixOf(workflow, step.id, locale),
          mode: stepModeOf(step),
          output: step.output ?? (step.handIn === 'document' ? 'document' : 'note'),
          by: step.by,
          you_review: step.youReview,
          role: step.role ?? null,
          permission: {
            step_cap: stepCap,
            pin_override: pinOverride,
            effective: effectivePerm,
          },
          allowed_paths: step.allowedPaths ? [...step.allowedPaths] : [],
          pin: formatStepPin(pin),
          host: pin?.host ?? step.host ?? null,
          project: pin?.project ?? step.project ?? null,
          review_of: step.reviewOf ? [...step.reviewOf] : [],
          tools: step.tools
            ? { mcp: [...step.tools.mcp], skills: [...step.tools.skills] }
            : { mcp: [], skills: [] },
          outcomes: (step.outcomes ?? []).map((outcome) => ({
            name: outcome.name,
            to: [...outcome.to],
            end: outcome.end,
            limit: outcome.limit,
          })),
        }
      })
      const detail = {
        id,
        name,
        short_name: workflowShortName(workflow, locale),
        description,
        when: when ?? null,
        source,
        approval,
        usable,
        ...(params.publisher !== undefined ? { publisher: params.publisher } : {}),
        ...(params.official !== undefined ? { official: params.official } : {}),
        ...(params.version !== undefined ? { version: params.version } : {}),
        limits: {
          send_back: workflow.sendBackLimit ?? null,
          parallel: workflow.parallel ?? MAX_TASK_STEPS,
          max_rounds: workflow.maxRounds ?? null,
          max_duration_minutes: workflow.maxDurationMinutes ?? null,
        },
        steps,
      }
      const stepLines = steps.map((step) => {
        const meta = [
          `mode=${step.mode}`,
          `by=${step.by}`,
          `permission=${step.permission.effective}`,
          ...(step.role ? [`role=${step.role}`] : []),
          ...(step.pin ? [`pinned_agent=${step.pin.agent}`] : []),
          ...(step.allowed_paths.length > 0
            ? [`allowed_paths=${step.allowed_paths.join(', ')}`]
            : []),
          ...(step.host ? [`host=${step.host}`] : []),
        ]
        return `- ${step.name} (${step.id}: ${meta.join(', ')})`
      })
      const header = `Workflow "${name}" (id: ${id}, source: ${source}, approval: ${approval}, steps: ${steps.length})`
      const textOut = [
        header,
        ...(description ? [description] : []),
        ...(stepLines.length > 0 ? ['Steps:', ...stepLines] : []),
      ].join('\n')
      return result(textOut, { workflow: detail })
    }

    // 1. Check the user's library (including pins and approval state).
    const entries = await this.deps.library.list()
    const own = entries.find((entry) => entry.id === workflowId)
    if (own && own.workflow) {
      const origin = own.origin?.kind === 'community' ? own.origin : null
      return formatDetail({
        id: own.id,
        workflow: own.workflow,
        source: own.source,
        approval: own.approval,
        usable: usableWorkflow(own),
        pins: own.pins,
        publisher: origin?.handle ?? null,
        official: origin?.official ?? false,
        version: origin?.version ?? null,
      })
    }

    // 2. Check drafts owned by this session (or snapshotted on a task visible to this caller).
    if (this.deps.suggestions.inspectDraft) {
      const draft = await this.deps.suggestions.inspectDraft(caller.sessionId, workflowId)
      if (draft) {
        return formatDetail({
          id: draft.id,
          workflow: draft.workflow,
          source: 'draft',
          approval: 'draft',
          usable: true,
        })
      }
    }
    const taskMatch = this.visibleTaskViews(caller).find((view) => view.workflowId === workflowId)
    if (taskMatch) {
      return formatDetail({
        id: taskMatch.workflowId,
        workflow: taskMatch.workflow,
        source: 'task_snapshot',
        approval: 'approved',
        usable: true,
        pins: taskMatch.pins,
      })
    }

    // 3. Check public Marketplace catalog.
    const listingId = listingIdOf(workflowId) ?? workflowId
    const { items } = await this.deps.marketplace.publicWorkflows()
    const marketItem = items.find(
      (item) => item.id === listingId || kettuId(item.id) === workflowId,
    )
    if (marketItem?.workflow) {
      return formatDetail({
        id: kettuId(marketItem.id),
        workflow: marketItem.workflow,
        source: 'marketplace',
        approval: 'marketplace',
        usable: true,
        publisher: marketItem.handle,
        official: marketItem.official,
        version: marketItem.version,
      })
    }

    throw new WorkflowToolError(
      'not_found',
      `No workflow "${workflowId}" was found in your library, session drafts, visible tasks, or public Marketplace.`,
    )
  }

  private async listTasks(caller: Caller, input: unknown): Promise<CallToolResult> {
    if (!this.deps.tasks) {
      throw new WorkflowToolError(
        'not_allowed',
        'Workflow task inspection is unavailable in this session.',
      )
    }
    await this.deps.tasks.syncBreakers?.()
    const o = objectOf(input ?? {}, ['status', 'workflow_id', 'include_archived', 'limit'])
    let statusFilter: TaskStatusFilter = 'all'
    if (o.status !== undefined && o.status !== null) {
      if (
        typeof o.status !== 'string' ||
        !(TASK_STATUS_FILTERS as readonly string[]).includes(o.status)
      ) {
        throw new WorkflowToolError(
          'invalid',
          `status must be one of: ${TASK_STATUS_FILTERS.join(', ')}.`,
        )
      }
      statusFilter = o.status as TaskStatusFilter
    }
    const workflowFilter = text(o, 'workflow_id', ID_CHARS, false)?.trim() || null
    let includeArchived = false
    if (o.include_archived !== undefined && o.include_archived !== null) {
      if (typeof o.include_archived !== 'boolean') {
        throw new WorkflowToolError('invalid', 'include_archived must be true or false.')
      }
      includeArchived = o.include_archived
    }
    let limit = TASK_LIST_DEFAULT
    if (o.limit !== undefined && o.limit !== null) {
      if (
        typeof o.limit !== 'number' ||
        !Number.isInteger(o.limit) ||
        o.limit < 1 ||
        o.limit > TASK_LIST_MAX
      ) {
        throw new WorkflowToolError(
          'invalid',
          `limit must be a whole number from 1 to ${TASK_LIST_MAX}.`,
        )
      }
      limit = o.limit
    }

    const locale = currentLocale()
    const libraryEntries = await this.deps.library.list()
    const pinsByWorkflow = new Map(libraryEntries.map((entry) => [entry.id, entry.pins]))

    const scoped = this.visibleTaskViews(caller).filter((view) => {
      if (!includeArchived && view.archivedAt !== null) return false
      if (workflowFilter !== null && view.workflowId !== workflowFilter) return false
      return true
    })

    const activeByKey = new Map<string, TaskView[]>()
    for (const view of scoped) {
      if (view.status !== 'running' || view.archivedAt !== null) continue
      const key = `${view.workflowId}\0${view.projectPath}`
      const list = activeByKey.get(key)
      if (list) list.push(view)
      else activeByKey.set(key, [view])
    }

    const counts: Record<Exclude<TaskStatusFilter, 'all'> | 'total', number> = {
      total: scoped.length,
      running: 0,
      queued: 0,
      done: 0,
      dropped: 0,
      cancelled: 0,
    }
    for (const view of scoped) {
      counts[view.status as TaskStatus]++
      if (isTaskQueued(view)) counts.queued++
    }

    const filtered = scoped.filter((view) => {
      if (statusFilter === 'all') return true
      if (statusFilter === 'queued') return isTaskQueued(view)
      return view.status === statusFilter
    })

    const shown = filtered.slice(0, limit)
    const tasks = shown.map((view) => {
      const wfPins = pinsByWorkflow.get(view.workflowId)
      const stepSummaryById = new Map(view.steps.map((s) => [s.id, s]))
      const queued = isTaskQueued(view)
      const queuedSteps = queuedStepIdsOf(view)
      const activeGroup = activeByKey.get(`${view.workflowId}\0${view.projectPath}`) ?? []
      const duplicateActiveCount =
        view.status === 'running' && view.archivedAt === null
          ? Math.max(0, activeGroup.length - 1)
          : activeGroup.length
      return {
        id: view.id,
        title: view.title,
        workflow_id: view.workflowId,
        workflow_name: view.workflowName,
        project_path: view.projectPath,
        status: view.status,
        end: view.end,
        running: view.running,
        queued,
        queued_steps: queuedSteps,
        needs_you: view.needsYou,
        error: view.error,
        permission: resolveTaskPermissionSummary(view.permission),
        from_session_id: view.from?.sessionId ?? null,
        duplicate_active_count: duplicateActiveCount,
        archived: view.archivedAt !== null,
        created_at: isoTime(view.createdAt),
        updated_at: isoTime(view.updatedAt),
        ended_at: isoTime(view.endedAt),
        steps: view.workflow.steps.map((step) => {
          const sum = stepSummaryById.get(step.id)
          const perm = resolveTaskStepPermission(
            step,
            view.permission,
            view.pins[step.id],
            wfPins?.[step.id],
          )
          return {
            id: step.id,
            name: stepName(view.workflow, step.id, locale),
            state: sum?.state ?? 'not_reached',
            ...(sum?.heldByUser ? { held_by_user: sum.heldByUser } : {}),
            role: step.role ?? null,
            permission: perm.effective,
            agent:
              sum?.agentId ?? view.pins[step.id]?.agentId ?? wfPins?.[step.id]?.agentId ?? null,
            session_id: sum?.sessionId ?? null,
            rounds: sum?.rounds ?? 0,
            ...(step.allowedPaths && step.allowedPaths.length > 0
              ? { allowed_paths: [...step.allowedPaths] }
              : {}),
          }
        }),
      }
    })

    if (tasks.length === 0) {
      const suffix = statusFilter === 'all' ? '' : ` matching status "${statusFilter}"`
      return result(`No visible workflow tasks${suffix}.`, { tasks: [], counts })
    }

    const lines = tasks.map((task) => {
      const perm = task.permission?.effective ?? 'inherit'
      const meta = [
        `workflow=${task.workflow_id}`,
        `status=${task.status}`,
        `permission=${perm}`,
        ...(task.queued ? [`queued_steps=${task.queued_steps.join(',')}`] : []),
        ...(task.duplicate_active_count > 0
          ? [`duplicate_active=${task.duplicate_active_count}`]
          : []),
        ...(task.archived ? ['archived'] : []),
      ]
      return `- [${task.id}] ${task.title} (${meta.join(', ')})`
    })
    const header =
      `Workflow tasks (${counts.total} visible: ${counts.running} running, ${counts.queued} queued, ` +
      `${counts.done} done, ${counts.dropped} dropped, ${counts.cancelled} cancelled):`
    return result(`${header}\n${lines.join('\n')}`, { tasks, counts })
  }

  private async getTask(caller: Caller, input: unknown): Promise<CallToolResult> {
    if (!this.deps.tasks) {
      throw new WorkflowToolError(
        'not_allowed',
        'Workflow task inspection is unavailable in this session.',
      )
    }
    await this.deps.tasks.syncBreakers?.()
    const o = objectOf(input, ['task_id'])
    const taskId = text(o, 'task_id', ID_CHARS, true)!.trim()
    let view: TaskView
    try {
      view = this.deps.tasks.get(taskId)
    } catch {
      throw new WorkflowToolError('not_found', `Workflow task "${taskId}" was not found.`)
    }
    if (!this.canAccessTask(caller, view)) {
      throw new WorkflowToolError(
        'not_allowed',
        `Workflow task "${taskId}" is outside the scope visible to this session.`,
      )
    }

    const locale = currentLocale()
    const libraryEntries = await this.deps.library.list()
    const wfPins = libraryEntries.find((entry) => entry.id === view.workflowId)?.pins
    const stepSummaryById = new Map(view.steps.map((step) => [step.id, step]))

    const steps = view.workflow.steps.map((step) => {
      const summary = stepSummaryById.get(step.id)
      const taskPin = view.pins[step.id]
      const wfPin = wfPins?.[step.id]
      const permission = resolveTaskStepPermission(step, view.permission, taskPin, wfPin)
      const stepRounds = view.rounds.filter((round) => round.stepId === step.id)
      const latest = stepRounds.at(-1) ?? null
      const effectivePin = taskPin ?? wfPin
      return {
        id: step.id,
        name: stepName(view.workflow, step.id, locale),
        prefix: stepPrefixOf(view.workflow, step.id, locale),
        mode: stepModeOf(step),
        output: step.output ?? (step.handIn === 'document' ? 'document' : 'note'),
        by: step.by,
        you_review: step.youReview,
        state: summary?.state ?? 'not_reached',
        ...(summary?.heldByUser ? { held_by_user: summary.heldByUser } : {}),
        role: step.role ?? null,
        permission,
        allowed_paths: step.allowedPaths ? [...step.allowedPaths] : [],
        agent: latest?.by?.agentId ?? summary?.agentId ?? effectivePin?.agentId ?? null,
        model: latest?.by?.model ?? effectivePin?.model ?? null,
        effort: latest?.by?.effort ?? effectivePin?.effort ?? null,
        session_id: latest?.sessionId ?? summary?.sessionId ?? null,
        host_id: latest?.hostId ?? summary?.hostId ?? null,
        host_name: latest?.hostName ?? summary?.hostName ?? null,
        rounds: stepRounds.length,
        latest_round: latest
          ? {
              id: latest.id,
              n: latest.n,
              state: latest.state,
              outcome: latest.outcome,
              note: latest.note,
              stuck: latest.stuck,
              asking: latest.asking,
              ...(latest.heldByUser ? { held_by_user: latest.heldByUser } : {}),
              queued_at: isoTime(latest.queuedAt),
              started_at: isoTime(latest.startedAt),
              ended_at: isoTime(latest.endedAt),
            }
          : null,
      }
    })

    const queuedRounds = view.rounds
      .filter((round) => round.state === 'queued')
      .map((round) => ({
        round_id: round.id,
        step_id: round.stepId,
        n: round.n,
        agent: round.by?.agentId ?? null,
        queued_at: isoTime(round.queuedAt),
      }))
    const waitingSteps = view.waiting.map((waiting) => ({
      step_id: waiting.stepId,
      since: isoTime(waiting.since),
      blocked: waiting.blocked,
      pick: waiting.pick ? { agent: waiting.pick.by.agentId, reason: waiting.pick.reason } : null,
    }))
    const relatedActiveTasks = this.visibleTaskViews(caller)
      .filter(
        (other) =>
          other.id !== view.id &&
          other.archivedAt === null &&
          other.status === 'running' &&
          other.workflowId === view.workflowId &&
          samePath(other.projectPath, view.projectPath, this.platform),
      )
      .map((other) => ({
        id: other.id,
        title: other.title,
        status: other.status,
        queued: isTaskQueued(other),
        queued_steps: queuedStepIdsOf(other),
        created_at: isoTime(other.createdAt),
      }))

    const taskDetail = {
      id: view.id,
      title: view.title,
      workflow_id: view.workflowId,
      workflow_name: view.workflowName,
      project_path: view.projectPath,
      status: view.status,
      end: view.end,
      running: view.running,
      queued: isTaskQueued(view),
      needs_you: view.needsYou,
      error: view.error,
      branch: view.branch,
      worktree_path: view.worktreePath,
      from_session_id: view.from?.sessionId ?? null,
      archived: view.archivedAt !== null,
      created_at: isoTime(view.createdAt),
      updated_at: isoTime(view.updatedAt),
      ended_at: isoTime(view.endedAt),
      permission: resolveTaskPermissionSummary(view.permission),
      steps,
      queued_rounds: queuedRounds,
      waiting_steps: waitingSteps,
      needs: view.needs,
      ...(view.circuitBreaker ? { circuit_breaker: view.circuitBreaker } : {}),
      deliverables: view.deliverables ?? [],
      related_active_tasks: relatedActiveTasks,
    }

    const permLabel = taskDetail.permission
      ? `${taskDetail.permission.effective} (${taskDetail.permission.source})`
      : 'inherit'
    const lines = [
      `Task "${view.title}" (id: ${view.id}, workflow: ${view.workflowName} [${view.workflowId}], status: ${view.status}${view.needsYou && !view.running ? ', stopped until the user acts' : ''}, permission: ${permLabel})`,
      'Steps:',
      ...steps.map((step) => {
        const meta = [
          `state=${step.state}`,
          ...(step.held_by_user ? [`held_by_user=${step.held_by_user}`] : []),
          `mode=${step.mode}`,
          `permission=${step.permission.effective}`,
          ...(step.role ? [`role=${step.role}`] : []),
          ...(step.agent ? [`agent=${step.agent}`] : []),
          ...(step.session_id ? [`session=${step.session_id}`] : []),
          ...(step.allowed_paths.length > 0
            ? [`allowed_paths=${step.allowed_paths.join(', ')}`]
            : []),
        ]
        return `- ${step.name} (${step.id}: ${meta.join(', ')})`
      }),
    ]
    if (view.circuitBreaker?.tripped) {
      lines.push(
        `Circuit breaker tripped: ${view.circuitBreaker.tripped.kind} (limit: ${view.circuitBreaker.tripped.limit}).`,
      )
    }
    if (queuedRounds.length > 0 || waitingSteps.length > 0) {
      lines.push(
        `Queued/waiting: ${queuedRounds.length} queued round(s), ${waitingSteps.length} waiting step(s).`,
      )
    }
    if (relatedActiveTasks.length > 0) {
      lines.push(
        `Related active/queued tasks for same workflow: ${relatedActiveTasks.map((t) => `${t.id} (${t.queued ? 'queued' : t.status})`).join(', ')}.`,
      )
    }
    return result(lines.join('\n'), { task: taskDetail })
  }

  private async suggest(sessionId: string, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input, ['workflow_id', 'task', 'reason', 'title', 'pace', 'pace_reason'])
    const workflowId = text(o, 'workflow_id', ID_CHARS, true)!
    const task = text(o, 'task', TASK_TEXT_CHARS, true)!
    const title = text(o, 'title', TASK_TITLE_CHARS, false)
    let reason: SuggestReason = 'very_large'
    if (o.reason !== undefined && o.reason !== null) {
      if (o.reason !== 'user_asked' && o.reason !== 'very_large') {
        throw new WorkflowToolError('invalid', 'reason must be user_asked or very_large.')
      }
      reason = o.reason
    }
    // Tolerate optional legacy pace / pace_reason fields without exposing them in new task flows.
    if (o.pace !== undefined && !isPace(o.pace)) {
      throw new WorkflowToolError('invalid', 'pace must be quick, balanced or thorough.')
    }
    if (o.pace_reason !== undefined) {
      text(o, 'pace_reason', PICK_REASON_CHARS, false)
    }
    if (!this.deps.library.suggest) {
      throw new WorkflowToolError('not_allowed', 'The user turned off workflow suggestions.')
    }
    const card = await this.deps.suggestions.suggest(sessionId, {
      workflowId,
      task,
      title,
      reason,
    })
    const suggestion = {
      id: card.id,
      workflow_id: workflowId,
      workflow_name: card.workflow.name,
      task,
      title,
    }
    return result(
      `The user sees your suggestion to run this through "${card.workflow.name}" in card ` +
        `${card.id} and decides. Wait for them: do not start the work yourself.`,
      { suggestion },
    )
  }

  private async revokeSuggestion(sessionId: string, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input ?? {}, ['suggestion_id', 'reason'])
    const suggestionId = text(o, 'suggestion_id', ID_CHARS, false)?.trim() || null
    const reason = text(o, 'reason', PICK_REASON_CHARS, false)?.trim() || null
    if (!this.deps.agentOf(sessionId)) {
      throw new WorkflowToolError('not_found', 'Kettu does not have this session.')
    }
    if (suggestionId !== null) {
      const card = await this.deps.suggestions.revoke(suggestionId, 'agent', {
        reason,
        sessionId,
      })
      return result(
        `Invalidated workflow suggestion card ${card.id} ("${card.workflow.name}"). Its Start button is now locked.`,
        { revoked: [card.id], count: 1, status: card.answer.kind },
      )
    }
    const cards = await this.deps.suggestions.revokeSession(sessionId, 'agent', reason)
    if (cards.length === 0) {
      return result('No unstarted workflow suggestion cards are pending in this session.', {
        revoked: [],
        count: 0,
      })
    }
    const ids = cards.map((card) => card.id)
    return result(
      `Invalidated ${ids.length} unstarted workflow suggestion card(s) in this session: ${ids.join(', ')}.`,
      { revoked: ids, count: ids.length },
    )
  }

  private async create(sessionId: string, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input, ['yaml', 'keep'])
    const yaml = text(o, 'yaml', WORKFLOW_FILE_BYTES, true)!
    if (o.keep !== undefined && o.keep !== null && typeof o.keep !== 'boolean') {
      throw new WorkflowToolError('invalid', 'keep must be true or false.')
    }
    if (!this.deps.agentOf(sessionId)) {
      throw new WorkflowToolError('not_found', 'Kettu does not have this session.')
    }
    const refused = (problems: WorkflowProblem[]) => {
      const lines = problems.map((p) => `- ${p.at ? `${p.at}: ` : ''}${p.message}`)
      return result(
        `The workflow was not saved. Fix these and call ${CREATE_WORKFLOW_TOOL} again:\n${lines.join('\n')}`,
        { saved: false, problems },
        true,
      )
    }
    if (o.keep === true) {
      // The session's mode lets the agent approve workflows, so the save card would only confirm it.
      if (this.deps.saveApproved && this.deps.approvesWorkflows?.(sessionId) === true) {
        const saved = await this.deps.saveApproved(sessionId, yaml)
        if (saved && 'problems' in saved) return refused(saved.problems)
        if (saved) {
          return result(
            `Saved "${saved.name}" to the user's library and approved it` +
              (pluginOfCaller(sessionId) === null
                ? ", as this session's mode lets it. The thread shows it with Undo."
                : '.'),
            { saved: true, workflow_id: saved.id, name: saved.name },
          )
        }
      }
      const card = await this.deps.suggestions.keep(sessionId, yaml)
      if ('problems' in card) return refused(card.problems)
      return result(
        `The user sees card ${card.id} to save "${card.workflow.name}" to their library and ` +
          'decides. Wait for them.',
        { suggestion: { id: card.id, workflow_name: card.workflow.name, keep: true } },
      )
    }
    const draft = await this.deps.suggestions.draft(sessionId, yaml)
    if ('problems' in draft) return refused(draft.problems)
    return result(
      `Wrote "${draft.name}" for this requirement as ${draft.draftId}. Suggest it with ` +
        `${SUGGEST_WORKFLOW_TOOL}; it stays out of the user's library.`,
      { draft: true, workflow_id: draft.draftId, name: draft.name, hash: draft.hash },
    )
  }

  private async report(
    sessionId: string,
    input: unknown,
    options?: WorkflowCallOptions,
  ): Promise<CallToolResult> {
    if (options?.signal?.aborted) {
      throw new ReportAbortError(
        'cancelled',
        'preflight',
        'report_step was cancelled before execution started.',
      )
    }
    const o = objectOf(input ?? {}, ['outcome', 'note', 'artifact_id', 'deliverables', WAIT_FIELD])
    const question = questionOf(text(o, WAIT_FIELD, QUESTION_CHARS, false))
    if (question !== null && Object.keys(o).some((key) => key !== WAIT_FIELD && o[key] != null)) {
      throw new WorkflowToolError(
        'invalid',
        `Pass ${WAIT_FIELD} alone: a step that waits for the user is not reported yet.`,
      )
    }
    const report: ReportInput = {
      outcome: text(o, 'outcome', OUTCOME_CHARS, false),
      note: text(o, 'note', REPORT_NOTE_CHARS, false),
      artifactId: text(o, 'artifact_id', ID_CHARS, false),
      deliverables: deliverablesOf(o.deliverables),
      ...(question === null ? {} : { question }),
    }
    const reportOptions: ReportOptions = {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }
    const answer = await awaitReportWithGuard(
      this.deps.report(sessionId, report, reportOptions),
      reportOptions,
    )
    const structured = { ...answer } as unknown as Record<string, unknown>
    if (!answer.accepted) {
      const hint =
        answer.next.kind === 'stop'
          ? '\nThis step is closed; stop now and do not call report_step again.'
          : answer.next.kind === 'pick'
            ? `\nCall ${PICK_TOOL} for: ${answer.next.steps.join(', ')}.`
            : answer.next.kind === 'retry'
              ? `\nFix the issues above and call ${REPORT_TOOL} again.`
              : answer.next.kind === 'stuck'
                ? '\nThe task is waiting for the user; stop now.'
                : ''
      return result(
        `Kettu refused the report:\n${checksText(answer.checks)}${hint}`,
        structured,
        true,
      )
    }
    return result(
      formatAcceptedNext(
        question === null ? 'Report accepted.' : 'Asked.',
        answer.next,
        answer.facts,
      ),
      structured,
    )
  }

  private async pick(sessionId: string, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input, ['picks'])
    if (!Array.isArray(o.picks) || o.picks.length === 0 || o.picks.length > MAX_PICKS) {
      throw new WorkflowToolError('invalid', `picks must list 1 to ${MAX_PICKS} picks.`)
    }
    const picks: PickInput[] = o.picks.map((item, i) => {
      const p = objectOf(item, ['step', 'agent', 'model', 'effort', 'reason'])
      const where = `Pick ${i + 1}`
      const step = text(p, 'step', ID_CHARS, true)
      const agent = text(p, 'agent', ID_CHARS, true)
      const reason = text(p, 'reason', PICK_REASON_CHARS, true)
      if (!step || !agent || !reason)
        throw new WorkflowToolError('invalid', `${where} is incomplete.`)
      return {
        step,
        agent,
        model: text(p, 'model', 200, false),
        effort: text(p, 'effort', 64, false),
        reason,
      }
    })
    const answer = await this.deps.pick(sessionId, picks)
    const structured = { ...answer } as unknown as Record<string, unknown>
    const refused = answer.checks
      .map((c) => {
        const lines = checksText(c.lines)
        return lines ? `${c.step}:\n${lines}` : ''
      })
      .filter(Boolean)
      .join('\n')
    if (answer.next.kind === 'stuck') {
      return result(
        `Kettu refused the picks too often; the task waits for the user.\n${refused}`,
        structured,
        true,
      )
    }
    if (refused) {
      return result(`Some picks do not hold; pick again for them:\n${refused}`, structured, true)
    }
    return result(formatAcceptedNext('Picked.', answer.next), structured)
  }
}
