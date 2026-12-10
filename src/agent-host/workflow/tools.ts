// The workflow tools of Kettu's MCP server. An ordinary session's agent lists workflows, suggests one for
// the user to start and writes new ones for the user to approve; a step's agent reports its step
// and picks who does the next ones. Kettu checks every call; the agents never move a task.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  DELIVERABLE_DETAIL_CHARS,
  DELIVERABLE_PATH_CHARS,
  DELIVERABLE_TITLE_CHARS,
  DELIVERABLE_URL_CHARS,
  MAX_STEP_DELIVERABLES,
  PACES,
  PICK_REASON_CHARS,
  REPORT_NOTE_CHARS,
  WORKFLOW_FILE_BYTES,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
  isPace,
  stepName,
  usableWorkflow,
  workflowText,
  type StepDeliverable,
  type WorkflowEntry,
  type WorkflowProblem,
  type WorkflowStep,
} from '@shared/workflow'
import { kettuId } from '@shared/market-community'
import type { AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import { currentLocale } from '../i18n'
import type { MarketCommunityService } from '../marketplace/community'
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
import { SuggestionRefused, type WorkflowSuggestions } from './suggestions'
import { PICK_TOOL, REPORT_TOOL } from './prompts'

export const LIST_WORKFLOWS_TOOL = 'list_workflows'
export const SUGGEST_WORKFLOW_TOOL = 'suggest_workflow'
export const REVOKE_WORKFLOW_SUGGESTION_TOOL = 'revoke_workflow_suggestion'
export const CREATE_WORKFLOW_TOOL = 'create_workflow'
export { PICK_TOOL, REPORT_TOOL }

/** The tools a step's session gets, and only it. */
export const STEP_TOOL_NAMES: readonly string[] = [REPORT_TOOL, PICK_TOOL]
/** The tools an ordinary session gets while agents may suggest workflows. */
export const SUGGEST_TOOL_NAMES: readonly string[] = [
  LIST_WORKFLOWS_TOOL,
  SUGGEST_WORKFLOW_TOOL,
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
]
export const WORKFLOW_TOOL_NAMES: readonly string[] = [
  ...SUGGEST_TOOL_NAMES,
  CREATE_WORKFLOW_TOOL,
  ...STEP_TOOL_NAMES,
]

const MAX_PICKS = 10
const OUTCOME_CHARS = 60
const ID_CHARS = 64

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
      "Lists usable workflows in the user's library and public workflows in the Kettu Marketplace. " +
      'Use it to find a workflow for work that needs stages or spans several platforms or modules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    // 它和 suggest_workflow 都不预先加载：Claude Code 每次请求都要带上预加载工具的完整 schema，
    // 而建议 workflow 只在少数回合发生。对照实测（Sonnet、Opus 共 60 次）中，按需加载时 agent
    // 读完 kettu-workflows 后照样找到并调用它们，建议率与预先加载相同，没有因缺 schema 失败的调用。
  },
  {
    name: SUGGEST_WORKFLOW_TOOL,
    title: 'Suggest a workflow',
    description:
      'Suggests running the requirement as a task through a workflow: one list_workflows gave, ' +
      "from the user's library or the Kettu Marketplace, or one you wrote for it with " +
      'create_workflow. Kettu shows the user a card with its flowchart; Start adds the workflow ' +
      'and the tools it names and starts the task, and nothing starts before it. Issuing a new ' +
      'suggestion automatically invalidates any previous unstarted suggestion cards in this ' +
      'session so stale cards cannot be started by mistake. Suggest only for work that is large ' +
      'enough to need its steps, and do not do the work yourself while the card waits.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: {
          type: 'string',
          maxLength: ID_CHARS,
          description: 'An id list_workflows or create_workflow gave.',
        },
        task: {
          type: 'string',
          minLength: 1,
          maxLength: TASK_TEXT_CHARS,
          description: 'The requirement, written so that every step can work from it alone.',
        },
        title: {
          type: 'string',
          maxLength: TASK_TITLE_CHARS,
          description: 'A short name. If omitted, Kettu titles the task when it starts.',
        },
        pace: {
          type: 'string',
          enum: [...PACES],
          description: 'Optional legacy pace hint; omitted by default.',
        },
        pace_reason: {
          type: 'string',
          maxLength: PICK_REASON_CHARS,
          description: 'Optional one-line note on model selection complexity.',
        },
      },
      required: ['workflow_id', 'task'],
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
      'Writes a workflow as YAML. By default it is for the requirement at hand: Kettu keeps it ' +
      "outside the user's library and gives its id for suggest_workflow. With keep, when the user " +
      'asked for a workflow to keep, the user sees a card that saves it to their library. A file ' +
      'with problems is refused with each problem and where it is; fix them and call again. ' +
      'Format: `format: 1`, `name`, `description`, optional `send_back_limit`, optional global ' +
      'circuit breakers `max_rounds` (max total step rounds) and `max_duration_minutes` (max ' +
      'active runtime in minutes; omitted = unlimited), and `steps` in ' +
      'order, the first being the start. A step has `id` (kebab-case), `name`, `prompt`, `by` ' +
      '(agent or you), `hand_in` (document, outcome or note), `outcomes` (each a `name` with `to` ' +
      'naming one step, several steps to run at once, or `end: done` / `end: dropped`), and ' +
      'optionally `you_review`, `interactive` (boolean, default false; set true when the step ' +
      "needs normal multi-turn conversation with the user before finishing), `hint`, `review_of`, `role` (a role of Kettu's, whose " +
      "instructions the step's session is given), `host` (a paired host name or id to run the " +
      'step on, plus optional `project` for its folder or project name) and `tools`: `mcp` and ' +
      '`skills`, each a name Kettu has installed or a Marketplace entry that Start installs (an ' +
      'MCP Registry server name, a skills catalog id such as owner/repo:name, or kettu:<listing>). ' +
      'Never name an agent, harness or model.',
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
      'task. When the result asks you to pick who does the next steps, call pick_step_agents.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: {
          type: 'string',
          maxLength: OUTCOME_CHARS,
          description: "One of the step's outcomes, as your first message lists them.",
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
                type: ['string', 'null'],
                maxLength: 200,
                description:
                  'Optional model override; omit or pass null to inherit the main session model ' +
                  'when offered by the chosen agent, or fall back to its default model.',
              },
              effort: {
                type: ['string', 'null'],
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
  suggestions: Pick<WorkflowSuggestions, 'suggest' | 'draft' | 'keep' | 'revoke' | 'revokeSession'>
  report(sessionId: string, input: ReportInput, options?: ReportOptions): Promise<ReportResult>
  pick(sessionId: string, picks: PickInput[]): Promise<PickResult>
  /** The session works for a workflow step. */
  isStep(sessionId: string): boolean
  /** The agent of a session Kettu has. */
  agentOf(sessionId: string): AgentId | null
  /** Workflow 功能总开关（#2853）；未提供时默认开启。 */
  enabled?(): boolean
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
    steps: Pick<WorkflowStep, 'id' | 'name' | 'by' | 'youReview'>[]
  },
  locale: string,
) {
  const { name, description, when } = workflowText(workflow, locale)
  return {
    name,
    description,
    when: when ?? null,
    steps: workflow.steps.map((step) => ({
      id: step.id,
      name: stepName(workflow, step.id, locale),
      by: step.by,
      you_review: step.youReview,
    })),
  }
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
          'report_step was cancelled; the report was not committed.',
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
    return WORKFLOW_TOOLS.filter(
      (tool) =>
        tool.name === CREATE_WORKFLOW_TOOL ||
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
        ...workflowListing(entry.workflow!, locale),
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
        ? 'Sign in to the Kettu Marketplace on this host to list its workflows.'
        : status === 'unavailable'
          ? 'The Kettu Marketplace workflow catalog is unavailable.'
          : ''
    return result(why ? `${why}\n${JSON.stringify(listed)}` : JSON.stringify(listed), listed)
  }

  private async suggest(sessionId: string, input: unknown): Promise<CallToolResult> {
    const o = objectOf(input, ['workflow_id', 'task', 'title', 'pace', 'pace_reason'])
    const workflowId = text(o, 'workflow_id', ID_CHARS, true)!
    const task = text(o, 'task', TASK_TEXT_CHARS, true)!
    const title = text(o, 'title', TASK_TITLE_CHARS, false)
    const paceReason = text(o, 'pace_reason', PICK_REASON_CHARS, false)
    const pace = o.pace === undefined ? 'balanced' : o.pace
    if (!isPace(pace))
      throw new WorkflowToolError('invalid', 'pace must be quick, balanced or thorough.')
    if (!this.deps.library.suggest) {
      throw new WorkflowToolError('not_allowed', 'The user turned off workflow suggestions.')
    }
    const card = await this.deps.suggestions.suggest(sessionId, {
      workflowId,
      task,
      title,
      pace,
      paceReason,
    })
    const suggestion = {
      id: card.id,
      workflow_id: workflowId,
      workflow_name: card.workflow.name,
      task,
      title,
      pace,
      pace_reason: paceReason,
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
    const o = objectOf(input ?? {}, ['outcome', 'note', 'artifact_id', 'deliverables'])
    const report: ReportInput = {
      outcome: text(o, 'outcome', OUTCOME_CHARS, false),
      note: text(o, 'note', REPORT_NOTE_CHARS, false),
      artifactId: text(o, 'artifact_id', ID_CHARS, false),
      deliverables: deliverablesOf(o.deliverables),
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
            : ''
      return result(
        `Kettu refused the report:\n${checksText(answer.checks)}${hint}`,
        structured,
        true,
      )
    }
    let message: string
    switch (answer.next.kind) {
      case 'pick':
        message =
          `Report accepted. Now pick who does ${answer.next.steps.join(', ')} with ${PICK_TOOL}, ` +
          `from these facts:\n${JSON.stringify(answer.facts)}`
        break
      case 'review':
        message = 'Report accepted. The user reviews what you handed in; your step is done for now.'
        break
      case 'end':
        message = `Report accepted. The task ends as ${answer.next.end}; you are done.`
        break
      case 'stuck':
        message =
          'Report accepted, but this arrow back was taken as often as it may be; the task waits for the user. You are done for now.'
        break
      default:
        message = 'Report accepted. Kettu moves the task on; you are done.'
    }
    return result(message, structured)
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
    if (answer.next.kind === 'pick') {
      return result(`Picked. Still to pick: ${answer.next.steps.join(', ')}.`, structured)
    }
    return result('Picked. Kettu moves the task on; you are done.', structured)
  }
}
