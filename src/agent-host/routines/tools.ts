// The Routine tools of Kettu's MCP service: an agent lists the Routines of the host its session
// runs on, and creates, changes, deletes or runs one for the user. Listing never asks. In Full
// access and Auto the other four apply directly and leave a line in the thread. Below Auto,
// creating, changing and running apply directly in interactive sessions, while deleting, and
// everything in other sessions, waits for the user's answer in a card, since a Routine later runs
// on its own while nobody watches and spends the user's plan. They keep the rules of the Routines
// page: any installed and enabled agent, a schedule that runs, and its defaults where none is
// named.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { GateAction, GateDecision } from '../permission-gates'
import type { AgentOptions, AgentStatus, RoutineList } from '@shared/agent-host'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import { capBotRoutinePermissionMode } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import { CONTROL_WAIT_MS } from '@shared/control'
import { modelHasNoLevels } from '@shared/effort'
import {
  FULL_ACCESS_RANK,
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  workflowPermissionRank,
  type ModeRank,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_ROUTINE_REPORT_POLICY,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  effectiveRoutineReportPolicy,
  isRoutineReportPolicy,
  isTimeLimit,
  PROMPT_CHARS,
  ROUTINE_HARNESSES as SHARED_ROUTINE_HARNESSES,
  ROUTINE_ID,
  ROUTINE_NAME_CHARS,
  ROUTINE_NAME_FROM_PROMPT,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  ROUTINE_REPORT_POLICIES,
  TIME_LIMITS,
  WORKING_RUNS,
  type PermissionScope,
  type Routine,
  type RoutineChanges,
  type RoutineDraft,
  type RoutineHold,
  type RoutineOption,
  type RoutineReportPolicy,
  type RoutineRun,
  type RoutineView,
  type Schedule,
} from '@shared/routines'
import { joinedHold, routineHoldOf } from '@shared/routine-hold'
import {
  ROUTINE_SEND_MODES,
  isRoutineSendMode,
  type RoutineSendMode,
  type RoutineTargetLoss,
} from '@shared/routine-target'
import type { RoutineWaitReason } from '@shared/routine-wait'
import { validateSchedule, type ScheduleProblem } from '@shared/schedule'
import type {
  ConfigOption,
  RoutineAction,
  RoutineCardFields,
  RoutineChangeEntry,
  RoutineChangeOutcome,
} from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { pickedValues, type StartPick } from '../started-options'
import { modelOption } from '../workflow/host-agents'
import { routineName } from './manager'

export const LIST_ROUTINES = 'list_routines'
export const CREATE_ROUTINE = 'create_routine'
export const UPDATE_ROUTINE = 'update_routine'
export const DELETE_ROUTINE = 'delete_routine'
export const RUN_ROUTINE = 'run_routine'
/** Allowed when the agent starts: Kettu's own card is the only ask. */
export const ROUTINE_TOOL_NAMES = [
  LIST_ROUTINES,
  CREATE_ROUTINE,
  UPDATE_ROUTINE,
  DELETE_ROUTINE,
  RUN_ROUTINE,
]
/** The tools that wait for the user's answer in a card before they act. */
export const ROUTINE_ASKING_TOOLS = [CREATE_ROUTINE, UPDATE_ROUTINE, DELETE_ROUTINE, RUN_ROUTINE]
/** How long a card waits before nothing happens. */
export const ROUTINE_WAIT_MS = 10 * 60_000
/** Every harness Kettu supports can run Routines. */
export const ROUTINE_HARNESSES: readonly HarnessId[] = SHARED_ROUTINE_HARNESSES

const AGENT_CHARS = 120
const BOT_REF_CHARS = 120
const OPTION_CHARS = 200
const PATH_CHARS = ROUTINE_PATH_CHARS
const CRON_CHARS = 200
/** The option categories a Routine keeps, as the Routines page saves them. */
const KEPT_CATEGORIES: ReadonlySet<ConfigOption['category']> = new Set([
  'model',
  'model_config',
  'thought_level',
])

const SCHEDULE: Record<string, object> = {
  schedule: {
    type: 'object',
    description:
      "When it runs, in this computer's local time. One of: " +
      '{"kind":"once","at":"2026-11-27T09:00"}, which runs once and then turns off; ' +
      '{"kind":"weekly","days":[1,2,3,4,5],"time":"09:00"}, 0 being Sunday; ' +
      '{"kind":"every","minutes":120}, every 5 to 720 minutes counted from now; ' +
      '{"kind":"cron","expression":"0 9 * * 1"}, five fields, its runs at least 5 minutes apart.',
    properties: {
      kind: { type: 'string', enum: ['once', 'weekly', 'every', 'cron'] },
      at: { type: 'string', description: 'For once: the local date and time, YYYY-MM-DDTHH:mm.' },
      days: {
        type: 'array',
        items: { type: 'integer', minimum: 0, maximum: 6 },
        minItems: 1,
        maxItems: 7,
        description: 'For weekly: the days, 0 Sunday to 6 Saturday.',
      },
      time: { type: 'string', description: 'For weekly: the local time, HH:mm.' },
      minutes: { type: 'integer', minimum: 5, maximum: 720, description: 'For every.' },
      expression: { type: 'string', maxLength: CRON_CHARS, description: 'For cron.' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
}

/** The settings a Routine takes, for creating one and changing one. */
/** Settings of a Routine's own sessions, which one bound to a session does not have. */
const BOUND_UNUSED = [
  'bot',
  'agent',
  'model',
  'effort',
  'project',
  'readRoots',
  'allowSubsessions',
  'reportPolicy',
] as const

const SETTINGS: Record<string, object> = {
  name: {
    type: 'string',
    maxLength: ROUTINE_NAME_CHARS,
    description: `Its name; without it, the prompt's first line cut to ${ROUTINE_NAME_FROM_PROMPT} characters.`,
  },
  prompt: {
    type: 'string',
    minLength: 1,
    maxLength: PROMPT_CHARS,
    description: 'What the agent is told each time it runs, sent as written.',
  },
  ...SCHEDULE,
  agent: {
    type: 'string',
    maxLength: AGENT_CHARS,
    description:
      'The agent its runs start, an id list_agents gives; any installed and enabled agent can ' +
      'run Routines. Without it on create, your own agent.',
  },
  model: {
    type: 'string',
    maxLength: OPTION_CHARS,
    description:
      'The model, an id list_agents gives for the agent; without it, the one the user last chose for it.',
  },
  effort: {
    type: 'string',
    maxLength: OPTION_CHARS,
    description: 'The effort, one list_agents gives for that model.',
  },
  project: {
    type: ['string', 'null'],
    maxLength: PATH_CHARS,
    description:
      "The folder of one of Kettu's projects on this computer, where its runs work; null for " +
      "the Routine's own empty folder (or the owning Bot's workspace when bound to a Bot). " +
      "Without it on create, your session's project.",
  },
  bot: {
    type: ['string', 'null'],
    maxLength: BOT_REF_CHARS,
    description:
      'Optional owning Bot, by Bot id or @handle; pass null on update to unbind, or on create ' +
      'in a Bot chat to create a standalone Routine. When omitted on create inside a Bot chat, ' +
      'defaults to the current Bot and inherits its agent, model, effort, workspace and guardrails.',
  },
  readRoots: {
    type: 'array',
    items: { type: 'string', minLength: 1, maxLength: PATH_CHARS },
    maxItems: ROUTINE_READ_ROOTS_LIMIT,
    description:
      'Extra folders outside the project that runs may read and search without asking. ' +
      'Each must be an existing folder on this computer; pass [] to clear.',
  },
  scope: {
    type: 'string',
    enum: ['read', 'edit', 'commands'],
    description:
      'What its runs may do without asking: read (read and search the project), edit (also ' +
      'change files inside it) or commands (also run commands). read by default; pick the ' +
      'narrowest that does the job.',
  },
  web: {
    type: 'boolean',
    description: 'Whether its runs may fetch pages and search the web; false by default.',
  },
  permissionMode: {
    type: ['string', 'null'],
    enum: [...WORKFLOW_PERMISSION_MODES, null],
    description:
      'Optional session permission preset for runs: ask, accept-edits, auto, or full-access; ' +
      'null (default) keeps the scope-gated sandbox. For Bot-bound Routines, capped by the ' +
      "Bot's grant for the target project/folder (full-access is allowed in the Bot's own " +
      'workspace or on targets with a full grant).',
  },
  allowSubsessions: {
    type: 'boolean',
    description:
      'Whether runs of this Routine may call start_session to spawn sub-sessions (false by default). ' +
      'When true, sub-sessions are capped to this Routine permission ceiling.',
  },
  reportPolicy: {
    type: 'string',
    enum: [...ROUTINE_REPORT_POLICIES],
    description:
      'When a Bot-bound Routine wakes the owning Bot main chat upon completion: always (default), ' +
      'on_error (only on failure/expiry), or never (silent completion; run history, results, and ' +
      'interactive permission prompts are always preserved).',
  },
  timeLimitMinutes: {
    type: 'integer',
    enum: [...TIME_LIMITS],
    description: `How long a run may work before it stops: ${TIME_LIMITS.join(', ')} minutes; ${DEFAULT_TIME_LIMIT} by default.`,
  },
  bindToCurrentSession: {
    type: 'boolean',
    description:
      'true: each run sends the prompt into this very session as a new turn, instead of ' +
      "starting a session of its own; it works with this session's agent, model and folder, " +
      "at no more than the Routine's permissions, and waits while this session is busy. " +
      `${BOUND_UNUSED.join(', ')} do not go with it. false on update unbinds it. Only the ` +
      "user's own sessions and a Bot's private chat take one.",
  },
  sendMode: {
    type: 'string',
    enum: [...ROUTINE_SEND_MODES],
    description:
      'For a Routine bound to a session, what a run does while that session works: queue ' +
      '(default) waits for the turn to end, steer adds the prompt to the running turn.',
  },
}

const ROUTINE_ARG: Record<string, object> = {
  routine: {
    type: 'string',
    pattern: ROUTINE_ID.source,
    description: "The Routine's id from list_routines, such as r-0123456789ab.",
  },
}

const WAITS =
  'In Full access and Auto it is done at once and the thread keeps a line of it. Otherwise it ' +
  'may wait for the user to answer a card in this session, and nothing happens until they ' +
  'approve; declined or unanswered for 10 minutes, nothing happens. ' +
  'This call returns within a minute: if it says the user has not answered yet, call it again ' +
  'with the same arguments, which shows no second card and returns what became of this one.'

export const ROUTINE_TOOLS: Tool[] = [
  {
    name: LIST_ROUTINES,
    title: "List Kettu's Routines",
    description:
      "Lists the Routines of the computer this session runs on, Kettu's prompts that run on a " +
      'schedule, each in a session of its own: their ids, names, schedules and next runs, ' +
      'whether each is on, its owning Bot (if any), agent and model, project, permissions and ' +
      'time limit, and its latest run. Pass bot (Bot id, @handle, or null for standalone) to ' +
      'filter. Call it before creating one, so you change an existing Routine instead of making a second.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: {
          type: ['string', 'null'],
          maxLength: BOT_REF_CHARS,
          description:
            'Optional filter by owning Bot: a Bot id or @handle to list only that Bot’s Routines, ' +
            'or null to list only standalone Routines.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CREATE_ROUTINE,
    title: 'Create a Routine',
    description:
      'Creates a Routine on this computer, only when the user asked for something to run ' +
      `regularly or later: a prompt Kettu sends on a schedule, each run a session of its own. ${WAITS}`,
    inputSchema: {
      type: 'object',
      properties: SETTINGS,
      required: ['prompt', 'schedule'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: UPDATE_ROUTINE,
    title: 'Change a Routine',
    description:
      'Changes the settings you name of a Routine, or turns it on or off with enabled, only ' +
      `when the user asked. A schedule replaces the whole schedule. ${WAITS}`,
    inputSchema: {
      type: 'object',
      properties: {
        ...ROUTINE_ARG,
        ...SETTINGS,
        enabled: { type: 'boolean', description: 'Turns the Routine on or off.' },
      },
      required: ['routine'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: DELETE_ROUTINE,
    title: 'Delete a Routine',
    description:
      'Deletes a Routine and the sessions of its runs, only when the user asked. The card says ' +
      `how many run sessions go with it. ${WAITS}`,
    inputSchema: {
      type: 'object',
      properties: ROUTINE_ARG,
      required: ['routine'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: RUN_ROUTINE,
    title: 'Run a Routine now',
    description:
      'Starts a run of a Routine now, as Run now on its page does, only when the user asked; it ' +
      'fails while the Routine already has a run going. The run works in a session of its own ' +
      `within the Routine's permissions. ${WAITS}`,
    inputSchema: {
      type: 'object',
      properties: ROUTINE_ARG,
      required: ['routine'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

const NAMES = new Set(ROUTINE_TOOL_NAMES)

export function isRoutineToolName(name: string): boolean {
  return NAMES.has(name)
}

/** What a card asks, as the host adds it to the thread. */
export type RoutineAsk = Pick<
  RoutineChangeEntry,
  'action' | 'routineId' | 'routine' | 'before' | 'sessions' | 'hold'
>

/** The user's answer to a card, or how it ended without one. */
export type RoutineAnswer = { decision: 'confirm' } | { decision: 'decline' | 'expired' | 'ended' }

/** Minimal Bot metadata needed by Routine MCP tools for lookup, inheritance, and display. */
export interface RoutineBotInfo {
  id: string
  handle: string
  name: string
  agentId: AgentId
  model: string | null
  effort: string | null
}

export interface RoutineToolsDeps {
  list(): Promise<RoutineList>
  create(draft: RoutineDraft, by: RoutineHold | null): Promise<RoutineView>
  update(routineId: string, changes: RoutineChanges, by: RoutineHold | null): Promise<RoutineView>
  delete(routineId: string): Promise<void>
  /** `sessionId` is the session whose agent asks for the run. */
  runNow(routineId: string, by: RoutineHold | null, sessionId: string): Promise<RoutineRun>
  /** What a Routine keeps of the session's turn; null for one that is the owner's own. */
  holdOf?(sessionId: string): RoutineHold | null
  /** The agents of this host. */
  agents(): readonly AgentStatus[]
  /** The agent's effective options (including bound Model API providers); null before a read. */
  agentOptions(agentId: AgentId): AgentOptions | null
  /**
   * Whether native cached options exist for `agentId`, independent of custom provider models
   * merged into `agentOptions`. Used to avoid skipping official option probes when custom
   * provider models are already merged into `agentOptions`.
   */
  hasRawOptions?(agentId: AgentId): boolean
  /** Whether the agent's cached options are stale due to an external config change. */
  optionsStale?(agentId: AgentId): Promise<boolean>
  /** Reads the agent's options in a hidden session, as New session does for a new agent. */
  readOptions(agentId: AgentId): Promise<void>
  sessionAgent(sessionId: string): AgentId | null
  /** The project of Kettu's the session works in; null for one without, or a scratch folder. */
  sessionProject(sessionId: string): string | null
  /** Owning Bot ID when `sessionId` is a personal Bot chat (`bot_main`); null otherwise. */
  sessionBot?(sessionId: string): string | null
  /** The session's title ('' when untitled); null for one not in the list. */
  sessionTitle?(sessionId: string): string | null
  /** Lists Bots on this Home Host for `bot` lookup, inheritance, and display. */
  listBots?(): Promise<readonly RoutineBotInfo[]> | readonly RoutineBotInfo[]
  /**
   * Resolves the Bot's effective grant ceiling for a Routine target (`'full'` for Bot workspace
   * `projectPath === null`, target project/folder grant level, or `null` when ungranted).
   */
  botRoutineGrantLevel?(
    botId: string,
    projectPath: string | null,
  ): Promise<BotGrantLevel | null> | BotGrantLevel | null
  /** Whether `sessionId` may see or reference `botId` (hides private Bots from other Bots). */
  canSeeBot?(sessionId: string, botId: string): boolean
  /** The canonical path of one of Kettu's projects on this host; null when it is none. */
  project(path: string): Promise<string | null>
  /** 校验并规范化本机任意已存在的文件夹路径（供额外可读文件夹使用）；不存在或非目录时返回 null。 */
  folder?(path: string): Promise<string | null>
  /** Adds the card to the thread; null for a session Kettu holds no thread for. */
  ask(
    sessionId: string,
    ask: RoutineAsk,
  ): { entryId: string; answer: Promise<RoutineAnswer> } | null
  settle(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void
  /**
   * Whether `sessionId` may create, update, or run a Routine directly without a confirmation card
   * (interactive / owner-direct session when Strict permissions is off) when the operation stays
   * within the session's own privilege boundary. Never applies to delete.
   */
  directApply?(sessionId: string): boolean
  /**
   * The calling session's effective permission rank (1..4), or null when unranked/unknown.
   * Direct-apply checks fail closed to rank 1 when absent or null so callers below Full access
   * cannot silently create, modify, or run Routines that exceed their own privileges.
   */
  sessionRank?(sessionId: string): ModeRank | null
  /**
   * Kettu's shared gate for the session (`gateFor`): `allow` applies non-escalating changes and
   * deletes directly; `default` keeps `directApply`.
   */
  gate?(sessionId: string, action: GateAction): GateDecision
  /** Records an inline receipt entry for a Routine action applied directly without a card. */
  recordApplied?(sessionId: string, ask: RoutineAsk, outcome: RoutineChangeOutcome): string | null
  now?(): number
}

/** A card a call opened, which the agent's next call with the same arguments picks up. */
interface CardJob {
  key: string
  action: RoutineAction
  name: string
  confirmed: boolean
  result: Promise<CallToolResult>
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

/** Effective permission snapshot checked against a caller's boundary before direct apply. */
interface RoutinePrivilegeTarget {
  scope: PermissionScope
  permissionMode: WorkflowPermissionMode | null
  readRoots: readonly string[]
  allowSubsessions: boolean
  projectPath: string | null
  botId: string | null
}

/** What applying an approved card does, and the words of its result. */
interface Plan {
  ask: RoutineAsk
  /** Privilege targets checked before allowing direct apply without a confirmation card. */
  targets?: readonly RoutinePrivilegeTarget[]
  apply(): Promise<{ routineId: string; text: string; data: Record<string, unknown> }>
}

function scopeRank(level: PermissionScope['level']): ModeRank {
  if (level === 'commands') return 3
  if (level === 'edit') return 2
  return 1
}

function sameProjectPath(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b
  const normalize = (value: string) => {
    const trimmed = value.replace(/[\\/]+$/, '') || value
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  return normalize(a) === normalize(b)
}

function privilegeTargetOf(routine: {
  scope: PermissionScope
  permissionMode?: WorkflowPermissionMode | null
  readRoots?: readonly string[]
  allowSubsessions?: boolean
  projectPath: string | null
  botId?: string | null
}): RoutinePrivilegeTarget {
  return {
    scope: routine.scope,
    permissionMode: routine.permissionMode ?? null,
    readRoots: routine.readRoots ?? [],
    allowSubsessions: routine.allowSubsessions === true,
    projectPath: routine.projectPath,
    botId: routine.botId ?? null,
  }
}

const ACTION_WORDS: Record<
  RoutineAction,
  { tool: string; button: string; done: string; verb: string }
> = {
  create: { tool: CREATE_ROUTINE, button: 'Create', done: 'created', verb: 'create' },
  update: { tool: UPDATE_ROUTINE, button: 'Change', done: 'changed', verb: 'change' },
  delete: { tool: DELETE_ROUTINE, button: 'Delete', done: 'deleted', verb: 'delete' },
  run: { tool: RUN_ROUTINE, button: 'Run', done: 'run', verb: 'run' },
}

const WAIT_WORDS: Record<RoutineWaitReason, string> = {
  plan_limit: "its agent's plan limit",
  overlap: 'its last run to end',
  bot_slots: 'a free slot of its Bot',
  bot_daily: "its Bot's daily limit to start over",
}

const LEVEL_WORDS: Record<PermissionScope['level'], string> = {
  read: 'read only',
  edit: 'edit the project',
  commands: 'edit and run commands',
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * A result whose words go in its structured content too, since an agent that reads the structured
 * content alone, as Claude Code does, would miss what to do next.
 */
function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: { message: text, ...data } }
}

function failed(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Refusal('The arguments must be an object.')
  }
  const o = input as Record<string, unknown>
  const unknown = Object.keys(o).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new Refusal(`Unknown argument ${unknown}.`)
  return o
}

/** Keys in a fixed order, so two equal objects read the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(o[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** An instant in this computer's local time, as the schedules are written. */
export function localTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A schedule in English words, for agents. */
export function scheduleText(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once, at ${schedule.at.replace('T', ' ')}`
    case 'every': {
      const every =
        schedule.minutes % 60 === 0
          ? `every ${schedule.minutes / 60} hour${schedule.minutes === 60 ? '' : 's'}`
          : `every ${schedule.minutes} minutes`
      return `${every}, counted from ${localTime(schedule.from)}`
    }
    case 'weekly': {
      const days = [...schedule.days].sort((a, b) => a - b)
      const when =
        days.length === 7
          ? 'every day'
          : days.join() === '1,2,3,4,5'
            ? 'weekdays'
            : days.map((day) => DAY_NAMES[day]).join(', ')
      return `${when} at ${schedule.time}`
    }
    case 'cron':
      return `cron "${schedule.expression.trim()}"`
  }
}

function problemText(problem: ScheduleProblem): string {
  switch (problem.reason) {
    case 'format':
      return `its ${problem.field} is not valid (${problem.detail})`
    case 'range':
      return `its ${problem.field} ${problem.detail} is outside ${problem.min} to ${problem.max}`
    case 'past':
      return 'that time has already passed'
    case 'never':
      return 'it never runs'
    case 'frequent':
      return 'its runs would come less than 5 minutes apart'
    case 'empty':
      return `it names no ${problem.field}`
  }
}

/** A schedule from the tool's arguments, checked as the Routines page checks one. */
function scheduleOf(value: unknown, now: number): Schedule {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Refusal('schedule must be an object with a kind; see the tool for the four kinds.')
  }
  const o = fields(value, ['kind', 'at', 'days', 'time', 'minutes', 'expression'])
  // Strict-schema models may fill inactive schedule-kind fields with null; only check non-null keys.
  const only = (keys: string[]) => {
    const allowed = ['kind', ...keys]
    const extra = Object.keys(o).find(
      (key) => o[key] !== undefined && o[key] !== null && !allowed.includes(key),
    )
    if (extra !== undefined) throw new Refusal(`Unknown argument ${extra}.`)
    return o
  }
  let schedule: Schedule
  switch (o.kind) {
    case 'once': {
      const s = only(['at'])
      if (typeof s.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s.at)) {
        throw new Refusal('A once schedule needs at, the local date and time as YYYY-MM-DDTHH:mm.')
      }
      schedule = { kind: 'once', at: s.at }
      break
    }
    case 'weekly': {
      const s = only(['days', 'time'])
      if (
        !Array.isArray(s.days) ||
        s.days.length === 0 ||
        !s.days.every((day) => Number.isInteger(day))
      ) {
        throw new Refusal('A weekly schedule needs days, a list of 0 (Sunday) to 6 (Saturday).')
      }
      if (typeof s.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) {
        throw new Refusal('A weekly schedule needs time, the local time as HH:mm.')
      }
      schedule = { kind: 'weekly', days: s.days as number[], time: s.time }
      break
    }
    case 'every': {
      const s = only(['minutes'])
      if (typeof s.minutes !== 'number' || !Number.isInteger(s.minutes)) {
        throw new Refusal('An every schedule needs minutes, a whole number from 5 to 720.')
      }
      schedule = { kind: 'every', minutes: s.minutes, from: now }
      break
    }
    case 'cron': {
      const s = only(['expression'])
      if (
        typeof s.expression !== 'string' ||
        s.expression.trim() === '' ||
        s.expression.length > CRON_CHARS
      ) {
        throw new Refusal('A cron schedule needs expression, five fields.')
      }
      schedule = { kind: 'cron', expression: s.expression.trim() }
      break
    }
    default:
      throw new Refusal('schedule.kind must be once, weekly, every or cron.')
  }
  const problem = validateSchedule(schedule, now)
  if (problem)
    throw new Refusal(`Nothing was done: the schedule cannot run, since ${problemText(problem)}.`)
  return schedule
}

function optionalString(o: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > max) {
    throw new Refusal(`${key} must be a text of at most ${max} characters.`)
  }
  return value
}

function promptOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > PROMPT_CHARS) {
    throw new Refusal(`prompt must be a text of 1 to ${PROMPT_CHARS} characters.`)
  }
  return value
}

function levelOf(value: unknown): PermissionScope['level'] {
  if (value !== 'read' && value !== 'edit' && value !== 'commands') {
    throw new Refusal('scope must be read, edit or commands.')
  }
  return value
}

function webOf(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Refusal('web must be true or false.')
  return value
}

function permissionModeOf(value: unknown): WorkflowPermissionMode | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (isWorkflowPermissionMode(value)) return value
  throw new Refusal('permissionMode must be ask, accept-edits, auto, full-access or null.')
}

function flagOf(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Refusal(`${name} must be true or false.`)
  return value
}

function sendModeOf(value: unknown): RoutineSendMode | undefined {
  if (value === undefined || value === null) return undefined
  if (isRoutineSendMode(value)) return value
  throw new Refusal(`sendMode must be ${ROUTINE_SEND_MODES.join(' or ')}.`)
}

/** Refuses settings a Routine bound to a session has no use for. */
function assertBoundFields(o: Record<string, unknown>): void {
  const unused = BOUND_UNUSED.filter((key) => o[key] !== undefined)
  if (unused.length > 0) {
    throw new Refusal(
      `Nothing was done: ${unused.join(', ')} ${unused.length === 1 ? 'does' : 'do'} not go ` +
        "with a Routine bound to a session, whose runs work with that session's own.",
    )
  }
}

/** A Routine bound to another session is that session's: its agent does not change or run it. */
function assertOwnBinding(view: RoutineView, caller: Caller): void {
  if (view.targetSessionId && view.targetSessionId !== caller.sessionId) {
    throw new Refusal(
      `Nothing was done: Routine ${view.id} "${view.name}" runs in another of the user's ` +
        'sessions, so only that session, or the user on the Routines page, changes or runs it.',
    )
  }
}

function reportPolicyOf(value: unknown): RoutineReportPolicy | undefined {
  if (value === undefined || value === null) return undefined
  if (isRoutineReportPolicy(value)) return value
  throw new Refusal(`reportPolicy must be ${ROUTINE_REPORT_POLICIES.join(', ')}.`)
}

function timeLimitOf(value: unknown): Routine['timeLimitMinutes'] {
  if (!isTimeLimit(value)) {
    throw new Refusal(`timeLimitMinutes must be one of ${TIME_LIMITS.join(', ')}.`)
  }
  return value
}

function sameOptions(a: readonly RoutineOption[], b: readonly RoutineOption[]): boolean {
  const key = (options: readonly RoutineOption[]) =>
    stable([...options].sort((x, y) => x.id.localeCompare(y.id)))
  return key(a) === key(b)
}

function sameSchedule(a: Schedule, b: Schedule): boolean {
  return stable(a) === stable(b)
}

function sameReadRoots(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((item, index) => item === right[index])
}

export class RoutineTools {
  /** The cards calls opened, by session. */
  private readonly jobs = new Map<string, CardJob[]>()

  constructor(private readonly deps: RoutineToolsDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** The session's turn ended: a later turn's call with the same arguments asks again. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  /** Serves a call; a refusal becomes a tool error whose text says why. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    const deadline = Date.now() + CONTROL_WAIT_MS
    try {
      if (name === LIST_ROUTINES) {
        return await this.list(caller, input)
      }
      if (!ROUTINE_ASKING_TOOLS.includes(name)) throw new Error(`Unknown tool ${name}`)
      const key = `${name}:${stable(input ?? {})}`
      const waiting = this.jobs.get(caller.sessionId)?.find((job) => job.key === key)
      if (waiting) return await this.follow(caller.sessionId, waiting, deadline)
      const plan =
        name === CREATE_ROUTINE
          ? await this.planCreate(caller, input)
          : name === UPDATE_ROUTINE
            ? await this.planUpdate(caller, input)
            : name === DELETE_ROUTINE
              ? await this.planDelete(caller, input)
              : await this.planRun(caller, input)
      if ('result' in plan) return plan.result
      const gate = this.deps.gate?.(caller.sessionId, 'routine.change') ?? 'default'
      const mayDirect =
        gate === 'allow' ||
        (gate === 'default' &&
          plan.ask.action !== 'delete' &&
          Boolean(this.deps.directApply?.(caller.sessionId)))
      if (mayDirect && !this.requiresConfirmation(caller, plan)) {
        return await this.applyDirectly(caller.sessionId, plan)
      }
      return await this.open(caller.sessionId, key, plan)
    } catch (error) {
      if (error instanceof Refusal) return failed(error.message)
      throw error
    }
  }

  /**
   * Whether `plan` exceeds the calling session's own privilege boundary and must open a
   * confirmation card instead of applying directly. Full-access callers (rank 4) pass; callers
   * below Full access (or unranked/unknown callers, failing closed to rank 1) require confirmation
   * whenever a Routine's permissionMode or scope exceeds their rank, uses readRoots or
   * allowSubsessions, or targets another project or Bot.
   */
  private requiresConfirmation(caller: Caller, plan: Plan): boolean {
    const targets = plan.targets
    if (!targets || targets.length === 0) return false
    const callerRank: ModeRank = this.deps.sessionRank?.(caller.sessionId) ?? 1
    if (callerRank >= FULL_ACCESS_RANK) return false
    const callerProject = caller.external
      ? caller.project || null
      : this.deps.sessionProject(caller.sessionId)
    const callerBotId = this.deps.sessionBot?.(caller.sessionId) ?? null
    for (const target of targets) {
      if (scopeRank(target.scope.level) > callerRank) return true
      if (
        target.permissionMode !== null &&
        workflowPermissionRank(target.permissionMode) > callerRank
      ) {
        return true
      }
      if (target.readRoots.length > 0) return true
      if (target.allowSubsessions) return true
      if (!sameProjectPath(target.projectPath, callerProject)) return true
      if (target.botId !== null && target.botId !== callerBotId) return true
    }
    return false
  }

  private async botsById(): Promise<Map<string, RoutineBotInfo>> {
    const list = this.deps.listBots ? await this.deps.listBots() : []
    return new Map(list.map((bot) => [bot.id, bot]))
  }

  /**
   * Resolves the Bot's target grant ceiling when the host bridge is wired (or `'full'` for the
   * Bot's own workspace). Returns `undefined` when no grant resolver is supplied by a test mock
   * for a non-workspace path.
   */
  private async resolveBotGrantCeiling(
    botId: string,
    projectPath: string | null,
  ): Promise<BotGrantLevel | null | undefined> {
    if (this.deps.botRoutineGrantLevel) {
      return await this.deps.botRoutineGrantLevel(botId, projectPath)
    }
    if (projectPath === null) return 'full'
    return undefined
  }

  /** Rejects a Bot-bound routine permissionMode that exceeds the Bot's grant for its target. */
  private async assertBotPermissionModeWithinGrant(
    bot: RoutineBotInfo | null,
    botId: string,
    projectPath: string | null,
    permissionMode: WorkflowPermissionMode | null | undefined,
  ): Promise<void> {
    if (!permissionMode) return
    const grantLevel = await this.resolveBotGrantCeiling(botId, projectPath)
    if (grantLevel === undefined) return
    const botLabel = bot ? `"${bot.name}" (@${bot.handle})` : botId
    const targetLabel = projectPath ?? 'its workspace'
    if (grantLevel === null) {
      throw new Refusal(
        `Nothing was done: Bot ${botLabel} has no grant for ${targetLabel}, so permissionMode ` +
          `"${permissionMode}" cannot be applied. Grant the Bot access first, target the Bot's ` +
          'workspace (project: null), or set permissionMode to null.',
      )
    }
    const capped = capBotRoutinePermissionMode(permissionMode, grantLevel)
    if (capped !== permissionMode) {
      throw new Refusal(
        `Nothing was done: permissionMode "${permissionMode}" exceeds Bot ${botLabel}'s ` +
          `"${grantLevel}" grant for ${targetLabel} (maximum allowed mode: "${capped}"). ` +
          `Lower permissionMode to "${capped}" or null, or raise the Bot's grant first.`,
      )
    }
  }

  /** Resolves a Bot id or @handle argument, checking existence and private-Bot visibility. */
  private resolveBotArg(
    value: unknown,
    caller: Caller,
    bots: ReadonlyMap<string, RoutineBotInfo>,
  ): RoutineBotInfo {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > BOT_REF_CHARS) {
      throw new Refusal('bot must be a Bot id, @handle, or null.')
    }
    const trimmed = value.trim()
    const cleanHandle = trimmed.replace(/^@/, '').toLowerCase()
    let found = bots.get(trimmed)
    if (!found) {
      for (const bot of bots.values()) {
        if (bot.handle.toLowerCase() === cleanHandle) {
          found = bot
          break
        }
      }
    }
    if (!found || (this.deps.canSeeBot && !this.deps.canSeeBot(caller.sessionId, found.id))) {
      throw new Refusal(
        `Nothing was done: there is no Bot "${trimmed}" on this computer. Call list_bots for available Bots.`,
      )
    }
    return found
  }

  private async list(caller: Caller, input: unknown): Promise<CallToolResult> {
    const o = fields(input, ['bot'])
    const [{ routines: allRoutines, problem }, bots] = await Promise.all([
      this.deps.list(),
      this.botsById(),
    ])
    const visible = allRoutines.filter((routine) => this.canSee(caller, routine))
    let routines = visible
    let scopeLabel = ''
    if ('bot' in o && o.bot !== undefined) {
      if (o.bot === null) {
        routines = visible.filter((routine) => !routine.botId)
        scopeLabel = ' (standalone)'
      } else {
        const target = this.resolveBotArg(o.bot, caller, bots)
        routines = visible.filter((routine) => routine.botId === target.id)
        scopeLabel = ` for Bot "${target.name}" (@${target.handle})`
      }
    }
    const note = problem
      ? ` Kettu could not read the Routines file (${problem.reason}), so the list may be incomplete.`
      : ''
    if (routines.length === 0) {
      return reply(`There are no Routines${scopeLabel} on this computer.${note}`, { routines: [] })
    }
    const lines = await Promise.all(
      routines.map(async (routine) => {
        const grantLevel =
          routine.botId && routine.permissionMode
            ? await this.resolveBotGrantCeiling(routine.botId, routine.projectPath)
            : undefined
        return this.describe(routine, bots, grantLevel)
      }),
    )
    return reply(
      `${routines.length} Routine${routines.length === 1 ? '' : 's'}${scopeLabel} on this computer, in its local time:${note}\n${lines.map((l) => l.line).join('\n')}`,
      { routines: lines.map((l) => l.data) },
    )
  }

  private describe(
    view: RoutineView,
    bots: ReadonlyMap<string, RoutineBotInfo>,
    botGrantLevel?: BotGrantLevel | null,
  ): { line: string; data: Record<string, unknown> } {
    const bot = view.botId ? (bots.get(view.botId) ?? null) : null
    const card = this.cardOf(view, bots)
    const schedule = view.trigger.schedule
    const state =
      view.state === 'paused'
        ? `paused at ${this.agentName(card.agentId)}'s plan limit`
        : view.state === 'done'
          ? 'off, its one run done'
          : view.state
    const owes = view.waiting
      ? `, still to run once, waiting for ${WAIT_WORDS[view.waiting.for]}`
      : ''
    const next = view.nextRunAt === null ? '' : `, next run ${localTime(view.nextRunAt)}`
    const model = [card.model, card.effort].filter(Boolean).join(', ')
    const run = view.activeRun ?? view.lastRun
    const runText = run
      ? `${view.activeRun ? 'running now' : 'latest run'}: ${run.status}` +
        (run.startedAt !== null ? ` at ${localTime(run.startedAt)}` : '') +
        (run.error ? ` (${run.error.message})` : '')
      : 'no runs yet'
    const reportPolicy = effectiveRoutineReportPolicy(view.reportPolicy)
    const configuredPermissionMode = view.permissionMode ?? null
    const effectivePermissionMode =
      view.botId && configuredPermissionMode !== null && botGrantLevel !== undefined
        ? capBotRoutinePermissionMode(configuredPermissionMode, botGrantLevel)
        : configuredPermissionMode
    const modeCapped =
      configuredPermissionMode !== null && effectivePermissionMode !== configuredPermissionMode
    const modeText =
      configuredPermissionMode === null
        ? ''
        : !modeCapped
          ? `, mode ${effectivePermissionMode}`
          : effectivePermissionMode !== null
            ? `, mode ${effectivePermissionMode} (configured ${configuredPermissionMode}, capped by Bot ${botGrantLevel} grant)`
            : `, mode none (configured ${configuredPermissionMode}, blocked: Bot has no grant)`
    const permissionExtra =
      (view.readRoots && view.readRoots.length > 0
        ? `, read roots ${view.readRoots.join(', ')}`
        : '') +
      modeText +
      (view.allowSubsessions ? ', sub-sessions allowed' : '') +
      (reportPolicy !== DEFAULT_ROUTINE_REPORT_POLICY ? `, report ${reportPolicy}` : '')
    const botPrefix = view.botId
      ? bot
        ? `bot ${bot.name} (@${bot.handle}, id=${bot.id}); `
        : `bot ${view.botId} (missing); `
      : ''
    const projectLabel =
      view.projectPath ??
      (view.botId ? `Bot workspace (${bot?.name ?? view.botId})` : "the Routine's own folder")
    const inheritSuffix = view.inheritBotAgent && bot ? ', inherits Bot' : ''
    const line =
      `- ${view.id} "${view.name}": ${state}${owes}${next}\n` +
      `  schedule: ${scheduleText(schedule)}\n` +
      `  ${botPrefix}` +
      `agent ${card.agentId} (${this.agentName(card.agentId)}${model ? `, ${model}` : ''}${inheritSuffix}); ` +
      `project ${projectLabel}; ` +
      `scope ${view.scope.level} (${LEVEL_WORDS[view.scope.level]}), ${view.scope.web ? 'web' : 'no web'}${permissionExtra}; ` +
      `time limit ${view.timeLimitMinutes} minutes\n` +
      `  ${runText}; ${view.runs} run${view.runs === 1 ? '' : 's'} on record, ${view.sessions} with a session` +
      boundText(view)
    return {
      line,
      data: {
        id: view.id,
        name: view.name,
        state: view.state,
        enabled: view.enabled,
        waitingFor: view.waiting?.for ?? null,
        botId: view.botId ?? null,
        bot: bot ? { id: bot.id, handle: bot.handle, name: bot.name } : null,
        inheritBotAgent: view.inheritBotAgent === true,
        schedule,
        scheduleText: scheduleText(schedule),
        nextRun: view.nextRunAt === null ? null : localTime(view.nextRunAt),
        agent: card.agentId,
        model: card.model,
        effort: card.effort,
        project: view.projectPath,
        readRoots: view.readRoots ?? [],
        scope: view.scope.level,
        web: view.scope.web,
        permissionMode: effectivePermissionMode,
        ...(modeCapped
          ? {
              configuredPermissionMode,
              botGrantLevel: botGrantLevel ?? null,
            }
          : {}),
        allowSubsessions: view.allowSubsessions === true,
        reportPolicy,
        timeLimitMinutes: view.timeLimitMinutes,
        activeRun: view.activeRun ? runData(view.activeRun) : null,
        lastRun: view.lastRun ? runData(view.lastRun) : null,
        runs: view.runs,
        sessions: view.sessions,
        targetSessionId: view.targetSessionId ?? null,
        ...(view.targetSessionId
          ? { sendMode: view.sendMode ?? 'queue', targetLost: view.targetLost?.reason ?? null }
          : {}),
      },
    }
  }

  private agentName(agentId: AgentId): string {
    return this.deps.agents().find((status) => status.id === agentId)?.name ?? agentId
  }

  /** The agent a Routine may run, or why it may not. */
  private routineAgent(agentId: string): AgentId {
    const status = this.deps
      .agents()
      .find((s) => s.id === agentId && s.registered !== false && !s.uninstalled)
    if (!status) {
      throw new Refusal(
        `Nothing was done: there is no agent ${agentId} on this computer. ${this.eligibleText()}`,
      )
    }
    if (!ROUTINE_HARNESSES.includes(harnessOf(status.id))) {
      throw new Refusal(
        `Nothing was done: ${status.name} cannot run Routines. ${this.eligibleText()}`,
      )
    }
    if (harnessOf(status.id) === 'pi' && status.capabilities?.mcpHttp === false) {
      throw new Refusal(
        `Nothing was done: ${status.name} requires Pi 1.0.0 or later so Kettu can enforce a ` +
          `Routine's permissions. ${this.eligibleText()}`,
      )
    }
    if (status.disabled) {
      throw new Refusal(
        `Nothing was done: ${status.name} is turned off in Settings › Agents. ${this.eligibleText()}`,
      )
    }
    return status.id
  }

  private eligibleText(): string {
    const eligible = this.deps
      .agents()
      .filter(
        (s) =>
          s.registered !== false &&
          !s.uninstalled &&
          !s.disabled &&
          harnessOf(s.id) !== 'fake-agent' &&
          ROUTINE_HARNESSES.includes(harnessOf(s.id)) &&
          !(harnessOf(s.id) === 'pi' && s.capabilities?.mcpHttp === false),
      )
    return eligible.length === 0
      ? 'This computer has no enabled agent available to run Routines.'
      : `Agents that run Routines here: ${eligible.map((s) => `${s.id} (${s.name})`).join(', ')}.`
  }

  /** The agent's options, read first when Kettu has none and a model or effort is asked for. */
  private async optionsOf(agentId: AgentId, pick: StartPick): Promise<AgentOptions | null> {
    const cached = this.deps.agentOptions(agentId)
    if (pick.model === undefined && pick.effort === undefined) return cached
    const agentStatus = this.deps.agents().find((status) => status.id === agentId)
    const name = agentStatus?.name ?? agentId
    const skipOfficialProbe =
      agentStatus?.officialDisabled === true || agentStatus?.signIn === 'required'
    const hasCached = this.deps.hasRawOptions ? this.deps.hasRawOptions(agentId) : cached !== null
    if (
      !skipOfficialProbe &&
      (!hasCached || ((await this.deps.optionsStale?.(agentId)) ?? false))
    ) {
      try {
        await this.deps.readOptions(agentId)
      } catch (error) {
        if (!this.deps.agentOptions(agentId)) {
          throw new Refusal(
            `Kettu could not read the models of ${name}: ${(error as Error).message.replace(/\.$/, '')}. ` +
              'Leave model and effort out, or try again.',
          )
        }
      }
    }
    const options = this.deps.agentOptions(agentId)
    if (!options) {
      throw new Refusal(
        `Kettu has not read the models of ${name} yet; it may need the user to sign in. ` +
          'Leave model and effort out.',
      )
    }
    return options
  }

  /** The option values a Routine keeps, from `carried` with the pick, as the page saves them. */
  private async routineOptions(
    agentId: AgentId,
    carried: Record<string, string | boolean>,
    pick: StartPick,
  ): Promise<RoutineOption[]> {
    const options = await this.optionsOf(agentId, pick)
    const out = pickedValues(options, carried, pick, { id: agentId, name: this.agentName(agentId) })
    if ('error' in out) throw new Refusal(`Nothing was done: ${out.error}`)
    const kept = new Set(
      [...(options?.config ?? []), ...Object.values(options?.levels ?? {})]
        .filter((option) => KEPT_CATEGORIES.has(option.category))
        .map((option) => option.id),
    )
    return Object.entries(out.values)
      .filter(([id]) => kept.has(id) || options === null)
      .map(([id, value]) => ({ id, value }))
  }

  /** The values the user last chose for the agent, of the kinds a Routine keeps. */
  private remembered(agentId: AgentId): Record<string, string | boolean> {
    const options = this.deps.agentOptions(agentId)
    if (!options) return {}
    const kept = new Set(
      [...options.config, ...Object.values(options.levels)]
        .filter((o) => KEPT_CATEGORIES.has(o.category))
        .map((o) => o.id),
    )
    return Object.fromEntries(Object.entries(options.remembered).filter(([id]) => kept.has(id)))
  }

  /** The model's and effort's names in the agent's menus, for a Routine's option values. */
  private optionNames(
    agentId: AgentId,
    options: readonly RoutineOption[],
  ): { model: string | null; effort: string | null } {
    const cached = this.deps.agentOptions(agentId)
    const values = new Map(options.map((o) => [o.id, o.value]))
    const named = (option: ConfigOption | undefined): string | null => {
      const value = option ? values.get(option.id) : undefined
      if (typeof value !== 'string') return null
      return option!.choices?.find((choice) => choice.value === value)?.name ?? value
    }
    const model = modelOption(cached)
    const modelValue = model ? values.get(model.id) : undefined
    const level =
      typeof modelValue === 'string' && modelHasNoLevels(cached?.noLevels, modelValue)
        ? undefined
        : [
            ...(typeof modelValue === 'string' && cached?.levels[modelValue]
              ? [cached.levels[modelValue]]
              : []),
            ...(cached?.config.filter((o) => o.category === 'thought_level') ?? []),
          ].find((o) => values.has(o.id))
    return { model: named(model), effort: named(level) }
  }

  private cardOf(
    routine: Omit<Routine, 'id' | 'createdAt' | 'updatedAt' | 'checkedThrough'>,
    bots?: ReadonlyMap<string, RoutineBotInfo>,
  ): RoutineCardFields {
    const bot = routine.botId ? (bots?.get(routine.botId) ?? null) : null
    const inherits =
      bot !== null &&
      (routine.inheritBotAgent === true ||
        (routine.options.length === 0 && routine.agentId === bot.agentId))
    const effectiveAgentId = bot && routine.inheritBotAgent ? bot.agentId : routine.agentId
    const names = this.optionNames(effectiveAgentId, routine.options)
    const cached = this.deps.agentOptions(effectiveAgentId)
    const modelOptId = modelOption(cached)?.id ?? 'model'
    const effortOptId =
      (bot?.model ? cached?.levels[bot.model]?.id : undefined) ??
      cached?.config.find((o) => o.category === 'thought_level')?.id ??
      'thought_level'
    const model =
      inherits && names.model === null && bot?.model
        ? (this.optionNames(effectiveAgentId, [{ id: modelOptId, value: bot.model }]).model ??
          bot.model)
        : names.model
    const effort =
      inherits && names.effort === null && bot?.effort
        ? (this.optionNames(effectiveAgentId, [
            ...(bot.model ? [{ id: modelOptId, value: bot.model }] : []),
            { id: effortOptId, value: bot.effort },
          ]).effort ?? bot.effort)
        : names.effort
    return {
      name: routine.name,
      prompt: routine.prompt,
      schedule: routine.trigger.schedule,
      projectPath: routine.projectPath,
      ...(routine.readRoots !== undefined ? { readRoots: [...routine.readRoots] } : {}),
      ...(routine.botId
        ? {
            botId: routine.botId,
            ...(bot ? { botName: bot.name, botHandle: bot.handle } : {}),
          }
        : {}),
      agentId: effectiveAgentId,
      model,
      effort,
      scope: routine.scope,
      ...(routine.permissionMode !== undefined ? { permissionMode: routine.permissionMode } : {}),
      ...(routine.allowSubsessions !== undefined
        ? { allowSubsessions: routine.allowSubsessions }
        : {}),
      ...(routine.reportPolicy !== undefined ? { reportPolicy: routine.reportPolicy } : {}),
      timeLimitMinutes: routine.timeLimitMinutes,
      enabled: routine.enabled,
      ...(routine.targetSessionId
        ? {
            targetTitle: this.deps.sessionTitle?.(routine.targetSessionId) ?? '',
            sendMode: routine.sendMode ?? 'queue',
          }
        : {}),
    }
  }

  private async projectOf(value: unknown): Promise<string | null> {
    if (value === null) return null
    if (typeof value !== 'string' || value.length === 0 || value.length > PATH_CHARS) {
      throw new Refusal("project must be a project's folder, or null for the Routine's own folder.")
    }
    const found = await this.deps.project(value)
    if (found === null) {
      throw new Refusal(
        `Nothing was done: ${value} is not one of Kettu's projects on this computer. Name a ` +
          "project's folder as the sidebar lists it, or null for the Routine's own folder.",
      )
    }
    return found
  }

  /** 校验并规范化额外可读文件夹路径列表，不存在或非目录直接拒绝。 */
  private async readRootsOf(value: unknown): Promise<string[]> {
    if (!Array.isArray(value)) {
      throw new Refusal('readRoots must be a list of existing folder paths.')
    }
    if (value.length > ROUTINE_READ_ROOTS_LIMIT) {
      throw new Refusal(`readRoots may list at most ${ROUTINE_READ_ROOTS_LIMIT} folders.`)
    }
    const resolve = this.deps.folder ?? this.deps.project
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
      if (
        typeof item !== 'string' ||
        item.length === 0 ||
        item.length > PATH_CHARS ||
        item.includes('\0')
      ) {
        throw new Refusal('Each readRoots entry must be an existing folder path.')
      }
      const found = await resolve(item)
      if (found === null) {
        throw new Refusal(`Nothing was done: ${item} is not an existing folder on this computer.`)
      }
      if (!seen.has(found)) {
        seen.add(found)
        out.push(found)
      }
    }
    return out
  }

  /**
   * Whether list_routines shows the caller's session the Routine: one a Bot works for, or one
   * bound to a Bot's private chat, only where that Bot may be seen, also once that chat is gone.
   * Changing one bound to a session is that session's alone (`assertOwnBinding`).
   */
  private canSee(caller: Caller, routine: RoutineView): boolean {
    const botId = routine.botId ?? routine.target?.botId ?? routine.targetBotId
    return !botId || !this.deps.canSeeBot || this.deps.canSeeBot(caller.sessionId, botId)
  }

  private async routineView(input: Record<string, unknown>): Promise<RoutineView> {
    const id = input.routine
    if (typeof id !== 'string' || !ROUTINE_ID.test(id)) {
      throw new Refusal(
        "routine must be a Routine's id from list_routines, such as r-0123456789ab.",
      )
    }
    const { routines } = await this.deps.list()
    const view = routines.find((routine) => routine.id === id)
    if (!view) {
      throw new Refusal(
        `There is no Routine ${id} on this computer. Call list_routines for the ids.`,
      )
    }
    return view
  }

  /**
   * Looks at the Routine again once the user answers the card: bound to another session
   * meanwhile, it is no longer this session's to change, run or delete.
   */
  private async recheck(caller: Caller, view: RoutineView): Promise<void> {
    const now = await this.routineView({ routine: view.id })
    assertOwnBinding(now, caller)
    if ((now.targetSessionId ?? null) !== (view.targetSessionId ?? null)) {
      throw new Refusal(
        `Routine ${view.id} "${view.name}" was bound to another session meanwhile. Nothing was done.`,
      )
    }
  }

  private async planCreate(
    caller: Caller,
    input: unknown,
  ): Promise<Plan | { result: CallToolResult }> {
    const by = this.holdOf(caller)
    const o = fields(input, Object.keys(SETTINGS))
    const now = this.now()
    const prompt = promptOf(o.prompt)
    if (o.schedule === undefined) throw new Refusal('schedule is missing: say when it runs.')
    const schedule = scheduleOf(o.schedule, now)
    const name = optionalString(o, 'name', ROUTINE_NAME_CHARS) ?? ''
    const bind = flagOf(o.bindToCurrentSession, 'bindToCurrentSession') === true
    const sendMode = sendModeOf(o.sendMode)
    if (bind) {
      if (caller.external) {
        throw new Refusal('bindToCurrentSession needs a session of Kettu to bind the Routine to.')
      }
      assertBoundFields(o)
    }
    const bots = await this.botsById()
    let targetBot: RoutineBotInfo | null = null
    if (bind) {
      targetBot = null
    } else if ('bot' in o && o.bot !== undefined) {
      targetBot = o.bot === null ? null : this.resolveBotArg(o.bot, caller, bots)
    } else {
      const ownBotId = this.deps.sessionBot?.(caller.sessionId) ?? null
      targetBot = ownBotId ? (bots.get(ownBotId) ?? null) : null
    }
    const agentArg = optionalString(o, 'agent', AGENT_CHARS)
    const modelArg = optionalString(o, 'model', OPTION_CHARS)
    const effortArg = optionalString(o, 'effort', OPTION_CHARS)
    const inheritBotAgent =
      targetBot !== null &&
      agentArg === undefined &&
      modelArg === undefined &&
      effortArg === undefined
    let agentId: AgentId
    if (agentArg !== undefined) {
      agentId = this.routineAgent(agentArg)
    } else if (targetBot !== null) {
      agentId = this.routineAgent(targetBot.agentId)
    } else {
      const own = this.deps.sessionAgent(caller.sessionId)
      if (own === null || !ROUTINE_HARNESSES.includes(harnessOf(own))) {
        throw new Refusal(
          `agent is missing, and your own agent cannot run Routines. ${this.eligibleText()}`,
        )
      }
      agentId = this.routineAgent(own)
    }
    const pick: StartPick = {
      ...(modelArg !== undefined ? { model: modelArg } : {}),
      ...(effortArg !== undefined ? { effort: effortArg } : {}),
    }
    const options =
      inheritBotAgent || bind
        ? []
        : await this.routineOptions(agentId, this.remembered(agentId), pick)
    const projectPath =
      'project' in o
        ? await this.projectOf(o.project)
        : caller.external
          ? caller.project || null
          : this.deps.sessionProject(caller.sessionId)
    const readRoots =
      o.readRoots === undefined || o.readRoots === null
        ? undefined
        : await this.readRootsOf(o.readRoots)
    const scope: PermissionScope = {
      level: o.scope === undefined || o.scope === null ? DEFAULT_SCOPE.level : levelOf(o.scope),
      web: o.web === undefined || o.web === null ? DEFAULT_SCOPE.web : webOf(o.web),
    }
    const permissionMode = permissionModeOf(o.permissionMode)
    if (targetBot !== null && permissionMode) {
      await this.assertBotPermissionModeWithinGrant(
        targetBot,
        targetBot.id,
        projectPath,
        permissionMode,
      )
    }
    const allowSubsessions = flagOf(o.allowSubsessions, 'allowSubsessions')
    const reportPolicy = reportPolicyOf(o.reportPolicy)
    const draft: RoutineDraft = {
      name,
      prompt,
      agentId,
      projectPath,
      ...(readRoots && readRoots.length > 0 ? { readRoots } : {}),
      ...(targetBot ? { botId: targetBot.id } : {}),
      ...(inheritBotAgent ? { inheritBotAgent: true } : {}),
      options,
      trigger: { kind: 'schedule', schedule },
      scope,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(allowSubsessions !== undefined ? { allowSubsessions } : {}),
      ...(reportPolicy !== undefined ? { reportPolicy } : {}),
      timeLimitMinutes:
        o.timeLimitMinutes === undefined || o.timeLimitMinutes === null
          ? DEFAULT_TIME_LIMIT
          : timeLimitOf(o.timeLimitMinutes),
      keptRunSessions: DEFAULT_KEPT_RUN_SESSIONS,
      ...(bind ? { targetSessionId: caller.sessionId } : {}),
      ...(bind && sendMode === 'steer' ? { sendMode } : {}),
    }
    const routine = this.cardOf({ ...draft, name: routineName(name, prompt), enabled: true }, bots)
    return {
      ask: {
        action: 'create',
        routineId: null,
        routine,
        before: null,
        sessions: null,
        ...(by ? { hold: by } : {}),
      },
      targets: [privilegeTargetOf(draft)],
      apply: async () => {
        const view = await this.deps.create(draft, by)
        const next =
          view.nextRunAt === null ? '' : ` Its first run is at ${localTime(view.nextRunAt)}.`
        const botNote = targetBot
          ? ` Assigned to Bot "${targetBot.name}" (@${targetBot.handle}).`
          : bind
            ? ' Its runs come into this session as new turns.'
            : ''
        return {
          routineId: view.id,
          text: `The user pressed Create. Routine ${view.id} "${view.name}" is created and on: ${scheduleText(view.trigger.schedule)}.${botNote}${next}`,
          data: {
            routine: view.id,
            name: view.name,
            botId: view.botId ?? null,
            bot: targetBot
              ? { id: targetBot.id, handle: targetBot.handle, name: targetBot.name }
              : null,
            reportPolicy: effectiveRoutineReportPolicy(view.reportPolicy),
            nextRun: view.nextRunAt === null ? null : localTime(view.nextRunAt),
            boundToCurrentSession: bind,
          },
        }
      },
    }
  }

  private async planUpdate(
    caller: Caller,
    input: unknown,
  ): Promise<Plan | { result: CallToolResult }> {
    const by = this.holdOf(caller)
    const o = fields(input, ['routine', ...Object.keys(SETTINGS), 'enabled'])
    const [view, bots] = await Promise.all([this.routineView(o), this.botsById()])
    assertOwnBinding(view, caller)
    const now = this.now()
    const changes: RoutineChanges = {}
    const bind = flagOf(o.bindToCurrentSession, 'bindToCurrentSession')
    if (bind === true && caller.external) {
      throw new Refusal('bindToCurrentSession needs a session of Kettu to bind the Routine to.')
    }
    if (bind === true && view.botId) {
      throw new Refusal(
        `Nothing was done: Routine ${view.id} "${view.name}" works for a Bot. Unbind it first ` +
          '(bot: null), then bind it to this session.',
      )
    }
    if (bind === true && !view.targetSessionId) changes.targetSessionId = caller.sessionId
    if (bind === false && view.targetSessionId) changes.targetSessionId = null
    if (bind ?? Boolean(view.targetSessionId)) assertBoundFields(o)
    const sendMode = sendModeOf(o.sendMode)
    if (sendMode !== undefined && sendMode !== (view.sendMode ?? 'queue')) {
      changes.sendMode = sendMode
    }
    const nextName = optionalString(o, 'name', ROUTINE_NAME_CHARS)
    if (nextName !== undefined && nextName.trim() !== view.name) changes.name = nextName
    if (o.prompt !== undefined && o.prompt !== null) {
      const prompt = promptOf(o.prompt)
      if (prompt !== view.prompt) changes.prompt = prompt
    }
    if (o.schedule !== undefined && o.schedule !== null) {
      const schedule = scheduleOf(o.schedule, now)
      // An every schedule keeps its start when only its length is named again.
      const same =
        schedule.kind === 'every' && view.trigger.schedule.kind === 'every'
          ? schedule.minutes === view.trigger.schedule.minutes
          : sameSchedule(schedule, view.trigger.schedule)
      if (!same) changes.trigger = { kind: 'schedule', schedule }
    }
    let nextBotId: string | null = view.botId ?? null
    if ('bot' in o && o.bot !== undefined) {
      if (o.bot === null) {
        if (view.botId) {
          changes.botId = null
          if (view.inheritBotAgent) changes.inheritBotAgent = false
        }
        nextBotId = null
      } else {
        const resolved = this.resolveBotArg(o.bot, caller, bots)
        nextBotId = resolved.id
        if (resolved.id !== (view.botId ?? null)) {
          changes.botId = resolved.id
        }
      }
    }
    let agentId = view.agentId
    const nextAgent = optionalString(o, 'agent', AGENT_CHARS)
    if (nextAgent !== undefined) {
      agentId = this.routineAgent(nextAgent)
      if (agentId !== view.agentId) changes.agentId = agentId
    }
    const nextModel = optionalString(o, 'model', OPTION_CHARS)
    const nextEffort = optionalString(o, 'effort', OPTION_CHARS)
    const pick: StartPick = {
      ...(nextModel !== undefined ? { model: nextModel } : {}),
      ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    }
    const explicitAgentOrOptions =
      nextAgent !== undefined || pick.model !== undefined || pick.effort !== undefined
    if (changes.agentId !== undefined || pick.model !== undefined || pick.effort !== undefined) {
      const carried =
        changes.agentId !== undefined
          ? this.remembered(agentId)
          : Object.fromEntries(view.options.map((option) => [option.id, option.value]))
      const options = await this.routineOptions(agentId, carried, pick)
      if (!sameOptions(options, view.options)) changes.options = options
    }
    if (explicitAgentOrOptions && view.inheritBotAgent) {
      changes.inheritBotAgent = false
    } else if (
      !explicitAgentOrOptions &&
      changes.botId &&
      nextBotId !== null &&
      view.options.length === 0
    ) {
      const boundBot = bots.get(nextBotId)
      if (boundBot && view.agentId === boundBot.agentId && !view.inheritBotAgent) {
        changes.inheritBotAgent = true
      }
    }
    if ('project' in o) {
      const projectPath = await this.projectOf(o.project)
      if (projectPath !== view.projectPath) changes.projectPath = projectPath
    }
    if (o.readRoots !== undefined && o.readRoots !== null) {
      const nextReadRoots = await this.readRootsOf(o.readRoots)
      if (!sameReadRoots(nextReadRoots, view.readRoots)) changes.readRoots = nextReadRoots
    }
    const hasScope = o.scope !== undefined && o.scope !== null
    const hasWeb = o.web !== undefined && o.web !== null
    if (hasScope || hasWeb) {
      const scope: PermissionScope = {
        level: hasScope ? levelOf(o.scope) : view.scope.level,
        web: hasWeb ? webOf(o.web) : view.scope.web,
      }
      if (scope.level !== view.scope.level || scope.web !== view.scope.web) changes.scope = scope
    }
    if ('permissionMode' in o && o.permissionMode !== undefined) {
      const nextMode = permissionModeOf(o.permissionMode) ?? null
      if (nextMode !== (view.permissionMode ?? null)) changes.permissionMode = nextMode
    }
    const resultingProjectPath =
      changes.projectPath !== undefined ? changes.projectPath : view.projectPath
    const resultingPermissionMode =
      changes.permissionMode !== undefined ? changes.permissionMode : (view.permissionMode ?? null)
    const permissionTargetTouched =
      'permissionMode' in o || changes.botId !== undefined || changes.projectPath !== undefined
    if (nextBotId !== null && resultingPermissionMode !== null && permissionTargetTouched) {
      await this.assertBotPermissionModeWithinGrant(
        bots.get(nextBotId) ?? null,
        nextBotId,
        resultingProjectPath,
        resultingPermissionMode,
      )
    }
    if (o.allowSubsessions !== undefined && o.allowSubsessions !== null) {
      const nextAllow = flagOf(o.allowSubsessions, 'allowSubsessions')
      if (nextAllow !== undefined && nextAllow !== (view.allowSubsessions === true)) {
        changes.allowSubsessions = nextAllow
      }
    }
    if (o.reportPolicy !== undefined && o.reportPolicy !== null) {
      const nextReportPolicy = reportPolicyOf(o.reportPolicy)
      if (
        nextReportPolicy !== undefined &&
        nextReportPolicy !== effectiveRoutineReportPolicy(view.reportPolicy)
      ) {
        changes.reportPolicy = nextReportPolicy
      }
    }
    if (o.timeLimitMinutes !== undefined && o.timeLimitMinutes !== null) {
      const limit = timeLimitOf(o.timeLimitMinutes)
      if (limit !== view.timeLimitMinutes) changes.timeLimitMinutes = limit
    }
    if (o.enabled !== undefined && o.enabled !== null) {
      if (typeof o.enabled !== 'boolean') throw new Refusal('enabled must be true or false.')
      if (o.enabled !== view.enabled) changes.enabled = o.enabled
    }
    const schedule = changes.trigger?.schedule ?? view.trigger.schedule
    const enabled = changes.enabled ?? view.enabled
    // A one-time Routine whose time passed runs again only at a new time.
    if (enabled && (changes.enabled === true || changes.trigger) && schedule.kind === 'once') {
      const problem = validateSchedule(schedule, now)
      if (problem) {
        throw new Refusal(
          `Nothing was done: the schedule cannot run, since ${problemText(problem)}. Give a new schedule with it.`,
        )
      }
    }
    if (Object.keys(changes).length === 0) {
      return {
        result: reply(
          `Nothing to change: Routine ${view.id} "${view.name}" already has those settings.`,
          {
            changed: false,
          },
        ),
      }
    }
    const before = this.cardOf(view, bots)
    const afterRoutine = {
      ...view,
      ...changes,
      name:
        changes.name !== undefined
          ? routineName(changes.name, changes.prompt ?? view.prompt)
          : view.name,
      trigger: changes.trigger ?? view.trigger,
      enabled,
    }
    const after = this.cardOf(afterRoutine, bots)
    return {
      ask: {
        action: 'update',
        routineId: view.id,
        routine: after,
        before,
        sessions: null,
        ...heldAsk(view, by),
      },
      targets: [privilegeTargetOf(view), privilegeTargetOf(afterRoutine)],
      apply: async () => {
        await this.recheck(caller, view)
        const next = await this.deps.update(view.id, changes, by)
        const changed = Object.keys(changes).map((key) =>
          key === 'trigger' ? 'schedule' : key === 'botId' ? 'bot' : key,
        )
        const when =
          next.nextRunAt === null
            ? next.enabled
              ? ''
              : ' It is off.'
            : ` Its next run is at ${localTime(next.nextRunAt)}.`
        return {
          routineId: next.id,
          text: `The user pressed Change. Routine ${next.id} "${next.name}" is changed: ${changed.join(', ')}.${when}`,
          data: {
            routine: next.id,
            changed,
            botId: next.botId ?? null,
            reportPolicy: effectiveRoutineReportPolicy(next.reportPolicy),
          },
        }
      },
    }
  }

  /** Read when it asks: its turn may be another one by the time the user answers the card. */
  private holdOf(caller: Caller): RoutineHold | null {
    return this.deps.holdOf?.(caller.sessionId) ?? null
  }

  private async planDelete(caller: Caller, input: unknown): Promise<Plan> {
    const by = this.holdOf(caller)
    const o = fields(input, ['routine'])
    const [view, bots] = await Promise.all([this.routineView(o), this.botsById()])
    assertOwnBinding(view, caller)
    return {
      ask: {
        action: 'delete',
        routineId: view.id,
        routine: this.cardOf(view, bots),
        before: null,
        sessions: view.sessions,
        ...(by ? { hold: by } : {}),
      },
      apply: async () => {
        await this.recheck(caller, view)
        await this.deps.delete(view.id)
        return {
          routineId: view.id,
          text:
            `The user pressed Delete. Routine ${view.id} "${view.name}" is deleted, with ` +
            `${view.sessions} run session${view.sessions === 1 ? '' : 's'}.`,
          data: { routine: view.id, deleted: true },
        }
      },
    }
  }

  private async planRun(caller: Caller, input: unknown): Promise<Plan> {
    const by = this.holdOf(caller)
    const o = fields(input, ['routine'])
    const [view, bots] = await Promise.all([this.routineView(o), this.botsById()])
    assertOwnBinding(view, caller)
    if (view.activeRun) {
      throw new Refusal(
        `Nothing was done: Routine ${view.id} "${view.name}" already has a run going ` +
          `(${view.activeRun.status}). Wait for it to end, then ask again.`,
      )
    }
    return {
      ask: {
        action: 'run',
        routineId: view.id,
        routine: this.cardOf(view, bots),
        before: null,
        sessions: null,
        ...heldAsk(view, by),
      },
      targets: [privilegeTargetOf(view)],
      apply: async () => {
        await this.recheck(caller, view)
        const run = await this.deps.runNow(view.id, by, caller.sessionId)
        const where = view.targetSessionId
          ? 'its prompt comes into this session as a new turn once this one ends'
          : 'it works in a session of its own'
        const queued =
          run.status === 'queued' && !view.targetSessionId
            ? ` It waits for a free slot, since at most ${WORKING_RUNS} runs work at once.`
            : ''
        return {
          routineId: view.id,
          text:
            `The user pressed Run. Run ${run.id} of Routine ${view.id} "${view.name}" started: ` +
            `${where}, and list_routines shows how it went.${queued}`,
          data: { routine: view.id, run: run.id, status: run.status },
        }
      },
    }
  }

  /** Executes a non-destructive Routine plan immediately and leaves a settled inline record. */
  private async applyDirectly(sessionId: string, plan: Plan): Promise<CallToolResult> {
    try {
      const done = await plan.apply()
      this.deps.recordApplied?.(sessionId, plan.ask, { kind: 'done', routineId: done.routineId })
      const text = done.text.replace(/^The user pressed \w+\.\s*/, '')
      return reply(text, { done: true, appliedDirectly: true, ...done.data })
    } catch (error) {
      const message = (error as Error).message
      this.deps.recordApplied?.(sessionId, plan.ask, { kind: 'failed', message })
      throw new Refusal(`Kettu could not complete it: ${message}`)
    }
  }

  /** Opens the card and waits for its answer up to the call's deadline. */
  private async open(sessionId: string, key: string, plan: Plan): Promise<CallToolResult> {
    const card = this.deps.ask(sessionId, plan.ask)
    if (!card) throw new Refusal('This session is not open, so it shows no card. Nothing was done.')
    const job: CardJob = {
      key,
      action: plan.ask.action,
      name: plan.ask.routine.name,
      confirmed: false,
      result: null!,
    }
    job.result = card.answer.then((answer) => {
      job.confirmed = answer.decision === 'confirm'
      return this.answered(sessionId, card.entryId, plan, answer)
    })
    job.result.catch(() => {})
    this.jobs.set(sessionId, [...(this.jobs.get(sessionId) ?? []), job])
    return this.follow(sessionId, job, Date.now() + CONTROL_WAIT_MS)
  }

  /** Does what the user approved, or says why nothing happened. */
  private async answered(
    sessionId: string,
    entryId: string,
    plan: Plan,
    answer: RoutineAnswer,
  ): Promise<CallToolResult> {
    const words = ACTION_WORDS[plan.ask.action]
    if (answer.decision !== 'confirm') {
      const text =
        answer.decision === 'decline'
          ? `The user chose Don't. Nothing was ${words.done}; do not ask to ${words.verb} it again unless they ask.`
          : answer.decision === 'expired'
            ? `The user did not answer within 10 minutes, so nothing was ${words.done}.`
            : `The turn ended before the user answered, so nothing was ${words.done}.`
      return reply(text, { done: false })
    }
    try {
      const done = await plan.apply()
      this.deps.settle(sessionId, entryId, { kind: 'done', routineId: done.routineId })
      return reply(done.text, { done: true, ...done.data })
    } catch (error) {
      const message = (error as Error).message
      this.deps.settle(sessionId, entryId, { kind: 'failed', message })
      throw new Refusal(`The user pressed ${words.button}, but Kettu could not do it: ${message}`)
    }
  }

  /** The card's outcome once it has one, or by the deadline that the user has not answered yet. */
  private async follow(sessionId: string, job: CardJob, deadline: number): Promise<CallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))
    })
    try {
      const result = await Promise.race([job.result, late])
      if (result === null) return stillWaiting(job)
      this.done(sessionId, job)
      return result
    } catch (error) {
      this.done(sessionId, job)
      if (error instanceof Refusal) return failed(error.message)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private done(sessionId: string, job: CardJob): void {
    const left = (this.jobs.get(sessionId) ?? []).filter((other) => other !== job)
    if (left.length > 0) this.jobs.set(sessionId, left)
    else this.jobs.delete(sessionId)
  }
}

/** For the card: how far the Routine's runs go once the turn `by` acted on it. */
function heldAsk(view: RoutineView, by: RoutineHold | null): Pick<RoutineAsk, 'hold'> {
  const hold = by && joinedHold(routineHoldOf(view), by)
  return hold ? { hold: { ...hold, outside: by.outside } } : {}
}

const LOST_WORDS: Record<RoutineTargetLoss, string> = {
  deleted: 'was deleted',
  archived: 'was archived',
  refused: 'takes no more runs',
}

/** Where a bound Routine's runs go, as list_routines tells it; '' for one with sessions of its own. */
function boundText(view: RoutineView): string {
  const id = view.targetSessionId
  if (!id) return ''
  const title = view.target?.title ? ` "${view.target.title}"` : ''
  const lost = view.targetLost
    ? `, off since that session ${LOST_WORDS[view.targetLost.reason]}`
    : ''
  return `\n  runs in session ${id}${title} as new turns (${view.sendMode ?? 'queue'})${lost}`
}

function runData(run: RoutineRun): Record<string, unknown> {
  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    startedAt: run.startedAt === null ? null : localTime(run.startedAt),
    endedAt: run.endedAt === null ? null : localTime(run.endedAt),
    error: run.error?.message ?? null,
  }
}

function stillWaiting(job: CardJob): CallToolResult {
  const words = ACTION_WORDS[job.action]
  const tool = words.tool
  const text = job.confirmed
    ? `The user pressed ${words.button} and Kettu is doing it. Call ${tool} again with the same arguments for the outcome.`
    : `The user has not answered the card to ${words.verb} the Routine "${job.name}" yet, and nothing was done. Call ${tool} again with the same arguments to keep waiting on the same card; it shows no second one.`
  return reply(text, { waiting: true, confirmed: job.confirmed })
}
