// What a call of one of agy's own tools for sub-agents, messages, timers and background tasks is
// named in the thread: by what it does, in the interface language, with what it acts on. agy titles
// every call "Run <tool>" and gives its input as is (1.5.15); this is worked out when drawn, so
// earlier sessions read the same.

import type { ToolEntry } from '@shared/thread'
import { duration } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'

/** The name of the session one of agy's conversation ids stands for, where the window has it. */
export type AgentSessionName = (agentSessionId: string) => string | null

type Args = Record<string, unknown>

const TITLE = /^Run (invoke_subagent|send_message|schedule|manage_task|manage_subagents)$/
const SWARM_TITLE = /^(?:Run\s+)?(swarm|post_message|read_board|swarm_wait)$/
const TASK_ACTIONS = new Set(['list', 'status', 'kill', 'send_input'])
const SUBAGENT_ACTIONS = new Set(['list', 'kill', 'kill_all'])
const QUIET_SWARM_ACTIONS = new Set(['status', 'models'])
/** The type agy gives a sub-agent started as a copy of its parent, which names nothing. */
const SELF = 'self'

function argsOf(raw: string | undefined): Args | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Args)
      : null
  } catch {
    return null
  }
}

function words(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** A background task by the part of its id after the conversation's, such as `task-15`. */
function taskName(id: unknown): string | null {
  const name = words(id)
  return name && (name.split('/').pop() || name)
}

function named(id: unknown, names: AgentSessionName | undefined): string | null {
  const agentSessionId = words(id)
  return agentSessionId ? (names?.(agentSessionId) ?? null) : null
}

function firstLinePreview(value: unknown, maxLen = 48): string | null {
  const raw = words(value)
  if (!raw) return null
  const line =
    raw
      .split(/\r?\n/)
      .find((item) => item.trim().length > 0)
      ?.trim() ?? ''
  if (!line) return null
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
}

/**
 * 判断工具调用是否属于只读轮询类 Swarm 操作（`read_board`、`swarm_wait`、`swarm(status|models)`），
 * 供线程步骤归并逻辑将其温和折入查询组，避免高频轮询在线程中刷屏。
 */
export function isQuietSwarmTool(entry: Pick<ToolEntry, 'title' | 'rawInput'>): boolean {
  const swarmTool = SWARM_TITLE.exec(entry.title)?.[1]
  if (!swarmTool) return false
  if (swarmTool === 'read_board' || swarmTool === 'swarm_wait') return true
  if (swarmTool !== 'swarm') return false
  const action = words(argsOf(entry.rawInput)?.action)?.toLowerCase()
  return action !== undefined && QUIET_SWARM_ACTIONS.has(action)
}

function swarmToolLabel(
  tool: string,
  args: Args,
): { verb: string; target: string | null; kind: 'tool' } {
  const label = (verb: string, target: string | null = null) => ({
    verb,
    target,
    kind: 'tool' as const,
  })
  switch (tool) {
    case 'swarm': {
      const action = words(args.action)?.toLowerCase()
      if (action === 'title') {
        return label(i18n.t('session:agyTool.swarm.title'), words(args.title))
      }
      if (action === 'add') {
        const name = words(args.name)
        const shardCount =
          Array.isArray(args.tasks) && args.tasks.length > 0
            ? args.tasks.length
            : typeof args.n === 'number' && Number.isFinite(args.n) && args.n > 1
              ? args.n
              : null
        const mention = name ? (shardCount ? `@${name} ×${shardCount}` : `@${name}`) : null
        const model = words(args.model)
        const ws = words(args.workspace)
        const wsTag =
          ws === 'share' || ws === 'branch' ? i18n.t('session:agyTool.swarm.worktreeTag') : null
        const target = [mention, model, wsTag].filter(Boolean).join(' · ') || null
        return label(i18n.t('session:agyTool.swarm.add'), target)
      }
      if (action === 'model') {
        const name = words(args.name)
        const model = words(args.model)
        const target = [name ? `@${name}` : null, model].filter(Boolean).join(' → ') || null
        return label(i18n.t('session:agyTool.swarm.model'), target)
      }
      if (action === 'kill') {
        const name = words(args.name)
        return label(i18n.t('session:agyTool.swarm.kill'), name ? `@${name}` : null)
      }
      if (action === 'status') {
        return label(i18n.t('session:agyTool.swarm.status'), null)
      }
      if (action === 'models') {
        return label(i18n.t('session:agyTool.swarm.models'), null)
      }
      return label(i18n.t('session:agyTool.swarm.default'), action ?? null)
    }
    case 'post_message': {
      const channel = words(args.channel)
      const recipient = words(args.to) ?? words(args.recipient)
      const preview =
        firstLinePreview(args.message) ??
        firstLinePreview(args.body) ??
        firstLinePreview(args.content) ??
        firstLinePreview(args.text)
      const prefix =
        channel && channel !== 'general'
          ? `#${channel}`
          : recipient
            ? recipient.startsWith('@')
              ? recipient
              : `@${recipient}`
            : null
      const target = [prefix, preview].filter(Boolean).join(' · ') || null
      return label(i18n.t('session:agyTool.post_message'), target)
    }
    case 'read_board': {
      const channel = words(args.channel)
      const since =
        typeof args.since === 'number' && Number.isFinite(args.since)
          ? `#${args.since}+`
          : typeof args.since_seq === 'number' && Number.isFinite(args.since_seq)
            ? `#${args.since_seq}+`
            : null
      const target =
        [channel && channel !== 'general' ? `#${channel}` : null, since]
          .filter(Boolean)
          .join(' ') || null
      return label(i18n.t('session:agyTool.read_board'), target)
    }
    case 'swarm_wait': {
      const channel = words(args.channel)
      return label(
        i18n.t('session:agyTool.swarm_wait'),
        channel && channel !== 'general' ? `#${channel}` : null,
      )
    }
    default:
      return label(i18n.t('session:agyTool.swarm.default'), null)
  }
}

/**
 * The label of a call of one of these tools of agy's, null for any other call. What a call types
 * into a task, or the message it sends, is left out.
 */
export function agyLabel(
  entry: Pick<ToolEntry, 'title' | 'rawInput'>,
  names?: AgentSessionName,
): { verb: string; target: string | null; kind: 'tool' } | null {
  const swarmTool = SWARM_TITLE.exec(entry.title)?.[1]
  if (swarmTool) {
    return swarmToolLabel(swarmTool, argsOf(entry.rawInput) ?? {})
  }
  const tool = TITLE.exec(entry.title)?.[1]
  const args = argsOf(entry.rawInput)
  if (!tool || !args) return null
  const label = (verb: string, target: string | null = null) => ({
    verb,
    target,
    kind: 'tool' as const,
  })
  switch (tool) {
    case 'invoke_subagent': {
      const type = words(args.TypeName)
      return label(
        i18n.t('session:agyTool.invoke_subagent'),
        words(args.Role) ?? (type === SELF ? null : type),
      )
    }
    case 'send_message':
      return label(i18n.t('session:agyTool.send_message'), named(args.Recipient, names))
    case 'schedule': {
      const seconds = args.DurationSeconds
      if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
        return label(i18n.t('session:agyTool.wait'), duration(seconds * 1000))
      }
      return label(i18n.t('session:agyTool.cron'), words(args.CronExpression))
    }
    case 'manage_task': {
      const action = words(args.Action)
      if (!action || !TASK_ACTIONS.has(action)) return null
      return label(
        i18n.t(`session:agyTool.manage_task.${action as 'list'}`),
        action === 'list' ? null : taskName(args.TaskId),
      )
    }
    case 'manage_subagents': {
      const action = words(args.Action)
      if (!action || !SUBAGENT_ACTIONS.has(action)) return null
      const ids = Array.isArray(args.ConversationIds) ? args.ConversationIds : []
      const shown = ids.map((id) => named(id, names)).filter((name) => name !== null)
      return label(
        i18n.t(`session:agyTool.manage_subagents.${action as 'list'}`),
        action === 'kill' && shown.length > 0
          ? shown.join(i18n.t('session:summary.nameSeparator'))
          : null,
      )
    }
  }
  return null
}
