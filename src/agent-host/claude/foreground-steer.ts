// Moves running top-level foreground commands and subagents to the background when the user steers
// immediately (`priority: 'now'` cannot interrupt a foreground shell command and cancels foreground
// subagents). Sending the steer with `priority: 'next'` and calling `Query.backgroundTasks` only
// after Claude Code queues the message and registers the task via `task_started` lets the command
// or subagent keep running in the background while the main turn reads the steer at once.

import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import { SYNTHETIC_MODEL } from './mapper'
import { effectiveClaudeEnv } from './reports'
import type {
  AssistantMessage,
  CommandLifecycleMessage,
  Query,
  SdkMessage,
  SystemMessage,
  UserMessage,
} from './sdk'

export const DISABLE_BACKGROUND_TASKS_ENV = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'

export const MOVABLE_FOREGROUND_TOOLS: ReadonlySet<string> = new Set([
  'Bash',
  'PowerShell',
  'Agent',
  'Task',
])

const TRUTHY_ENV_VALUES: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on'])

export interface ForegroundSteerState {
  /** Active top-level tool_use calls awaiting a tool_result (`tool_use_id -> tool_name`). */
  calls: Map<string, string>
  /** Top-level foreground `tool_use_id`s registered via `task_started` (`is_backgrounded: false`). */
  foreground: Set<string>
  /** Top-level `tool_use_id`s currently paused in `canUseTool` awaiting user approval. */
  awaitingPermission: Set<string>
  /** Steered uuids sent with `priority: 'next'` to move foreground calls (`uuid -> queued`). */
  moving: Map<string, boolean>
  /** Set when background tasks are disabled for the session (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`). */
  disabled: boolean
}

export interface ForegroundMoveHooks {
  traffic?: (direction: 'in' | 'out', payload: unknown) => void
  log?: (level: 'warn' | 'error' | 'info', message: string) => void
}

export function createForegroundSteerState(disabled = false): ForegroundSteerState {
  return {
    calls: new Map(),
    foreground: new Set(),
    awaitingPermission: new Set(),
    moving: new Map(),
    disabled,
  }
}

export function isBackgroundTasksDisabled(
  env: Env,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  const raw = effectiveClaudeEnv(env, settings, DISABLE_BACKGROUND_TASKS_ENV, platform)
  return typeof raw === 'string' && TRUTHY_ENV_VALUES.has(raw.trim().toLowerCase())
}

/**
 * True when every active top-level tool call is a running movable foreground command or subagent
 * (not paused on permission approval) and the SDK query can background foreground tasks.
 */
export function canMoveForegroundCalls(state: ForegroundSteerState, query: Query | null): boolean {
  if (state.disabled || typeof query?.backgroundTasks !== 'function' || state.calls.size === 0) {
    return false
  }
  for (const [id, name] of state.calls) {
    if (!MOVABLE_FOREGROUND_TOOLS.has(name) || state.awaitingPermission.has(id)) {
      return false
    }
  }
  return true
}

function hasQueuedMove(state: ForegroundSteerState): boolean {
  for (const queued of state.moving.values()) {
    if (queued) return true
  }
  return false
}

export function moveForegroundCalls(
  state: ForegroundSteerState,
  query: Query | null,
  sessionId?: string,
  hooks?: ForegroundMoveHooks,
): void {
  if (state.disabled || typeof query?.backgroundTasks !== 'function' || !hasQueuedMove(state)) {
    return
  }
  for (const toolUseId of [...state.foreground]) {
    state.foreground.delete(toolUseId)
    hooks?.traffic?.('out', { method: 'backgroundTasks', sessionId, toolUseId })
    void query.backgroundTasks(toolUseId).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      hooks?.log?.(
        'warn',
        `Could not background task ${toolUseId} of ${sessionId ?? ''}: ${detail}`,
      )
    })
  }
}

/** Tracks top-level tool calls, foreground task registrations, and steer queue lifecycle. */
export function followForegroundMessage(
  session: { id: string; query: Query | null; foregroundSteer: ForegroundSteerState },
  message: SdkMessage,
  hooks?: ForegroundMoveHooks,
): void {
  const { foregroundSteer: state, query, id: sessionId } = session
  if (message.type === 'assistant') {
    const assistant = message as AssistantMessage
    if (
      !assistant.parent_tool_use_id &&
      !assistant.agent_id &&
      assistant.message.model !== SYNTHETIC_MODEL &&
      Array.isArray(assistant.message.content)
    ) {
      for (const block of assistant.message.content) {
        if (
          (block.type === 'tool_use' ||
            block.type === 'mcp_tool_use' ||
            block.type === 'server_tool_use') &&
          'id' in block &&
          'name' in block &&
          typeof block.id === 'string' &&
          block.id !== '' &&
          typeof block.name === 'string' &&
          block.name !== ''
        ) {
          state.calls.set(block.id, block.name)
        }
      }
    }
    return
  }

  if (message.type === 'user') {
    const user = message as UserMessage
    if (!user.parent_tool_use_id && !user.agent_id) {
      if (Array.isArray(user.message.content)) {
        for (const block of user.message.content) {
          if (
            block.type === 'tool_result' &&
            'tool_use_id' in block &&
            typeof block.tool_use_id === 'string'
          ) {
            state.calls.delete(block.tool_use_id)
            state.foreground.delete(block.tool_use_id)
            state.awaitingPermission.delete(block.tool_use_id)
          }
        }
      }
      if (user.isReplay && typeof user.uuid === 'string') {
        state.moving.delete(user.uuid)
      }
    }
    return
  }

  if (message.type === 'result') {
    resetForegroundSteer(state)
    return
  }

  if (message.type === 'command_lifecycle') {
    const lifecycle = message as CommandLifecycleMessage
    const commandUuid =
      typeof lifecycle.command_uuid === 'string' ? lifecycle.command_uuid : undefined
    if (!commandUuid) return
    if (lifecycle.state === 'queued') {
      if (state.moving.has(commandUuid)) {
        state.moving.set(commandUuid, true)
        moveForegroundCalls(state, query, sessionId, hooks)
      }
    } else if (
      lifecycle.state === 'started' ||
      lifecycle.state === 'completed' ||
      lifecycle.state === 'cancelled'
    ) {
      state.moving.delete(commandUuid)
    }
    return
  }

  if (message.type === 'system') {
    const system = message as SystemMessage
    if (
      system.subtype === 'task_started' &&
      system.is_backgrounded === false &&
      !system.parent_task_id &&
      typeof system.tool_use_id === 'string' &&
      system.tool_use_id !== ''
    ) {
      state.foreground.add(system.tool_use_id)
      moveForegroundCalls(state, query, sessionId, hooks)
    }
  }
}

/** Cancels unread `priority: 'next'` steers that were waiting to background foreground tasks. */
export function withdrawMovingSteers(state: ForegroundSteerState, query: Query | null): void {
  if (!query?.cancelAsyncMessage || state.moving.size === 0) return
  for (const uuid of state.moving.keys()) {
    void query.cancelAsyncMessage(uuid).catch(() => {})
  }
}

export function resetForegroundSteer(state: ForegroundSteerState): void {
  state.calls.clear()
  state.foreground.clear()
  state.awaitingPermission.clear()
  state.moving.clear()
}
