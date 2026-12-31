// The notch island's view, built by main from what each host reports: its rows in the order to
// show them, the requests that wait with the options the island may answer, the summary, and
// every word in the current language. The helper sorts, counts and words nothing itself.

import { createHash } from 'node:crypto'
import { basename, isAbsolute, relative } from 'node:path'
import {
  showsFailure,
  type AgentOptions,
  type AgentStatus,
  type PlanProgress,
  type SessionActivity,
  type SessionSummary,
} from '@shared/agent-host'
import { commandOf, filesOf, howShown } from '@shared/asked-text'
import { botSessionTitle } from '@shared/bots'
import type { BrowserOriginDecision } from '@shared/browser'
import type { ComputerAppDecision } from '@shared/computer-use'
import type { PendingRequest, PendingTool } from '@shared/pending-requests'
import type { LimitView } from '@shared/plan-limits'
import type { PlacedEntry } from '@shared/plugin-placed'
import { endingWindow, expiryOf, knownExpiry } from '@shared/prompt-cache'
import {
  activeSubagentCount,
  groupSessions,
  hasUnreadReply,
  isGroupRunning,
  listed,
  needsYou,
  reachedLimit,
  runningSubagentCounts,
  sessionModel,
  waitsForBackground,
} from '@shared/session-groups'
import type { AgentId, PermissionKind, ToolKind } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { modelWaitKind, type TurnPhase } from '@shared/turn-phase'
import type { StepState } from '@shared/workflow'
import { KETTU_SERVER, mcpCallOf } from '@shared/mcp-call'
import type { UpdateStatus } from '@shared/updates'
import { islandT, kettuToolT } from '../i18n'
import { fitsCard } from './card-text'
import { buildNotices, type NoticeAction } from './notices'
import { limitLabel, limitPhrase } from './windows'
import type {
  IslandGroup,
  IslandHost,
  IslandNotice,
  IslandPhase,
  IslandOptionStyle,
  IslandRequest,
  IslandRequestKind,
  IslandRow,
  IslandStatus,
  IslandSummary,
  IslandView,
} from './protocol'

/** Sessions that finished out of view, listed after the running ones. */
const FINISHED_ROWS = 5
/** The latest other sessions of the last day, listed after the rest. */
const IDLE_ROWS = 6
const IDLE_WITHIN_MS = 24 * 60 * 60_000
const MAX_REQUEST_LINES = 6
const MAX_LINE_CHARS = 300
/** The longest text a request is sent whole with, and what all of a view's requests share. */
const MAX_WHOLE_CHARS = 20_000
const MAX_WHOLE_TOTAL_CHARS = 200_000

type BotNameSource = { botNames?: ReadonlyMap<string, string> }

/** What one host reports, as the bridge keeps it. */
export interface HostState {
  /** The key its rows and requests carry: `local` for this computer. */
  key: string
  host: IslandHost | null
  sessions: ReadonlyMap<string, SessionSummary>
  agents: ReadonlyMap<AgentId, AgentStatus>
  options: ReadonlyMap<AgentId, AgentOptions>
  /** What waits in each session that waits, as last read. */
  requests: ReadonlyMap<string, { requests: PendingRequest[]; askedAt: Record<string, number> }>
  /** Each task, by id, for its steps' rows and for what it waits for. */
  tasks: ReadonlyMap<string, IslandTaskState>
  /** 该宿主上每个 Bot 的最新名称（按 botId 索引），用于实时渲染 Bot 会话标题。 */
  botNames: ReadonlyMap<string, string>
}

/** What the island keeps of a task. */
export interface IslandTaskState {
  title: string
  /**
   * It waits for the user's answer in Kettu: a document to review or a step of their own. A step
   * that is stuck or waits for a plan limit is no request.
   */
  asksYou: boolean
  steps: { id: string; name: string; state: StepState; sessionId: string | null }[]
  updatedAt: number
}

/** A call the island's answer turns into, on the host of its request. */
export type HostAnswer =
  | {
      method: 'permissions.respond'
      params: {
        sessionId: string
        requestId: string
        optionId?: string
        answers?: { question: number; choices: number[] }[]
      }
    }
  | {
      method: 'browser.answerOrigin'
      params: { sessionId: string; entryId: string; decision: BrowserOriginDecision }
    }
  | {
      method: 'computer.answerApp'
      params: { sessionId: string; entryId: string; decision: ComputerAppDecision }
    }

/** What main keeps of a request it sent: where it is and what each option does. */
export interface SentRequest {
  hostKey: string
  sessionId: string
  entryId: string
  answers: ReadonlyMap<string, HostAnswer>
  /** What paths are shown relative to. */
  projectPath: string
  /** The text it was sent with, which an answer that allows it is about. */
  lines: readonly string[]
  /** The `whole` it was sent with; null for a request that was not sent whole. */
  whole: string | null
}

export interface BuiltView {
  view: IslandView
  rows: ReadonlyMap<string, { hostKey: string; sessionId: string }>
  requests: ReadonlyMap<string, SentRequest>
  /** What each request belongs to, which opening it in Kettu goes to. */
  owners: ReadonlyMap<string, RequestOwner>
  /** What each notice does when clicked. */
  notices: ReadonlyMap<string, NoticeAction>
}

export type RequestOwner =
  | {
      hostKey: string
      sessionId: string
      entryId?: string
      decisionEntryId?: string
      taskId?: never
    }
  | { hostKey: string; taskId: string }

const ORIGIN_DECISIONS: BrowserOriginDecision[] = ['session', 'project', 'deny']
const APP_DECISIONS: ComputerAppDecision[] = ['session', 'always', 'deny']

const TOOL_KEY = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  search: 'search',
  execute: 'execute',
  think: 'other',
  fetch: 'fetch',
  switch_mode: 'switchMode',
  other: 'other',
} as const satisfies Record<ToolKind, string>

const FILE_KINDS = new Set<ToolKind>(['read', 'edit', 'delete', 'move'])
/** The kinds that change files, which a request must name. */
const CHANGE_KINDS = new Set<ToolKind>(['edit', 'delete', 'move'])

const OPTION_STYLE: Record<PermissionKind, IslandOptionStyle> = {
  allow_once: 'allow_once',
  allow_always: 'allow_always',
  reject_once: 'deny',
  reject_always: 'deny',
}

/**
 * The permission card's answers, as the window's card has them: its first denial, then one allow
 * of each kind, once first. Anything else is answered in Kettu.
 */
function permissionChoices<T extends { kind: PermissionKind }>(options: readonly T[]): T[] {
  const deny =
    options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always')
  const once = options.find((o) => o.kind === 'allow_once')
  const always = options.find((o) => o.kind === 'allow_always')
  return [deny, once, always].filter((o) => o !== undefined)
}

/**
 * The card's words for an answer, the window's, so the three fit on one line; an agent's own may
 * spell out a scope at length, which Kettu shows. Null for an answer that keeps its own words.
 */
function answerLabel(style: IslandOptionStyle): string | null {
  switch (style) {
    case 'deny':
      return islandT('request.answer.deny')
    case 'allow_once':
      return islandT('request.answer.allowOnce')
    case 'allow_always':
      return islandT('request.answer.allowAlways')
    default:
      return null
  }
}

/** The permission card's order: any other option, the denials, then the allows, once first. */
const CARD_ORDER: Record<IslandOptionStyle, number> = {
  normal: 0,
  recommended: 0,
  deny: 1,
  allow_once: 2,
  allow_always: 3,
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line
}

/** A command's lines as they are written, without the empty ones; a very long one is cut. */
function shortLines(command: string): string[] {
  return command
    .split('\n')
    .filter((line) => line.trim())
    .map((line) =>
      line.length > MAX_LINE_CHARS ? `${cutText(line, MAX_LINE_CHARS - 1)}…` : line.trimEnd(),
    )
}

/** A text's lines just as they are, but for the empty ones around it. */
function wholeLines(text: string): string[] {
  return text
    .replace(/^(?:[^\S\n]*\n)+/, '')
    .trimEnd()
    .split('\n')
}

/** A file as the project names it, or as it is when it lies outside. */
function shownPath(path: string, projectPath: string): string {
  if (!isAbsolute(path) || !projectPath) return path
  const inside = relative(projectPath, path)
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path
}

/** An MCP tool as the thread names it: Kettu's own by what it does, another's as `server: tool`. */
function mcpName(title: string): string | null {
  const call = mcpCallOf(title)
  if (!call) return null
  if (call.server !== KETTU_SERVER) {
    return islandT('line.mcp', { server: call.server, tool: call.tool })
  }
  return kettuToolT(call.tool as never, { defaultValue: call.tool }) as string
}

/**
 * The command an MCP tool's call runs, for the tools that run one. The hosts keep a call's input as
 * its JSON, or as the command alone when it has one.
 */
function mcpCommand(rawInput: string | null | undefined): string | null {
  const raw = rawInput?.trim()
  if (!raw) return null
  try {
    const input = JSON.parse(raw) as unknown
    if (typeof input !== 'object' || input === null) return null
    const { command } = input as { command?: unknown }
    return typeof command === 'string' && command.trim() ? command : null
  } catch {
    return raw
  }
}

/** A call as one line: "Run pnpm test", "Edit src/app.ts", or its title. */
function toolLine(
  tool: { toolKind: ToolKind; title: string; detail: string | null },
  projectPath: string,
): string {
  const mcp = mcpName(tool.title)
  if (mcp) return tool.detail ? `${mcp} · ${clip(tool.detail)}` : mcp
  const { toolKind, detail } = tool
  if (toolKind === 'execute') {
    return islandT('line.run', { command: clip(detail ?? tool.title.replace(/^run\s+/i, '')) })
  }
  if (FILE_KINDS.has(toolKind) && detail) {
    const key = toolKind as 'read' | 'edit' | 'delete' | 'move'
    return islandT(`line.${key}`, { path: shownPath(detail, projectPath) })
  }
  if ((toolKind === 'search' || toolKind === 'fetch') && detail) {
    return islandT(`line.${toolKind}`, { text: clip(detail) })
  }
  return clip(tool.title)
}

function pendingToolLine(tool: PendingTool, projectPath: string): string {
  if (tool.toolKind === 'execute' && !mcpName(tool.title)) {
    const lines = shortLines(commandOf(tool.rawInput) ?? '')
    if (lines.length === 0) return islandT('line.runUnsaid')
    const command = clip(lines[0]!)
    return islandT('line.run', { command: lines.length > 1 ? `${command} …` : command })
  }
  const detail =
    tool.toolKind === 'execute'
      ? (tool.rawInput?.split('\n').find((l) => l.trim()) ?? null)
      : (tool.locations[0]?.path ?? null)
  return toolLine({ toolKind: tool.toolKind, title: tool.title, detail }, projectPath)
}

function activityLine(activity: SessionActivity, projectPath: string): string {
  return toolLine(activity, projectPath)
}

/** The option names agents write may hold `code` spans, which the island shows as plain text. */
function plain(name: string): string {
  return name.replace(/`/g, '')
}

/** Whether an answer allows a permission. */
function allows(
  options: readonly { id: string; kind: PermissionKind }[],
  answer: HostAnswer,
): boolean {
  if (answer.method !== 'permissions.respond') return false
  const kind = options.find((option) => option.id === answer.params.optionId)?.kind
  return kind === 'allow_once' || kind === 'allow_always'
}

/**
 * Whether an answer to a request as it was sent may still allow what waits now: the request may
 * have changed since the island drew it, and one sent whole is allowed only with word that all of
 * it was on screen. An answer that allows nothing always may.
 */
export function mayStillAnswer(
  sent: SentRequest,
  optionId: string,
  pending: PendingRequest,
  seen?: string,
): boolean {
  const answer = sent.answers.get(optionId)
  if (!answer) return false
  if (pending.kind !== 'tool' || pending.permission.plan) return true
  if (!allows(pending.permission.options, answer)) return true
  if (sent.whole !== null && seen !== sent.whole) return false
  const room = sent.whole === null ? 0 : MAX_WHOLE_CHARS
  const now = buildRequest(pending, sent.sessionId, '', sent.projectPath, null, room)
  return (
    now.answers.has(optionId) &&
    now.request.lines.length === sent.lines.length &&
    now.request.lines.every((line, i) => line === sent.lines[i])
  )
}

interface BuiltRequest {
  request: IslandRequest
  answers: Map<string, HostAnswer>
}

/**
 * A request as the island shows it, with the calls its options make. `room` is how long a text may
 * be to go whole, 0 for a helper that draws only a few lines.
 */
function buildRequest(
  pending: PendingRequest,
  sessionId: string,
  rowKey: string,
  projectPath: string,
  askedAt: number | null,
  room: number,
): BuiltRequest {
  const key = `${rowKey}#${pending.entryId}`
  const answers = new Map<string, HostAnswer>()
  const base = { key, row: rowKey, task: null, askedAt }
  const make = (
    kind: IslandRequestKind,
    title: string,
    lines: string[],
    code: boolean,
    options: IslandRequest['options'] = [],
  ): BuiltRequest => ({
    request: { ...base, kind, title, lines: lines.slice(0, MAX_REQUEST_LINES), code, options },
    answers,
  })
  switch (pending.kind) {
    case 'tool': {
      const { tool, permission } = pending
      const { requestId } = permission
      if (permission.elicitation) {
        const { server, kind } = permission.elicitation
        const message = kind === 'form' ? permission.elicitation.message : ''
        return make(
          'kettu',
          islandT(kind === 'form' ? 'request.form' : 'request.page', { server }),
          message ? [clip(message)] : [],
          false,
        )
      }
      if (permission.questions) {
        const [first] = permission.questions
        if (!first || permission.questions.length > 1 || first.multiSelect || first.secret) {
          const many = permission.questions.length > 1
          return make(
            'kettu',
            islandT(many ? 'request.questions' : 'request.question'),
            first ? [clip(first.question)] : [],
            false,
          )
        }
        const options = first.options.map((option, i) => {
          answers.set(`q${i}`, {
            method: 'permissions.respond',
            params: { sessionId, requestId, answers: [{ question: 0, choices: [i] }] },
          })
          return { id: `q${i}`, label: clip(option.label), style: 'normal' as const }
        })
        return make('question', islandT('request.question'), [clip(first.question)], false, options)
      }
      // A plan's answers that go with a note are written in the window.
      const choices = permission.plan
        ? permission.options.filter((o) => !o.note)
        : permissionChoices(permission.options)
      // Use short internal option keys (p0, p1, ...) so long provider-specific option IDs never
      // cross the helper boundary and always resolve back to the exact original optionId.
      const options = choices.map((option, i) => {
        const optionKey = `p${i}`
        answers.set(optionKey, {
          method: 'permissions.respond',
          params: { sessionId, requestId, optionId: option.id },
        })
        const style: IslandOptionStyle =
          permission.plan && option.preferred ? 'recommended' : OPTION_STYLE[option.kind]
        const label = permission.plan ? null : answerLabel(style)
        return { id: optionKey, label: label ?? clip(plain(option.name)), style }
      })
      if (permission.plan) {
        const lines = permission.plan.markdown
          .split('\n')
          .map((line) => clip(line.replace(/^\s*(#+|[-*]|\d+\.)\s*/, '')))
          .filter(Boolean)
        return make('plan', islandT('request.plan'), lines, false, options)
      }
      options.sort((a, b) => CARD_ORDER[a.style] - CARD_ORDER[b.style])
      // The same rule as a notification's Allow once, for what this card draws: without all of
      // the request to read, only its denial stays, beside the card's link to open it in Kettu.
      const permit = (
        title: string,
        text: string | null,
        lines: string[],
        code: boolean,
      ): BuiltRequest => {
        if (text !== null && text.length <= room && howShown(text, true) === 'whole') {
          const built = make('permission', title, [], code, options)
          const all = wholeLines(text)
          const whole = createHash('sha256').update(all.join('\n')).digest('hex').slice(0, 32)
          return { ...built, request: { ...built.request, lines: all, whole } }
        }
        const fits = lines.length <= MAX_REQUEST_LINES && fitsCard(lines, code)
        const shown = howShown(text, fits)
        if (shown === 'whole') return make('permission', title, lines, code, options)
        for (const [key, answer] of answers) {
          if (allows(permission.options, answer)) answers.delete(key)
        }
        return make(
          'permission',
          islandT(`request.notWhole.${shown}`, { title }),
          lines,
          code,
          options.filter((option) => answers.has(option.id)),
        )
      }
      /** A request that does not say what it is about: the title is the agent's own words. */
      const unsaid = (title: string): BuiltRequest => {
        const words = clip(tool.title)
        const lines = words ? [islandT('request.agentSays', { words })] : []
        return permit(title, null, lines, false)
      }
      const mcp = mcpName(tool.title)
      if (mcp) {
        const command = mcpCommand(tool.rawInput)
        if (command === null) return make('permission', mcp, [], false, options)
        return permit(mcp, command, shortLines(command), true)
      }
      const title = islandT(`request.tool.${TOOL_KEY[tool.toolKind]}`)
      if (tool.toolKind === 'execute') {
        const command = commandOf(tool.rawInput)
        return command === null ? unsaid(title) : permit(title, command, shortLines(command), true)
      }
      const files = FILE_KINDS.has(tool.toolKind) ? filesOf(tool) : []
      if (files.length === 0) {
        return CHANGE_KINDS.has(tool.toolKind)
          ? unsaid(title)
          : permit(title, tool.title, [clip(tool.title)], false)
      }
      const paths = files.map((file) => shownPath(file, projectPath))
      return permit(title, paths.join('\n'), paths, false)
    }
    case 'origin': {
      const options = ORIGIN_DECISIONS.map((decision) => {
        answers.set(decision, {
          method: 'browser.answerOrigin',
          params: { sessionId, entryId: pending.entryId, decision },
        })
        const style: IslandOptionStyle = decision === 'deny' ? 'deny' : 'normal'
        return { id: decision, label: islandT(`request.originDecision.${decision}`), style }
      })
      return make('origin', islandT('request.origin'), [pending.origin], false, options)
    }
    case 'app': {
      const options = APP_DECISIONS.map((decision) => {
        answers.set(decision, {
          method: 'computer.answerApp',
          params: { sessionId, entryId: pending.entryId, decision },
        })
        const style: IslandOptionStyle = decision === 'deny' ? 'deny' : 'normal'
        const label = islandT(`request.appDecision.${decision}`, { app: pending.app })
        return { id: decision, label, style }
      })
      return make('app', islandT('request.app'), [pending.app], false, options)
    }
    case 'setup':
      return make('kettu', islandT('request.setup'), [], false)
    case 'file_access':
      return make(
        'kettu',
        islandT('request.fileAccess'),
        pending.paths[0] ? [clip(pending.paths[0].split('/').at(-1) ?? pending.paths[0])] : [],
        false,
      )
    case 'step':
      return make('kettu', islandT('request.step'), pending.target ? [pending.target] : [], false)
    case 'decision':
      // Decision cards are reminder-only on the island: no in-place answering.
      return make(
        'decision',
        islandT('request.decision', { count: pending.optionCount }),
        [clip(pending.title)],
        false,
      )
    case 'other':
      return make('kettu', islandT('request.other'), [], false)
  }
}

/** What a waiting session's row says it waits for: its first request. */
function waitingLine(pending: PendingRequest | undefined, projectPath: string): string {
  switch (pending?.kind) {
    case undefined:
      return islandT('request.other')
    case 'tool': {
      const question = pending.permission.questions?.[0]?.question
      if (question) return islandT('line.question', { question: clip(question) })
      if (pending.permission.plan) return islandT('request.plan')
      if (pending.permission.elicitation) {
        const { server, kind } = pending.permission.elicitation
        return islandT(kind === 'form' ? 'request.form' : 'request.page', { server })
      }
      return pendingToolLine(pending.tool, projectPath)
    }
    case 'origin':
      return islandT('line.origin', { origin: pending.origin })
    case 'app':
      return islandT('line.app', { app: pending.app })
    case 'setup':
      return islandT('request.setup')
    case 'file_access':
      return islandT('request.fileAccess')
    case 'step':
      return islandT('request.step')
    case 'decision':
      return islandT('line.decision', { title: clip(pending.title) })
    case 'other':
      return islandT('request.other')
  }
}

interface Listed {
  state: HostState
  summary: SessionSummary
}

function rowKey(state: HostState, sessionId: string): string {
  return state.host ? `${state.key}/${sessionId}` : sessionId
}

const PHASES: Record<TurnPhase['phase'], IslandPhase | null> = {
  thinking: 'think',
  execute: 'execute',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  writing: 'write',
  compacting: 'compact',
  waiting_background: 'think',
  waiting_model: 'think',
  working: 'execute',
  approval: null,
  question: null,
}

const TOOL_PHASES: Partial<Record<ToolKind, IslandPhase>> = {
  execute: 'execute',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
}

/** What a running turn does now: its summary's phase, else what its tool call does. */
function phaseOf(summary: SessionSummary): IslandPhase {
  if (summary.phase) return PHASES[summary.phase] ?? 'execute'
  const kind = summary.activity?.toolKind
  return (kind && TOOL_PHASES[kind]) || 'execute'
}

/** What a running turn does, as its row's line: compacting, its tool call, thinking or writing. */
function runningLine(summary: SessionSummary): string {
  const phase = phaseOf(summary)
  if (phase === 'compact') return islandT('line.compacting')
  if (summary.phase === 'waiting_background') return islandT('line.waitingBackground')
  if (summary.phase === 'waiting_model') {
    return summary.modelWait?.attempt !== undefined
      ? islandT('line.retryingModel', { attempt: summary.modelWait.attempt })
      : islandT(
          modelWaitKind(summary.modelWait) === 'preparing'
            ? 'line.preparingNext'
            : 'line.waitingModel',
        )
  }
  if (summary.activity) return activityLine(summary.activity, summary.projectPath)
  if (phase === 'think') return islandT('line.thinking')
  if (phase === 'write') return islandT('line.writing')
  return islandT(summary.origin === 'routine' ? 'line.routine' : 'line.working')
}

/**
 * The plan step a session is on, from 1: the one in progress, else the next to do, else the last.
 * Between steps the summary names no step, so the next is the one after those done, which is the
 * chip's next pending step whenever the steps are finished in order.
 */
function planStep({ done, total, current }: PlanProgress): number {
  return current ? current.index + 1 : Math.max(1, Math.min(done + 1, total))
}

function modelName(options: AgentOptions | undefined, model: string | null): string | null {
  const option = sessionModel(options, model)
  if (!option || model === null) return model
  return option.choices?.find((c) => c.value === model)?.name ?? model
}

/**
 * 按 `(hostId, botId)` 解析会话对应的实时 Bot 名称：
 * - `homeHostId` 为 null/undefined 时，Bot 位于当前会话所在宿主 `state`，只查该宿主的 `botNames`，
 *   避免多主机同 `botId` 互串；
 * - `homeHostId` 为非空宿主 ID 时（跨机派发工作会话），按目标宿主 ID 查 `hostsById` 中对应宿主的 `botNames`；
 * - 查不到或 Bot 已删除时返回 undefined，由 `botSessionTitle` 优雅回退至快照名 `summary.bot.botName`。
 */
export function liveBotName(
  state: BotNameSource,
  summary: SessionSummary,
  hostsById: ReadonlyMap<string, BotNameSource>,
): string | undefined {
  const bot = summary.bot
  if (!bot) return undefined
  const ownerHost = bot.homeHostId ? hostsById.get(bot.homeHostId) : state
  return ownerHost?.botNames?.get(bot.botId)
}

function buildRow(
  { state, summary }: Listed,
  group: IslandGroup,
  now: number,
  requests: { requests: PendingRequest[]; askedAt: Record<string, number> } | undefined,
  hostsById: ReadonlyMap<string, HostState>,
  runningSubagentCount: number,
): IslandRow {
  const agent = state.agents.get(summary.agentId)
  const options = state.options.get(summary.agentId)
  // A used-up window that let the last turn finish does not hold the session back.
  const limit =
    summary.lastTurn && summary.lastTurn.reason !== 'limit'
      ? null
      : reachedLimit(agent, sessionModel(options, summary.model), now)
  const waiting = needsYou(summary)
  const background = !state.host?.offline && waitsForBackground(summary, runningSubagentCount)
  const status: IslandStatus = waiting
    ? 'waiting'
    : isGroupRunning(summary, runningSubagentCount)
      ? 'running'
      : summary.status === 'starting'
        ? 'starting'
        : summary.status === 'auth_required'
          ? 'sign_in'
          : showsFailure(summary)
            ? 'failed'
            : limit
              ? 'limited'
              : hasUnreadReply(summary) && !background
                ? 'unread'
                : 'idle'
  const asked = requests ? Object.values(requests.askedAt) : []
  const since =
    status === 'waiting' && asked.length > 0
      ? Math.min(...asked)
      : status === 'running'
        ? (summary.turnStartedAt ?? summary.updatedAt)
        : summary.updatedAt
  const activity = summary.activity ?? null
  const agentName = agent?.name ?? summary.agentId
  let line: string
  switch (status) {
    case 'waiting': {
      const first = requests?.requests[0]
      const requestProject =
        first?.kind === 'tool' && first.workSessionId
          ? (state.sessions.get(first.workSessionId)?.projectPath ?? summary.projectPath)
          : summary.projectPath
      line = waitingLine(first, requestProject)
      break
    }
    case 'running':
      line = runningLine(summary)
      break
    case 'sign_in':
      line = islandT('line.signIn', { agent: agentName })
      break
    case 'limited':
      line = islandT('line.limited', { window: limitPhrase(limit!) })
      break
    case 'starting':
      line = islandT('line.starting')
      break
    case 'idle':
      line = islandT(background ? 'line.waitingBackground' : 'line.idle')
      break
    default:
      line = islandT(`line.${status}`)
  }
  const parentSession = summary.parentId ? state.sessions.get(summary.parentId) : undefined
  const parent = summary.task
    ? { kind: 'task' as const, title: state.tasks.get(summary.task.taskId)?.title ?? null }
    : summary.parentId
      ? {
          kind: 'session' as const,
          title: parentSession
            ? parentSession.bot
              ? botSessionTitle(
                  parentSession.bot,
                  parentSession.title ?? '',
                  liveBotName(state, parentSession, hostsById),
                )
              : (parentSession.title ?? null)
            : null,
        }
      : null
  const turnRuns = status === 'running'
  // The helper shows an idle row's cache in place of its line, which says what it waits for.
  const expiry =
    turnRuns || (background && status === 'idle')
      ? null
      : knownExpiry(expiryOf(summary.agentId, summary.cache, summary.model, agent?.account ?? null))
  const phase = turnRuns ? phaseOf(summary) : null
  return {
    key: rowKey(state, summary.id),
    sessionId: summary.id,
    host: state.host,
    parent,
    title: botSessionTitle(
      summary.bot,
      summary.title ?? '',
      liveBotName(state, summary, hostsById),
    ),
    project: summary.scratch ? '' : basename(summary.projectPath),
    agent: {
      id: summary.agentId,
      name: agentName,
      harness: agent?.harnessId ?? summary.agentId,
      color: agent?.color ?? null,
    },
    model: modelName(options, summary.model),
    group,
    status,
    since,
    line,
    toolSince: status === 'running' ? (activity?.startedAt ?? null) : null,
    toolKind: status === 'running' ? (activity?.toolKind ?? null) : null,
    turnStartedAt: summary.turnStartedAt ?? null,
    plan: summary.plan
      ? {
          done: summary.plan.done,
          total: summary.plan.total,
          step: planStep(summary.plan),
          current: summary.plan.current?.text ?? null,
        }
      : null,
    subagents:
      runningSubagentCount > 0
        ? {
            running: runningSubagentCount,
            text: islandT('line.subagents', { count: runningSubagentCount }),
          }
        : null,
    limit: limit ? { label: limitLabel(limit), resetsAt: limit.resetsAt } : null,
    phase,
    cache: expiry
      ? {
          expiresAt: expiry.expiresAt,
          endingMs: endingWindow(expiry.ttl),
          estimate: expiry.estimate,
        }
      : null,
  }
}

function buildSummary(
  rows: readonly IslandRow[],
  requests: readonly IslandRequest[],
  all: readonly SessionSummary[],
  now: number,
): IslandSummary {
  const count = (status: IslandStatus) => rows.filter((row) => row.status === status).length
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  return {
    running: count('running'),
    waiting: count('waiting') + count('sign_in') + requests.filter((r) => r.task).length,
    failed: count('failed'),
    today: all.filter((s) => listed(s) && s.parentId === null && s.updatedAt >= +midnight).length,
  }
}

/**
 * The tasks that wait for the user on a step of their own, a review or a person's step; a step
 * whose session asks is that session's request already.
 */
function taskRequests(state: HostState): { request: IslandRequest; taskId: string }[] {
  if (state.host?.offline) return []
  const out: { request: IslandRequest; taskId: string; at: number }[] = []
  for (const [taskId, task] of state.tasks) {
    if (!task.asksYou) continue
    const step = task.steps.find((s) => s.state === 'needs_you')
    const asking = step?.sessionId ? state.sessions.get(step.sessionId) : undefined
    if (asking && needsYou(asking)) continue
    out.push({
      taskId,
      at: task.updatedAt,
      request: {
        key: `task:${state.key}/${taskId}`,
        row: null,
        task: { title: task.title, step: step?.name ?? null },
        kind: 'kettu',
        title: islandT('request.task'),
        lines: [],
        code: false,
        options: [],
        askedAt: task.updatedAt,
      },
    })
  }
  return out
}

/** The whole view of every host, and what main needs to act on what the helper sends back. */
export function buildView(
  hosts: readonly HostState[],
  now: number,
  update: UpdateStatus | null = null,
  limitView: LimitView = 'used',
  lines: readonly PlacedEntry[] = [],
  wholeText = false,
): BuiltView {
  const owners = new Map<SessionSummary, HostState>()
  const hostsById = new Map<string, HostState>()
  const subagentCountsByHost = new Map<HostState, Map<string, number>>()
  for (const state of hosts) {
    if (state.host) hostsById.set(state.host.id, state)
    // Hidden for an offline host, as the sidebar's badge is: what it last said is stale.
    subagentCountsByHost.set(
      state,
      state.host?.offline ? new Map() : runningSubagentCounts(state.sessions.values()),
    )
    for (const summary of state.sessions.values()) owners.set(summary, state)
  }
  const subagentCountOf = (summary: SessionSummary): number => {
    const state = owners.get(summary)
    if (!state || state.host?.offline) return 0
    return activeSubagentCount(summary, subagentCountsByHost.get(state)?.get(summary.id) ?? 0)
  }
  const all = [...owners.keys()]
  const groups = groupSessions(all, {
    finished: FINISHED_ROWS,
    recent: 0,
    subagentCount: subagentCountOf,
    current: (summary) => !owners.get(summary)?.host?.offline,
  })
  const shown = [...groups.needsYou, ...groups.running, ...groups.background, ...groups.finished]
  const taken = new Set(shown)
  const idle = all
    .filter((s) => listed(s) && !taken.has(s) && s.parentId === null)
    .filter((s) => now - s.updatedAt < IDLE_WITHIN_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, IDLE_ROWS)
  const rows: IslandRow[] = []
  const rowMap = new Map<string, { hostKey: string; sessionId: string }>()
  const requests: IslandRequest[] = []
  const sent = new Map<string, SentRequest>()
  let room = wholeText ? MAX_WHOLE_TOTAL_CHARS : 0
  const requestOwners = new Map<string, RequestOwner>()
  const listedIn = new Map<SessionSummary, IslandGroup>()
  for (const s of groups.needsYou) listedIn.set(s, 'needs_you')
  for (const s of groups.running) listedIn.set(s, 'running')
  for (const s of groups.finished) listedIn.set(s, 'finished')
  for (const summary of [...shown, ...idle]) {
    const state = owners.get(summary)!
    const waiting = needsYou(summary) ? state.requests.get(summary.id) : undefined
    const row = buildRow(
      { state, summary },
      listedIn.get(summary) ?? 'idle',
      now,
      waiting,
      hostsById,
      subagentCountOf(summary),
    )
    rows.push(row)
    rowMap.set(row.key, { hostKey: state.key, sessionId: summary.id })
    // An offline host's requests cannot be answered until it is back.
    if (!waiting || state.host?.offline) continue
    for (const pending of waiting.requests) {
      const requestProject =
        pending.kind === 'tool' && pending.workSessionId
          ? (state.sessions.get(pending.workSessionId)?.projectPath ?? summary.projectPath)
          : summary.projectPath
      const built = buildRequest(
        pending,
        summary.id,
        row.key,
        requestProject,
        waiting.askedAt[pending.entryId] ?? null,
        Math.min(room, MAX_WHOLE_CHARS),
      )
      if (built.request.whole) {
        room -= built.request.lines.reduce((sum, line) => sum + line.length + 1, 0)
      }
      requests.push(built.request)
      sent.set(built.request.key, {
        hostKey: state.key,
        sessionId: summary.id,
        entryId: pending.entryId,
        answers: built.answers,
        projectPath: requestProject,
        lines: built.request.lines,
        whole: built.request.whole ?? null,
      })
      requestOwners.set(built.request.key, {
        hostKey: state.key,
        sessionId: summary.id,
        entryId: pending.entryId,
        ...(pending.kind === 'decision' ? { decisionEntryId: pending.entryId } : {}),
      })
    }
  }
  for (const state of hosts) {
    for (const { request, taskId } of taskRequests(state)) {
      requests.push(request)
      requestOwners.set(request.key, { hostKey: state.key, taskId })
    }
  }
  // The oldest request first, as the island answers them in turn.
  requests.sort((a, b) => (a.askedAt ?? Infinity) - (b.askedAt ?? Infinity))
  const notices = buildNotices(update, hosts, now, limitView, lines)
  return {
    view: {
      rows,
      requests,
      notices: notices.notices,
      summary: buildSummary(rows, requests, all, now),
    },
    rows: rowMap,
    requests: sent,
    owners: requestOwners,
    notices: notices.actions,
  }
}

export interface ViewChange {
  rows: IslandRow[]
  removedRows: string[]
  order?: string[]
  requests: IslandRequest[]
  removedRequests: string[]
  requestOrder?: string[]
  notices?: IslandNotice[]
  summary?: IslandSummary
}

function keyed<T extends { key: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((item) => [item.key, item]))
}

function sameOrder(a: readonly { key: string }[], b: readonly { key: string }[]): boolean {
  return a.length === b.length && a.every((item, i) => item.key === b[i]!.key)
}

function sameRow(a: IslandRow, b: IslandRow): boolean {
  if (a === b) return true
  if (
    a.key !== b.key ||
    a.sessionId !== b.sessionId ||
    a.title !== b.title ||
    a.project !== b.project ||
    a.model !== b.model ||
    a.group !== b.group ||
    a.status !== b.status ||
    a.since !== b.since ||
    a.line !== b.line ||
    a.toolSince !== b.toolSince ||
    a.toolKind !== b.toolKind ||
    a.turnStartedAt !== b.turnStartedAt ||
    a.phase !== b.phase
  ) {
    return false
  }
  if (
    a.agent.id !== b.agent.id ||
    a.agent.name !== b.agent.name ||
    a.agent.harness !== b.agent.harness ||
    a.agent.color !== b.agent.color
  ) {
    return false
  }
  if (a.host !== b.host) {
    if (!a.host || !b.host) return false
    if (a.host.id !== b.host.id || a.host.name !== b.host.name || a.host.offline !== b.host.offline)
      return false
  }
  if (a.parent !== b.parent) {
    if (!a.parent || !b.parent) return false
    if (a.parent.kind !== b.parent.kind || a.parent.title !== b.parent.title) return false
  }
  if (a.plan !== b.plan) {
    if (!a.plan || !b.plan) return false
    if (
      a.plan.done !== b.plan.done ||
      a.plan.total !== b.plan.total ||
      a.plan.step !== b.plan.step ||
      a.plan.current !== b.plan.current
    ) {
      return false
    }
  }
  if (a.subagents !== b.subagents) {
    if (!a.subagents || !b.subagents) return false
    if (a.subagents.running !== b.subagents.running || a.subagents.text !== b.subagents.text)
      return false
  }
  if (a.limit !== b.limit) {
    if (!a.limit || !b.limit) return false
    if (a.limit.label !== b.limit.label || a.limit.resetsAt !== b.limit.resetsAt) return false
  }
  if (a.cache !== b.cache) {
    if (!a.cache || !b.cache) return false
    if (
      a.cache.expiresAt !== b.cache.expiresAt ||
      a.cache.endingMs !== b.cache.endingMs ||
      a.cache.estimate !== b.cache.estimate
    ) {
      return false
    }
  }
  return true
}

function sameRequest(a: IslandRequest, b: IslandRequest): boolean {
  if (a === b) return true
  if (
    a.key !== b.key ||
    a.row !== b.row ||
    a.kind !== b.kind ||
    a.title !== b.title ||
    a.code !== b.code ||
    a.whole !== b.whole ||
    a.askedAt !== b.askedAt ||
    a.lines.length !== b.lines.length ||
    a.options.length !== b.options.length
  ) {
    return false
  }
  if (a.task !== b.task) {
    if (!a.task || !b.task) return false
    if (a.task.title !== b.task.title || a.task.step !== b.task.step) return false
  }
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) return false
  }
  for (let i = 0; i < a.options.length; i++) {
    const ao = a.options[i]!
    const bo = b.options[i]!
    if (ao.id !== bo.id || ao.label !== bo.label || ao.style !== bo.style) return false
  }
  return true
}

function sameNotice(a: IslandNotice, b: IslandNotice): boolean {
  if (a === b) return true
  if (
    a.key !== b.key ||
    a.kind !== b.kind ||
    a.title !== b.title ||
    a.detail !== b.detail ||
    a.trailing !== b.trailing ||
    a.trailingTone !== b.trailingTone ||
    a.button !== b.button ||
    a.link !== b.link ||
    a.marks.length !== b.marks.length
  ) {
    return false
  }
  if (a.meter !== b.meter) {
    if (!a.meter || !b.meter) return false
    if (
      a.meter.percent !== b.meter.percent ||
      a.meter.reached !== b.meter.reached ||
      a.meter.text !== b.meter.text ||
      a.meter.level !== b.meter.level
    ) {
      return false
    }
  }
  for (let i = 0; i < a.marks.length; i++) {
    const am = a.marks[i]!
    const bm = b.marks[i]!
    if (am.harness !== bm.harness || am.color !== bm.color) return false
  }
  return true
}

function sameNotices(a: readonly IslandNotice[], b: readonly IslandNotice[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameNotice(a[i]!, b[i]!)) return false
  }
  return true
}

function sameSummary(a: IslandSummary, b: IslandSummary): boolean {
  return (
    a === b ||
    (a.running === b.running &&
      a.waiting === b.waiting &&
      a.failed === b.failed &&
      a.today === b.today)
  )
}

function sameAgent(a: IslandRow['agent'], b: IslandRow['agent']): boolean {
  return (
    a === b ||
    (a.id === b.id && a.name === b.name && a.harness === b.harness && a.color === b.color)
  )
}

function sameLimit(a: IslandRow['limit'], b: IslandRow['limit']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.label === b.label && a.resetsAt === b.resetsAt
}

function sameCollapsedPlan(a: IslandRow['plan'], b: IslandRow['plan']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.done === b.done && a.step === b.step && a.total === b.total
}

function isStuckRow(row: IslandRow, now: number, stuckAfterMs: number): boolean {
  return row.status === 'running' && row.toolSince !== null && now - row.toolSince > stuckAfterMs
}

function leadRunningKey(
  rows: readonly IslandRow[],
  now: number,
  stuckAfterMs: number,
): string | null {
  for (const row of rows) {
    if (
      (row.status === 'running' || row.status === 'starting') &&
      !isStuckRow(row, now, stuckAfterMs)
    ) {
      return row.key
    }
  }
  return null
}

/**
 * Whether `after` changes anything visible while the island is collapsed at `now`.
 * Expanded-only fields (`line`, `toolKind`, `turnStartedAt`, `subagents`, `plan.current`, `cache`,
 * `model`, `project`, `parent`, `notices`, idle rows, and non-lead running `phase`/`plan`) are
 * ignored until the island opens; running `toolSince` updates are deferred until stuck state
 * changes or `nextCollapsedStuckSyncAt` is reached.
 */
export function collapsedViewChanged(
  before: IslandView,
  after: IslandView,
  now: number,
  stuckAfterMs: number,
): boolean {
  if (!sameSummary(before.summary, after.summary)) return true
  if (!sameOrder(before.requests, after.requests)) return true
  for (let i = 0; i < before.requests.length; i++) {
    if (!sameRequest(before.requests[i]!, after.requests[i]!)) return true
  }
  const requestRows = new Set<string>()
  for (const request of before.requests) {
    if (request.row !== null) requestRows.add(request.row)
  }
  for (const request of after.requests) {
    if (request.row !== null) requestRows.add(request.row)
  }
  const beforeActive = before.rows.filter(
    (row) => row.status !== 'idle' || requestRows.has(row.key),
  )
  const afterActive = after.rows.filter((row) => row.status !== 'idle' || requestRows.has(row.key))
  if (beforeActive.length !== afterActive.length) return true
  const beforeLead = leadRunningKey(beforeActive, now, stuckAfterMs)
  const afterLead = leadRunningKey(afterActive, now, stuckAfterMs)
  if (beforeLead !== afterLead) return true
  for (let i = 0; i < beforeActive.length; i++) {
    const a = beforeActive[i]!
    const b = afterActive[i]!
    if (a.key !== b.key || a.status !== b.status || a.title !== b.title) return true
    if (!sameAgent(a.agent, b.agent)) return true
    const aStuck = isStuckRow(a, now, stuckAfterMs)
    const bStuck = isStuckRow(b, now, stuckAfterMs)
    if (aStuck !== bStuck) return true
    if (aStuck && a.toolSince !== b.toolSince) return true
    if ((a.status === 'failed' || a.status === 'unread') && a.since !== b.since) return true
    if (a.status === 'limited') {
      if (!sameLimit(a.limit, b.limit)) return true
      if (!a.limit && a.since !== b.since) return true
    }
    if (a.key === afterLead) {
      if (a.phase !== b.phase) return true
      if (!sameCollapsedPlan(a.plan, b.plan)) return true
    }
  }
  return false
}

/**
 * Earliest timestamp (ms) at which a collapsed view must flush a deferred running `toolSince`
 * change so stuck detection neither triggers early on a stale `before.toolSince` nor misses a
 * genuine stuck transition on `after.toolSince`. Returns null when no running `toolSince` diverges.
 */
export function nextCollapsedStuckSyncAt(
  before: IslandView,
  after: IslandView,
  stuckAfterMs: number,
  leadMarginMs = 2_000,
): number | null {
  const beforeRows = keyed(before.rows)
  let earliest: number | null = null
  const consider = (at: number): void => {
    if (earliest === null || at < earliest) earliest = at
  }
  for (const row of after.rows) {
    if (row.status !== 'running') continue
    const prev = beforeRows.get(row.key)
    if (!prev || prev.status !== 'running') continue
    if (prev.toolSince === row.toolSince) continue
    if (prev.toolSince !== null) {
      consider(prev.toolSince + stuckAfterMs - leadMarginMs)
    }
    if (row.toolSince !== null) {
      consider(row.toolSince + stuckAfterMs - leadMarginMs)
    }
  }
  return earliest
}

/** What changed from `before` to `after`; null when nothing did. */
export function diffView(before: IslandView, after: IslandView): ViewChange | null {
  const oldRows = keyed(before.rows)
  const oldRequests = keyed(before.requests)
  const newRows = new Set(after.rows.map((row) => row.key))
  const newRequests = new Set(after.requests.map((request) => request.key))
  const change: ViewChange = {
    rows: after.rows.filter((row) => {
      const prev = oldRows.get(row.key)
      return !prev || !sameRow(prev, row)
    }),
    removedRows: [...oldRows.keys()].filter((key) => !newRows.has(key)),
    requests: after.requests.filter((r) => {
      const prev = oldRequests.get(r.key)
      return !prev || !sameRequest(prev, r)
    }),
    removedRequests: [...oldRequests.keys()].filter((key) => !newRequests.has(key)),
  }
  if (!sameOrder(before.rows, after.rows)) change.order = after.rows.map((row) => row.key)
  if (!sameOrder(before.requests, after.requests)) {
    change.requestOrder = after.requests.map((request) => request.key)
  }
  if (!sameNotices(before.notices, after.notices)) {
    change.notices = after.notices
  }
  if (!sameSummary(before.summary, after.summary)) {
    change.summary = after.summary
  }
  const empty =
    change.rows.length === 0 &&
    change.removedRows.length === 0 &&
    change.requests.length === 0 &&
    change.removedRequests.length === 0 &&
    !change.order &&
    !change.requestOrder &&
    !change.notices &&
    !change.summary
  return empty ? null : change
}
