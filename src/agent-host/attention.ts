// What a notification says about a session: what a waiting request asks for, and what a finished
// turn's reply says and changed.

import path from 'node:path'
import { commandOf, filesOf, howShown } from '@shared/asked-text'
import { MAX_BODY } from '@shared/attention'
import { clippedParts, type RequestParts } from '@shared/attention-parts'
import { diffHunkStats } from '@shared/diff-hunks'
import { isExternalStarter } from '@shared/external-mcp'
import type { AttentionRequest } from '@shared/host-control'
import { mcpCallOf } from '@shared/mcp-call'
import type { NotificationSoundScenario } from '@shared/notification-sounds'
import { plainLine } from '@shared/plain-line'
import { isPluginStarter } from '@shared/plugins'
import { splitRecommended } from '@shared/recommended'
import type { LiveQuickOptions } from '@shared/remote/push'
import type { HostSettings } from '@shared/settings'
import { textWidth } from '@shared/text-width'
import { cutText } from '@shared/whole-text'
import {
  ONE_LINE_CELLS,
  previewsCommand,
  type BotWorkRequestEntry,
  type PendingPermission,
  type PendingQuestion,
  type SessionView,
  type StopReason,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import { withoutReplyCards } from '@shared/reply-cards'
import { t } from './i18n'
import type { SessionManager } from './sessions'

/** A path inside the project as relative to it; one elsewhere as it is. */
function shown(file: string, projectPath: string): string {
  if (!projectPath) return file
  const relative = path.relative(projectPath, file)
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file
}

/** The longest command kept before the words that say how many lines follow it. */
const MAX_FIRST_LINE = 240
const MAX_AGENT_WORDS = 200

/** What a request asks for, and whether the line made of it is all the request would do. */
interface Asked {
  parts: RequestParts
  whole: boolean
}

function askedCommand(tool: ToolEntry): Asked {
  const command = commandOf(tool.rawInput)
  if (command === null) {
    // The title is the agent's own words, which may be anything but the command.
    const agentWords = cutText(tool.title.replace(/\s+/g, ' ').trim(), MAX_AGENT_WORDS)
    return { parts: { kind: 'run', ...(agentWords ? { agentWords } : {}) }, whole: false }
  }
  const lines = command.split(/\r\n?|\n/).filter((line) => line.trim() !== '')
  const first = lines[0]!.trim()
  const moreLines = lines.length - 1
  return {
    parts:
      moreLines > 0
        ? { kind: 'run', command: cutText(first, MAX_FIRST_LINE), moreLines }
        : { kind: 'run', command: first },
    whole: howShown(command, !previewsCommand(command)) === 'whole',
  }
}

function askedFiles(tool: ToolEntry, kind: 'edit' | 'delete' | 'move', projectPath: string): Asked {
  const files = filesOf(tool)
  const [first] = files
  if (first === undefined) return { parts: { kind, agentWords: tool.title }, whole: false }
  const file = shown(first, projectPath)
  const moreFiles = files.length - 1
  return {
    parts: { kind, file, ...(moreFiles > 0 ? { moreFiles } : {}) },
    whole:
      howShown(
        file,
        moreFiles === 0 && !file.includes('\n') && textWidth(file) <= ONE_LINE_CELLS,
      ) === 'whole',
  }
}

function askedOf(tool: ToolEntry | undefined, projectPath: string): Asked {
  if (!tool) return { parts: { kind: 'permission' }, whole: false }
  if (tool.question !== undefined) {
    return { parts: { kind: 'ask', question: tool.question }, whole: false }
  }
  switch (tool.toolKind) {
    case 'execute':
      // An MCP tool runs no command: its name says what it is, with input or without.
      if (mcpCallOf(tool.title)) break
      return askedCommand(tool)
    case 'edit':
    case 'delete':
    case 'move':
      return askedFiles(tool, tool.toolKind, projectPath)
  }
  return { parts: { kind: 'use', tool: tool.title }, whole: false }
}

const FILES_KEY = {
  edit: 'attention.wantsToEdit',
  delete: 'attention.wantsToDelete',
  move: 'attention.wantsToMove',
} as const

/** The line in this computer's language, made of the very parts a device is sent. */
function wordsOf(parts: RequestParts): string {
  switch (parts.kind) {
    case 'run': {
      const { command, moreLines, agentWords } = parts
      if (command === undefined) {
        return agentWords
          ? t('attention.wantsToRunUnsaid', { title: agentWords })
          : t('attention.wantsToRunUnknown')
      }
      return t('attention.wantsToRun', {
        command: moreLines
          ? t('attention.moreLines', { line: command, count: moreLines })
          : command,
      })
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const { file, moreFiles, agentWords } = parts
      return t(FILES_KEY[parts.kind], {
        target:
          file !== undefined && moreFiles
            ? t('attention.moreFiles', { file, count: moreFiles })
            : (file ?? agentWords ?? ''),
      })
    }
    case 'use':
      return t('attention.wantsToUse', { tool: parts.tool })
    case 'ask':
      return t('attention.asks', { question: parts.question })
    case 'permission':
      return t('attention.permission')
  }
}

/** A request's line under the session's title: what it asks, or what the agent wants to do. */
export function requestText(
  tool: ToolEntry | undefined,
  projectPath: string,
  questions?: readonly PendingQuestion[],
): string {
  return questions?.[0]?.question || wordsOf(askedOf(tool, projectPath).parts)
}

/** What `requestText` is made of; null when it is the agent's question alone, in no language of ours. */
export function requestParts(
  tool: ToolEntry | undefined,
  projectPath: string,
  questions?: readonly PendingQuestion[],
): RequestParts | null {
  return questions?.[0]?.question ? null : clippedParts(askedOf(tool, projectPath).parts)
}

/**
 * The option a notification's Allow once gives: a request's one-time allowing, only where the
 * notification's line (`requestText`) says all it allows. A question, a command of several steps,
 * too long for the line, with hidden characters or not known, several files, and a plan, mode or
 * other request want the session's card.
 */
export function allowOnceOption(
  tool: ToolEntry | undefined,
  options: PendingPermission['options'],
  projectPath: string,
): string | null {
  const asks = tool?.permission
  if (asks?.plan || asks?.questions || asks?.elicitation) return null
  const asked = askedOf(tool, projectPath)
  // Marks and joined emoji take few cells but many characters, which a notification cuts.
  if (!asked.whole || wordsOf(asked.parts).length > MAX_BODY) return null
  return options.find((option) => option.kind === 'allow_once')?.id ?? null
}

/** What a Bot's chat notifies of a request of its work session, and the answers it may give. */
export function workRequestNotice(
  draft: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  permission: PendingPermission,
  projectPath: string,
): { body: string; request: AttentionRequest; parts: RequestParts | null } {
  const tool: ToolEntry = {
    kind: 'tool',
    id: permission.requestId,
    title: draft.toolTitle,
    toolKind: draft.toolKind,
    status: 'pending',
    locations: draft.locations,
    content: [],
    ...(draft.rawInput !== undefined ? { rawInput: draft.rawInput } : {}),
    permission,
    permissionResult: null,
  }
  const acts =
    !permission.plan &&
    !permission.elicitation &&
    ['execute', 'edit', 'delete', 'move'].includes(draft.toolKind)
  const allowId = allowOnceOption(tool, permission.options, projectPath)
  const allow = permission.options.find((option) => option.id === allowId)
  const deny = permission.options.find((option) => option.kind === 'reject_once')
  return {
    body: acts
      ? requestText(tool, projectPath, permission.questions)
      : permission.questions?.[0]?.question || draft.toolTitle || draft.workSessionTitle,
    parts: acts ? requestParts(tool, projectPath, permission.questions) : null,
    request: {
      id: permission.requestId,
      ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
      ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
    },
  }
}

/** Computes added/removed line counts from a tool's diff content for mobile approval cards. */
export function permissionDiffCounts(tool: ToolEntry | undefined): {
  diffAdded?: number
  diffRemoved?: number
} {
  if (!tool) return {}
  let added = 0
  let removed = 0
  let hasDiff = false
  for (const item of tool.content) {
    if (item.type === 'diff') {
      // 结构化 Diff（含多 Hunk 外层空串形态）走 O(H) 精确统计，避免误算出 0 行。
      const structured = diffHunkStats(item)
      if (structured) {
        added += structured.additions
        removed += structured.deletions
      } else {
        const oldLines = item.oldText === null ? 0 : item.oldText.split('\n').length
        const newLines = item.newText.split('\n').length
        if (newLines >= oldLines) added += newLines - oldLines
        else removed += oldLines - newLines
      }
      hasDiff = true
    }
  }
  return hasDiff ? { diffAdded: added, diffRemoved: removed } : {}
}

/** Extracts an integer exit code from a failure message when present (e.g. "exit code 1"). */
export function extractExitCode(message: string | undefined): number | undefined {
  if (!message) return undefined
  const match = /\b(?:exited with(?: code)?|exit code|status)\s+(-?\d{1,4})\b/i.exec(message)
  if (!match) return undefined
  const code = Number.parseInt(match[1]!, 10)
  return Number.isSafeInteger(code) ? code : undefined
}

/** Semantic action kind shown on mobile Live Activity permission headers. */
export function permissionActionKind(
  tool: ToolEntry | undefined,
): 'execute' | 'edit' | 'review' | 'question' {
  if (!tool) return 'review'
  if (tool.question !== undefined) return 'question'
  switch (tool.toolKind) {
    case 'execute':
      return 'execute'
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit'
    default:
      return 'review'
  }
}

/**
 * Builds mobile Live Activity v2 quick options:
 * - Single-select question with 2-3 options: show all options for direct tap;
 * - Single-select question with 4+ options: show 1 recommended/first option plus `total` link;
 * - Multi-question, multi-select, or secret prompts: empty `items` so the client opens the app;
 * - Safe permission with `allow_always`: offer a 3-way layout (Allow once / Deny / Always allow).
 */
export function liveQuickOptions(
  tool: ToolEntry | undefined,
  options: PendingPermission['options'],
  questions: readonly PendingQuestion[] | undefined,
  risky: boolean,
  projectPath: string,
): { actionKind?: 'execute' | 'edit' | 'review' | 'question'; quickOptions?: LiveQuickOptions } {
  if (questions && questions.length > 0) {
    const first = questions[0]!
    const total = first.options.length
    if (questions.length > 1 || first.multiSelect || first.secret || total === 0) {
      return {
        actionKind: 'question',
        quickOptions: {
          target: 'question',
          total,
          questionCount: questions.length,
          multiSelect: first.multiSelect,
          items: [],
        },
      }
    }
    const parsed = first.options.map((opt, idx) => ({
      index: idx,
      ...splitRecommended(opt.label),
    }))
    const chosen =
      parsed.length <= 3 ? parsed : [parsed.find((item) => item.recommended) ?? parsed[0]!]
    return {
      actionKind: 'question',
      quickOptions: {
        target: 'question',
        total,
        questionCount: 1,
        multiSelect: false,
        items: chosen.map((item) => ({
          id: String(item.index),
          label: cutText(item.label, 64),
          style: item.recommended ? 'recommended' : 'normal',
        })),
      },
    }
  }

  const actionKind = permissionActionKind(tool)
  // Safe permission approval: when allowOnceOption approves and allow_always exists, offer 3-way options.
  const allowOnceId = allowOnceOption(tool, options, projectPath)
  if (!risky && allowOnceId) {
    const allowOnce = options.find((o) => o.id === allowOnceId)
    const allowAlways = options.find((o) => o.kind === 'allow_always')
    const deny =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind === 'reject_always')
    if (allowOnce && allowAlways && deny) {
      return {
        actionKind,
        quickOptions: {
          target: 'permission',
          total: 3,
          questionCount: 1,
          multiSelect: false,
          items: [
            { id: allowOnce.id, label: cutText(allowOnce.name, 48), style: 'allow' },
            { id: deny.id, label: cutText(deny.name, 48), style: 'deny' },
            { id: allowAlways.id, label: cutText(allowAlways.name, 64), style: 'recommended' },
          ],
        },
      }
    }
  }
  return { actionKind }
}

/**
 * The finished turn's entries, newest first: back to its message, or to the end of the turn before
 * for a turn the agent started with no message. Its own end comes first.
 */
function* finishedTurn(thread: ThreadState): Generator<ThreadEntry> {
  let ended = false
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') return
    if (entry.kind === 'turn_end') {
      if (ended) return
      ended = true
      continue
    }
    yield entry
  }
}

/**
 * The finished turn's reply in a line or two, as plain text: its first paragraph past a heading,
 * without the Markdown around words. Null when the turn ended without one.
 */
export function replySummary(thread: ThreadState): string | null {
  for (const entry of finishedTurn(thread)) {
    if (entry.kind !== 'agent' || !entry.markdown.trim()) continue
    const paragraphs = withoutReplyCards(entry.markdown)
      .replace(/```[\s\S]*?(```|$)/g, '')
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter((part) => part !== '')
    // A heading names the reply; the paragraph under it says what happened.
    const paragraph =
      paragraphs.find((part) => !/^(?:#{1,6}\s|\|)/.test(part)) ?? paragraphs[0] ?? ''
    const text = plainLine(paragraph)
    return text || null
  }
  return null
}

/** How many files the turn's finished edits changed, each counted once. */
export function changedFiles(thread: ThreadState): number {
  const paths = new Set<string>()
  for (const entry of finishedTurn(thread)) {
    if (entry.kind !== 'tool' || entry.status !== 'completed') continue
    for (const item of entry.content) if (item.type === 'diff') paths.add(item.path)
  }
  return paths.size
}

/** A turn's end as its notification has it: the title here, and what a device writes its own of. */
export function turnEndedNotice(
  session: string,
  stopReason: StopReason,
  reply: string | null,
  {
    changed,
    backgroundTasks,
    soundScenario,
  }: {
    changed: number
    backgroundTasks: number
    soundScenario: NotificationSoundScenario | undefined
  },
) {
  // With work left in the background the session is not done, and every surface shows this title.
  const done = stopReason === 'end_turn' && backgroundTasks === 0
  const counts = {
    ...(changed > 0 ? { changedFiles: changed } : {}),
    ...(backgroundTasks > 0 ? { backgroundTasks } : {}),
  }
  return {
    title: done ? t('attention.done', { title: session }) : session,
    meta: {
      ...counts,
      ...(soundScenario ? { soundScenario } : {}),
      parts: clippedParts({
        kind: 'turn-ended',
        session,
        ...(done ? { done } : {}),
        ...(reply === null ? { reason: stopReason } : { reply }),
        ...counts,
      }),
    },
  }
}

/** Resolves the notification sound scenario override for a finished turn, if any. */
export function turnEndedSoundScenario(
  origin: SessionView['origin'],
  startedBy?: string,
): NotificationSoundScenario | undefined {
  if (origin === 'bot_main') return 'bot'
  if (
    origin === 'bot_work' ||
    origin === 'subagent' ||
    origin === 'task' ||
    startedBy !== undefined
  ) {
    return 'subtask'
  }
  return undefined
}

/**
 * Whether a session attention event should be suppressed before emitting `host:attention`.
 * Bot work sessions (`bot_work`) stay silent on `turn-ended` and `error` by default because
 * approvals and final summaries surface in the Bot's main conversation; users can opt in via
 * `notifications.botWork`.
 */
export function shouldSuppressBotWorkAttention(
  kind: 'permission' | 'turn-ended' | 'error',
  isBotWork: boolean,
  notifyBotWork: boolean,
): boolean {
  return isBotWork && (kind === 'turn-ended' || kind === 'error') && !notifyBotWork
}

/**
 * Whether how a session's turn ended stays with the session whose agent started it, which gets
 * the report and answers the user, unless they opted in via `notifications.subSessions`. Requests
 * always notify, as only the user can answer them. A sub-session the user opened is their own, and
 * one a plugin, the CLI or an external MCP client started has no session here to report to.
 */
export function shouldSuppressSubSessionAttention(
  kind: 'permission' | 'turn-ended' | 'error',
  origin: SessionView['origin'] | null,
  startedBy: string | null,
  notifySubSessions: boolean,
): boolean {
  if (kind === 'permission' || notifySubSessions) return false
  if (origin === 'subagent') return true
  return (
    origin === 'user' &&
    startedBy !== null &&
    !isPluginStarter(startedBy) &&
    !isExternalStarter(startedBy)
  )
}

/** Whether the user's settings or active viewing keep this session attention event quiet. */
export function endStaysQuiet(
  kind: 'permission' | 'turn-ended' | 'error',
  sessions: Pick<SessionManager, 'isBotWork' | 'botRefOf' | 'sessionOrigin' | 'sessionInfo'> & {
    showingFocused?: (sessionId: string) => boolean
  },
  sessionId: string,
  settings: Pick<HostSettings, 'botWorkNotifications' | 'subSessionNotifications'>,
  focused?: boolean,
): boolean {
  const info = sessions.sessionInfo(sessionId)
  // Suppress side-chat notifications while the user is actively viewing that side chat.
  if (info?.sideOf && (focused ?? sessions.showingFocused?.(sessionId) === true)) return true
  const isBotWork = sessions.isBotWork(sessionId) || sessions.botRefOf(sessionId)?.role === 'work'
  return (
    shouldSuppressBotWorkAttention(kind, isBotWork, settings.botWorkNotifications === true) ||
    shouldSuppressSubSessionAttention(
      kind,
      sessions.sessionOrigin(sessionId),
      info?.startedBy ?? null,
      settings.subSessionNotifications === true,
    )
  )
}
