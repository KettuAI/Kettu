// Queued prompts and what they hold.

import { NOT_QUEUED } from '@shared/agent-host'
import { findSkillTokens, leadingCommands } from '@shared/slash'
import {
  isSkillCommand,
  isStackableCommand,
  type SlashCommand,
  type QueuedPrompt,
  type UserContent,
} from '@shared/thread'
import type { PromptBlock } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'

/** The error for a queued message that was sent or taken out already. */
export function notQueued(): HostError {
  return new HostError('not_found', t('session.noQueued'), { reason: NOT_QUEUED })
}

/** Attachments referenced by one queued prompt. */
export function promptAttachmentIds(item: Pick<QueuedPrompt, 'content'>): string[] {
  return item.content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment.id] : [],
  )
}

export function steerRequeueContent(
  content: readonly UserContent[],
): readonly UserContent[] | undefined {
  return content.some((part) => part.type !== 'text' || part.command !== undefined)
    ? content
    : undefined
}

/**
 * Picks where an unqueued prompt returns inside the live queue: before its former successor if
 * still queued, else right after its former predecessor, else clamped to its original index.
 */
export function restoreQueueIndex(
  queue: readonly Pick<QueuedPrompt, 'id'>[],
  anchor: { index: number; beforeId: string | null; afterId: string | null },
): number {
  if (anchor.beforeId !== null) {
    const beforeIndex = queue.findIndex((item) => item.id === anchor.beforeId)
    if (beforeIndex !== -1) return beforeIndex
  }
  if (anchor.afterId !== null) {
    const afterIndex = queue.findIndex((item) => item.id === anchor.afterId)
    if (afterIndex !== -1) return afterIndex + 1
  }
  return Math.max(0, Math.min(anchor.index, queue.length))
}

/** Safety ceiling for an unqueued prompt held for undo if the renderer closes before discarding it. */
export const HELD_UNQUEUED_TTL_MS = 5 * 60_000

/** The attachments that sessions' queued prompts hold, which go with the sessions. */
export function queuedAttachments(records: readonly SessionRecord[]): string[] {
  return records.flatMap((record) => (record.queue ?? []).flatMap(promptAttachmentIds))
}

/** Whether a prompt starts with `/` so nothing may be prepended ahead of it. */
export function opensWithSlash(wire: readonly PromptBlock[]): boolean {
  const first = wire[0]
  return first?.type === 'text' && first.text.startsWith('/')
}

/**
 * Built-in agent control commands (across Claude Code, Codex, DeepSeek Harness, Pi, OpenCode,
 * Cline, and ACP agents) that configure or control the session rather than sending a task prompt.
 * `session.beforeSend` skips these whether invoked bare or with arguments.
 */
const AGENT_CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  'clear',
  'compact',
  'login',
  'logout',
  'model',
  'permission',
  'permissions',
  'cost',
  'status',
  'exit',
  'quit',
  'help',
  'config',
  'doctor',
  'context',
  'memory',
  'usage',
  'mcp',
  'skills',
  'rename',
  'fast',
  'ultrafast',
  'effort',
  'export',
  'theme',
  'vim',
  'todos',
  'keybindings-help',
  'release-notes',
  'resume',
  'rewind',
  'version',
  'upgrade',
  'stats',
  'copy',
  'sandbox',
  // Pi RPC control commands (src/agent-host/pi/commands.ts)
  'autocompact',
  'session',
  'name',
  'steering',
  'follow-up',
  'changelog',
  // DeepSeek Harness Chinese aliases for compact and permission (src/agent-host/dsh/commands.ts)
  '\u538b\u7f29',
  '\u6743\u9650',
])

/**
 * Whether a prompt opens with an agent control command that `session.beforeSend` hooks should
 * skip. Registered skills (`kind === 'skill'`) and slash invocations carrying a task body still
 * run hooks, while bare slash commands and known control commands (even with arguments) skip them.
 */
export function opensWithCommand(
  wire: readonly PromptBlock[],
  commands: readonly SlashCommand[] = [],
): boolean {
  const first = wire[0]
  if (first?.type !== 'text') return false
  const trimmed = first.text.trimStart()
  if (!trimmed.startsWith('/')) return false
  const match = /^\/(\S+)([\s\S]*)$/.exec(trimmed)
  if (!match) return false
  const name = match[1]!
  // Paths like `/Users/me/file.ts` or `// comment` are plain text, not slash commands.
  if (name.includes('/')) return false
  const lower = name.toLowerCase()
  if (commands.length > 0) {
    const matched =
      commands.find((command) => command.name === name) ??
      commands.find((command) => command.name.toLowerCase() === lower)
    if (matched) {
      if (isSkillCommand(matched)) return false
    } else {
      // Handle registered skills followed immediately by punctuation or non-ASCII text without
      // whitespace, such as `/dsh-team` followed directly by CJK text.
      const exclusive = new Set<string>()
      const skillNames: string[] = []
      for (const command of commands) {
        if (isSkillCommand(command)) {
          if (!exclusive.has(command.name)) skillNames.push(command.name)
        } else {
          exclusive.add(command.name)
        }
      }
      if (
        skillNames.length > 0 &&
        findSkillTokens(trimmed, skillNames).some((token) => token.from === 0)
      ) {
        return false
      }
    }
  }
  if (AGENT_CONTROL_COMMANDS.has(lower)) return true
  const hasTrailingContent = wire
    .slice(1)
    .some((block) => block.type !== 'text' || block.text.trim().length > 0)
  // Only commands stacked on each other carry no task, like one alone.
  const stackable = commands.filter(isStackableCommand).map((command) => command.name)
  const stacked = leadingCommands(trimmed, stackable, stackable)
  if (stacked.length > 1) {
    return !hasTrailingContent && trimmed.slice(stacked.at(-1)!.to).trim() === ''
  }
  const restText = match[2]!.trim()
  if ((lower === 'plan' || lower === '\u8ba1\u5212') && !hasTrailingContent) {
    const restLower = restText.toLowerCase()
    if (restLower === '' || restLower === 'on' || restLower === 'off') return true
  }
  const hasBody = restText.length > 0 || hasTrailingContent
  return !hasBody
}
