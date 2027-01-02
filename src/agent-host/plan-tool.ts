// The plan tool of the artifacts service: what agents are told, the schema, the checks and the
// limits. The host writes the plan into the calling session's thread; no agent mapper reads the
// call, so every agent that takes the service shows its plan the same way.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { longer } from '@shared/artifacts'
import type { AgentId, PlanItem } from '@shared/thread'
import type { Caller } from './artifacts/tools'
import { FORGET_MEMORY_TOOL, REMEMBER_TOOL, UPDATE_MEMORY_TOOL } from './memory/tools'
import { SUGGEST_TOOL } from './next-message'
import { REPORT_TOOL } from './report-tool'
import { SERVICE_NAME } from './service-name'
import { versionAtLeast } from './versions'

export const PLAN_TOOL = 'set_plan'
/** First agy version whose built-in `update_steps` tool replaces Kettu's `set_plan` MCP tool. */
export const AGY_BUILTIN_PLAN_VERSION = '1.5.18'
export const MAX_STEPS = 20
export const STEP_CHARS = 60
export const PLAN_CALLS_PER_MINUTE = 60
const MINUTE_MS = 60_000

/**
 * Whether the agent updates Kettu's plan through a built-in step tool (agy's `update_steps` since
 * 1.5.18) rather than Kettu's `set_plan` MCP tool. Falls back to `set_plan` for older or unknown
 * versions and for all other harnesses.
 */
export function usesBuiltInPlan(agentId: AgentId, version: string | null | undefined): boolean {
  return harnessOf(agentId) === 'antigravity' && versionAtLeast(version, AGY_BUILTIN_PLAN_VERSION)
}

const STATUSES: readonly PlanItem['status'][] = ['pending', 'in_progress', 'completed']

/** Shared by the service, tool and agent instructions so the plan rules stay in step. */
const PLAN_GUIDANCE =
  'For a task of two or more steps, set a plan before starting and update the whole list after ' +
  "each completed step or plan change. Prefer 3-5 steps in the user's language. Each step is a " +
  'short action label: about 4-12 Chinese characters or 3-6 English words, not a sentence. ' +
  'Keep details, file paths and explanations in your reply. Keep at most one step in_progress ' +
  'and mark only finished work completed. Before your final reply, update the plan to match ' +
  'the outcome: all steps completed if the task is done; unfinished steps pending if blocked ' +
  'or waiting for the user, with the reason in your reply. Do not claim completion while the ' +
  'plan is stale. Skip plans for one-step tasks. Use this tool or a built-in plan tool, never ' +
  'both. Subagents must not call this tool.'

export const PLAN_PROMPT =
  `Use the \`${PLAN_TOOL}\` tool of the \`${SERVICE_NAME}\` MCP server to show task progress. ` +
  PLAN_GUIDANCE

export const PLAN_TOOLS: Tool[] = [
  {
    name: PLAN_TOOL,
    title: 'Set plan',
    // 规则只放在 PLAN_PROMPT：每个列出本工具的会话都会在指令中收到它，描述里再写一遍只会让
    // 预先加载工具的 agent 每次请求多付一份 token；子 agent 看不到主会话指令，故保留其禁用规则。
    description:
      "Shows a brief progress plan in the session's top bar, following the plan rules in your " +
      'instructions. Subagents must not call this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_STEPS,
          description: 'Every step of the plan, in order, replacing the previous list.',
          items: {
            type: 'object',
            properties: {
              content: {
                type: 'string',
                minLength: 1,
                maxLength: STEP_CHARS,
                description:
                  'A short action label: about 4-12 Chinese characters or 3-6 English words. No explanations.',
              },
              status: { type: 'string', enum: [...STATUSES] },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        done: { type: 'integer' },
        total: { type: 'integer' },
        next: { type: ['string', 'null'] },
      },
      required: ['done', 'total', 'next'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    // Claude Code and agy 1.5.26+ defer MCP tools; this one must be listed from the start.
    _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true },
  },
]

export function isPlanToolName(name: string): boolean {
  return name === PLAN_TOOL
}

/**
 * Kettu's memory writes, whose row or card in the thread is their display once they succeed; a
 * call that fails wrote nothing, so it shows as a failed row instead.
 */
const MEMORY_WRITE_TOOLS: ReadonlySet<string> = new Set([
  REMEMBER_TOOL,
  UPDATE_MEMORY_TOOL,
  FORGET_MEMORY_TOOL,
])

/**
 * Kettu's tools whose calls show no row: the plan, the next-message suggestion, the drafted report
 * and memory writes.
 */
const ROWLESS_TOOLS: ReadonlySet<string> = new Set([
  PLAN_TOOL,
  SUGGEST_TOOL,
  REPORT_TOOL,
  ...MEMORY_WRITE_TOOLS,
])

const CLAUDE_PREFIX = `mcp__${SERVICE_NAME}__`
const HIDDEN_TOOLS = ROWLESS_TOOLS.difference(MEMORY_WRITE_TOOLS)
export const CLAUDE_HIDDEN: readonly string[] = [...HIDDEN_TOOLS].map((n) => CLAUDE_PREFIX + n)

/** A call of one of those tools, by Claude Code's name for it. */
export function isClaudeRowlessCall(name: string): boolean {
  return name.startsWith(CLAUDE_PREFIX) && ROWLESS_TOOLS.has(name.slice(CLAUDE_PREFIX.length))
}

/** A call of one of those tools, by its server and tool, as Codex and ACP agents' calls are read. */
export function isRowlessCall(server: string, tool: string): boolean {
  return server === SERVICE_NAME && ROWLESS_TOOLS.has(tool)
}

/** Of those calls, by Claude Code's name, one that shows as a failed row when it fails. */
export function isClaudeRowWhenFailed(name: string): boolean {
  return name.startsWith(CLAUDE_PREFIX) && MEMORY_WRITE_TOOLS.has(name.slice(CLAUDE_PREFIX.length))
}

/** Of those calls, by its server and tool, one that shows as a failed row when it fails. */
export function isRowWhenFailed(server: string, tool: string): boolean {
  return server === SERVICE_NAME && MEMORY_WRITE_TOOLS.has(tool)
}

export interface PlanToolsDeps {
  /** Writes the plan into the session's thread; false for a session Kettu holds no thread for. */
  set(sessionId: string, items: PlanItem[]): boolean
  now?(): number
}

type PlanToolErrorCode = 'invalid' | 'not_allowed' | 'not_found' | 'rate_limited'

/** A refusal, returned as a tool error whose text says what to do next. */
export class PlanToolError extends Error {
  constructor(
    readonly code: PlanToolErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PlanToolError'
  }
}

function invalid(message: string): PlanToolError {
  return new PlanToolError('invalid', message)
}

/** The steps a call carries, checked as the schema says; a step's text is cut to one line. */
export function parseSteps(input: unknown): PlanItem[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalid('The arguments must be an object with a steps list.')
  }
  const keys = Object.keys(input)
  const unknown = keys.find((key) => key !== 'steps')
  if (unknown !== undefined) throw invalid(`Unknown argument ${unknown}.`)
  const steps = (input as Record<string, unknown>).steps
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) {
    throw invalid(`steps must be a list of 1 to ${MAX_STEPS} steps.`)
  }
  return steps.map((step, i) => {
    const where = `Step ${i + 1}`
    if (typeof step !== 'object' || step === null || Array.isArray(step)) {
      throw invalid(`${where} must be an object with content and status.`)
    }
    const fields = step as Record<string, unknown>
    const extra = Object.keys(fields).find((key) => key !== 'content' && key !== 'status')
    if (extra !== undefined) throw invalid(`${where} has an unknown field ${extra}.`)
    const content =
      typeof fields.content === 'string' ? fields.content.replace(/\s+/g, ' ').trim() : ''
    if (content === '' || longer(content, STEP_CHARS)) {
      throw invalid(
        `${where}: content must be 1 to ${STEP_CHARS} characters. Use a short action label.`,
      )
    }
    const status = fields.status
    if (!STATUSES.includes(status as PlanItem['status'])) {
      throw invalid(`${where}: status must be pending, in_progress or completed.`)
    }
    return { content, priority: 'medium', status: status as PlanItem['status'] }
  })
}

function failure(error: PlanToolError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  }
}

function samePlan(a: readonly PlanItem[], b: readonly PlanItem[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => item.content === b[index]!.content && item.status === b[index]!.status)
  )
}

export class PlanTools {
  private readonly now: () => number
  /** When each session's latest calls were made, for the rate limit. */
  private readonly calls = new Map<string, number[]>()
  /** Most recently saved plan per session, used to detect unchanged duplicate calls. */
  private readonly lastPlans = new Map<string, PlanItem[]>()

  constructor(private readonly deps: PlanToolsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Serves a call; a refusal becomes a tool error. */
  call(caller: Caller, name: string, input: unknown): CallToolResult {
    if (name !== PLAN_TOOL) throw new Error(`Unknown tool ${name}`)
    try {
      return this.set(caller, input)
    } catch (error) {
      if (error instanceof PlanToolError) return failure(error)
      throw error
    }
  }

  private set(caller: Caller, input: unknown): CallToolResult {
    if (caller.subagent) {
      throw new PlanToolError('not_allowed', 'Only the main agent sets the plan.')
    }
    const items = parseSteps(input)
    this.allow(caller)
    const previous = this.lastPlans.get(caller.sessionId)
    const unchanged = previous !== undefined && samePlan(previous, items)
    if (!this.deps.set(caller.sessionId, items)) {
      this.lastPlans.delete(caller.sessionId)
      throw new PlanToolError('not_found', 'This session is not open, so it shows no plan.')
    }
    if (!unchanged) {
      this.lastPlans.set(caller.sessionId, items)
    }
    const done = items.filter((item) => item.status === 'completed').length
    const next =
      (
        items.find((item) => item.status === 'in_progress') ??
        items.find((item) => item.status === 'pending')
      )?.content ?? null
    const text = unchanged
      ? next === null
        ? `Plan unchanged: all ${items.length} steps are done.`
        : `Plan unchanged: ${done} of ${items.length} steps done. Next: ${next}. Proceed with the task.`
      : next === null
        ? `Plan saved: all ${items.length} steps are done.`
        : `Plan saved: ${done} of ${items.length} steps done. Next: ${next}. ` +
          `Before your final reply, call ${PLAN_TOOL} with the actual final status of every step.`
    return {
      content: [{ type: 'text', text }],
      structuredContent: { done, total: items.length, next },
    }
  }

  /** Counts the call against the session's minute; a session cannot flood its thread. */
  private allow(caller: Caller): void {
    const now = this.now()
    const recent = (this.calls.get(caller.sessionId) ?? []).filter((at) => at > now - MINUTE_MS)
    if (recent.length >= PLAN_CALLS_PER_MINUTE) {
      const wait = Math.max(1, Math.ceil((recent[0]! + MINUTE_MS - now) / 1000))
      this.calls.set(caller.sessionId, recent)
      throw new PlanToolError('rate_limited', `Too many plan updates in a minute. Wait ${wait} s.`)
    }
    recent.push(now)
    this.calls.set(caller.sessionId, recent)
  }

  /** The session left memory: its calls and saved plan need no tracking. */
  forget(sessionId: string): void {
    this.calls.delete(sessionId)
    this.lastPlans.delete(sessionId)
  }
}
