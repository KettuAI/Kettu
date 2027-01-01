// Tracks Claude Code hook lifecycle events and maps hook failures onto the session thread.

import {
  describeHook,
  formatHookFailureMarkdown,
  formatHookFailureTitle,
} from '@shared/hook-failure'
import { cutToolOutput, type ToolEntry } from '@shared/thread'
import { CLAUDE_HIDDEN as HIDDEN, isClaudeRowWhenFailed } from '../plan-tool'
import {
  addEntry,
  findActiveToolEntryId,
  toLf,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import type { Delivery } from './mapper'
import type { SystemMessage, ToolUseBlock } from './sdk'
import { PLAN_TOOLS, SUBAGENT_TOOLS } from './tools'

const ACTIVE_HOOKS_LIMIT = 200
const FAILED_HOOKS_LIMIT = 100
/** The events whose exit code 2 the thread already shows, on the blocked call or as a warning. */
const EXIT_2_SHOWN: ReadonlySet<string> = new Set(['PreToolUse', 'UserPromptSubmit'])

const output = (): MapperOutput => ({ patches: [], effects: [] })

interface ActiveHook {
  hookName: string | null
  hookEvent: string | null
  command: string | null
  source: string | null
  stdout: string
  stderr: string
  output: string
}

function hookString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function appendHookStream(previous: string, incoming: unknown): string {
  if (typeof incoming !== 'string' || incoming === '') return previous
  const next = toLf(incoming)
  if (!previous) return cutToolOutput(next)
  if (next.startsWith(previous)) return cutToolOutput(next)
  return cutToolOutput(previous + next)
}

function sameTurnEntry(
  order: readonly string[],
  byId: Readonly<Record<string, unknown>>,
  entryId: string,
): boolean {
  const index = order.indexOf(entryId)
  if (index < 0) return false
  for (let i = index + 1; i < order.length; i++) {
    const entry = byId[order[i]!] as { kind?: string } | undefined
    if (entry?.kind === 'user') return false
  }
  return true
}

export class ClaudeHookTracker {
  private readonly pendingTools = new WeakMap<MapperContext['scope'], Map<string, ToolUseBlock>>()
  /** In-flight hooks tracked from `hook_started` / `hook_progress` until `hook_response`. */
  private readonly activeHooks = new Map<string, ActiveHook>()
  /** Deduplicated failed hook entries within the current turn, keyed by failure signature. */
  private readonly failedHooks = new Map<string, { entryId: string; count: number }>()

  notePendingTool(scope: MapperContext['scope'], block: ToolUseBlock): void {
    const pending = this.pendingTools.get(scope) ?? new Map()
    this.pendingTools.set(scope, pending.set(block.id, block))
  }

  clearPendingTool(scope: MapperContext['scope'], toolUseId: string): void {
    this.pendingTools.get(scope)?.delete(toolUseId)
  }

  private trackHook(hookId: string, hook: ActiveHook): void {
    this.activeHooks.delete(hookId)
    this.activeHooks.set(hookId, hook)
    while (this.activeHooks.size > ACTIVE_HOOKS_LIMIT) {
      const oldest = this.activeHooks.keys().next().value
      if (oldest === undefined) break
      this.activeHooks.delete(oldest)
    }
  }

  started(message: SystemMessage): Delivery[] {
    const hookId = hookString(message.hook_id)
    if (!hookId) return []
    const existing = this.activeHooks.get(hookId)
    this.trackHook(hookId, {
      hookName: hookString(message.hook_name) ?? existing?.hookName ?? null,
      hookEvent: hookString(message.hook_event) ?? existing?.hookEvent ?? null,
      command: hookString(message.command) ?? existing?.command ?? null,
      source: hookString(message.source) ?? existing?.source ?? null,
      stdout: existing?.stdout ?? '',
      stderr: existing?.stderr ?? '',
      output: existing?.output ?? '',
    })
    return []
  }

  progress(message: SystemMessage): Delivery[] {
    const hookId = hookString(message.hook_id)
    if (!hookId) return []
    const existing = this.activeHooks.get(hookId)
    this.trackHook(hookId, {
      hookName: hookString(message.hook_name) ?? existing?.hookName ?? null,
      hookEvent: hookString(message.hook_event) ?? existing?.hookEvent ?? null,
      command: hookString(message.command) ?? existing?.command ?? null,
      source: hookString(message.source) ?? existing?.source ?? null,
      stdout: appendHookStream(existing?.stdout ?? '', message.stdout),
      stderr: appendHookStream(existing?.stderr ?? '', message.stderr),
      output: appendHookStream(existing?.output ?? '', message.output),
    })
    return []
  }

  response(
    message: SystemMessage,
    targetSession: string,
    subagents: ReadonlyMap<string, string>,
    fileWrites: ReadonlySet<string>,
  ): Delivery[] {
    const hookId = hookString(message.hook_id)
    const tracked = hookId ? this.activeHooks.get(hookId) : undefined
    if (hookId) this.activeHooks.delete(hookId)

    const outcome = hookString(message.outcome)
    const exitCode =
      typeof message.exit_code === 'number' && Number.isFinite(message.exit_code)
        ? message.exit_code
        : null
    const failed =
      outcome === 'error' || (outcome !== 'cancelled' && exitCode !== null && exitCode !== 0)
    if (!failed) return []

    const hookName = hookString(message.hook_name) ?? tracked?.hookName ?? null
    const hook = describeHook({
      hookEvent: hookString(message.hook_event) ?? tracked?.hookEvent,
      hookName,
      command: hookString(message.command) ?? tracked?.command,
    })
    const { hookEvent, command } = hook
    const source = hookString(message.source) ?? tracked?.source ?? null
    const stderr = hookString(message.stderr) ?? (tracked?.stderr.trim() ? tracked.stderr : null)
    const stdout = hookString(message.stdout) ?? (tracked?.stdout.trim() ? tracked.stdout : null)
    const outputText =
      hookString(message.output) ?? (tracked?.output.trim() ? tracked.output : null)
    const error = hookString(message.error)

    const dedupeKey = JSON.stringify([
      targetSession,
      hookEvent ?? '',
      hookName ?? '',
      command ?? '',
      exitCode,
      stderr?.trim() ?? '',
      error?.trim() ?? '',
    ])

    return [
      {
        sessionId: targetSession,
        map: (ctx) => {
          const out = output()
          if (exitCode === 2 && EXIT_2_SHOWN.has(hookEvent ?? '')) {
            if (hookEvent !== 'PreToolUse') return out
            const inline = !hook.hookMatcher && hookName && hookName.replace(/:$/, '') !== hookEvent
            const part = hook.hookMatcher?.match(/^[\w-]+$/)?.[0] ?? ''
            const matches = ({ id, name }: ToolUseBlock) =>
              !subagents.has(id) && (name.includes(part) || (part === 'Task' && name === 'Agent'))
            const calls = [...(this.pendingTools.get(ctx.scope)?.values() ?? [])].filter(matches)
            const visible = ({ type, name: n, id }: ToolUseBlock) =>
              type === 'tool_use' &&
              !PLAN_TOOLS.has(n) &&
              (isClaudeRowWhenFailed(n) || SUBAGENT_TOOLS.has(n) || findActiveToolEntryId(ctx, id))
            const hidden = [...PLAN_TOOLS, ...fileWrites, ...HIDDEN].some((n) => n.includes(part))
            if (!inline && (calls.length ? calls.every(visible) : !hidden)) return out
          }
          const previous = this.failedHooks.get(dedupeKey)
          if (
            previous &&
            ctx.thread.byId[previous.entryId]?.kind === 'tool' &&
            sameTurnEntry(ctx.thread.order, ctx.thread.byId, previous.entryId)
          ) {
            previous.count += 1
            const title = formatHookFailureTitle({
              ...hook,
              repeatCount: previous.count,
            })
            const markdown = formatHookFailureMarkdown({
              ...hook,
              hookName,
              source,
              exitCode,
              stderr,
              stdout,
              output: outputText,
              error,
              outcome,
              repeatCount: previous.count,
            })
            out.patches.push({
              op: 'entry.update',
              id: previous.entryId,
              changes: {
                title,
                ...(markdown ? { content: [{ type: 'markdown', markdown }] } : {}),
              },
            })
            return out
          }

          const id = ctx.nextId()
          const title = formatHookFailureTitle(hook)
          const markdown = formatHookFailureMarkdown({
            ...hook,
            hookName,
            source,
            exitCode,
            stderr,
            stdout,
            output: outputText,
            error,
            outcome,
          })
          const entry: ToolEntry = {
            kind: 'tool',
            id,
            title,
            toolKind: 'other',
            status: 'failed',
            content: markdown ? [{ type: 'markdown', markdown }] : [],
            locations: [],
            permission: null,
            permissionResult: null,
            ...(command ? { rawInput: toLf(command) } : {}),
          }
          this.failedHooks.delete(dedupeKey)
          this.failedHooks.set(dedupeKey, { entryId: id, count: 1 })
          while (this.failedHooks.size > FAILED_HOOKS_LIMIT) {
            const oldest = this.failedHooks.keys().next().value
            if (oldest === undefined) break
            this.failedHooks.delete(oldest)
          }
          addEntry(ctx, out, entry)
          return out
        },
      },
    ]
  }
}
