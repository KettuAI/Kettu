// The next-message suggestion for agents without one of their own: which way each agent gives one,
// the question a fork of the session is asked, and the tool an agent that cannot fork calls once
// its reply is written. The host shows a turn's suggestion only once the turn ends normally.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption, SessionView } from '@shared/thread'
import { removesHiddenSessions } from './acp/hidden-sessions'
import type { Caller } from './artifacts/tools'
import { SERVICE_NAME } from './service-name'
import {
  HIDDEN_INSTRUCTIONS,
  NATIVE_SIDE_BOUNDARY,
  SIDE_INSTRUCTIONS,
  SIDE_TURN_REMINDER,
} from './side-chat'

export const SUGGEST_TOOL = 'suggest_next_message'
/** Environment variable overriding Antigravity's next-message suggestion route (`marker` | `tool` | `off`). */
export const AGY_SUGGEST_ENV = 'KETTU_AGY_SUGGEST'
/** Environment variable overriding Codex's next-message suggestion route (`marker` | `fork` | `off`). */
export const CODEX_SUGGEST_ENV = 'KETTU_CODEX_SUGGEST'
/** A suggestion's characters at most: the composer shows one line of it. */
export const SUGGESTION_CHARS = 300
/** How long a fork may take to suggest before it is given up. */
export const SUGGEST_TIMEOUT_MS = 60_000

/** Antigravity's configurable next-message suggestion mode. */
export type AgySuggestMode = 'marker' | 'tool' | 'off'

/** Codex's configurable next-message suggestion mode. */
export type CodexSuggestMode = 'marker' | 'fork' | 'off'

/**
 * How an agent suggests: Claude Code's own prompt suggestions, Codex's post-turn sample/fork route
 * (`KETTU_CODEX_SUGGEST=fork`), a fork the agent makes and Kettu removes, a hidden reply-tail HTML
 * comment marker, or the MCP tool; null when it gives none.
 */
export type SuggestionRoute = 'claude' | 'codex' | 'fork' | 'tool' | 'marker'

/** Resolves Antigravity's suggestion mode from `KETTU_AGY_SUGGEST` (`marker` by default). */
export function agySuggestMode(
  raw: string | undefined = process.env[AGY_SUGGEST_ENV],
): AgySuggestMode {
  const value = raw?.trim().toLowerCase()
  if (value === 'tool') return 'tool'
  if (value === 'off') return 'off'
  return 'marker'
}

/** Resolves Codex's suggestion mode from `KETTU_CODEX_SUGGEST` (`marker` by default). */
export function codexSuggestMode(
  raw: string | undefined = process.env[CODEX_SUGGEST_ENV],
): CodexSuggestMode {
  const value = raw?.trim().toLowerCase()
  if (value === 'fork' || value === 'sample' || value === 'codex') return 'fork'
  if (value === 'off') return 'off'
  return 'marker'
}

/**
 * The way the agent suggests, from what it can do: `allowsKettuTools`, its connection runs the
 * tools Kettu allows at start without asking, since a tool that asked would put a permission card
 * on every turn.
 */
export function suggestionRoute(
  agentId: AgentId,
  capabilities: { forkSession: boolean } | null,
  allowsKettuTools: boolean,
  agyMode: AgySuggestMode = agySuggestMode(),
  codexMode: CodexSuggestMode = codexSuggestMode(),
): SuggestionRoute | null {
  const harness = harnessOf(agentId)
  if (harness === 'claude-code') return 'claude'
  if (harness === 'codex') {
    if (codexMode === 'off') return null
    if (codexMode === 'fork') return 'codex'
    return 'marker'
  }
  if (harness === 'antigravity') {
    if (agyMode === 'off') return null
    if (agyMode === 'tool') return allowsKettuTools ? 'tool' : null
    return 'marker'
  }
  if (removesHiddenSessions(harness) && capabilities?.forkSession) return 'fork'
  return allowsKettuTools ? 'tool' : null
}

/**
 * Resolves Antigravity's suggestion mode for a session record: uses a pinned route, falls back to
 * `'tool'` for legacy sessions that already received instructions before route persistence, and
 * reads `KETTU_AGY_SUGGEST` for fresh sessions.
 */
export function resolvedAgySuggestMode(
  record: {
    acpSessionId: string
    suggestRoute?: string
    systemPromptSentTo?: string
    memorySentTo?: string
  },
  freshPrefix = false,
): AgySuggestMode {
  if (
    record.suggestRoute === 'marker' ||
    record.suggestRoute === 'tool' ||
    record.suggestRoute === 'off'
  ) {
    return record.suggestRoute
  }
  if (
    !freshPrefix &&
    record.acpSessionId !== '' &&
    (record.systemPromptSentTo === record.acpSessionId ||
      record.memorySentTo === record.acpSessionId)
  ) {
    return 'tool'
  }
  return agySuggestMode()
}

/**
 * Resolves Codex's suggestion mode for a session record: uses a pinned route, falls back to
 * `'fork'` for legacy sessions that started before route persistence so resuming keeps
 * `developerInstructions` stable for prompt caching, and reads `KETTU_CODEX_SUGGEST` for fresh
 * sessions.
 */
export function resolvedCodexSuggestMode(
  record: { acpSessionId: string; suggestRoute?: string },
  freshPrefix = false,
): CodexSuggestMode {
  if (
    record.suggestRoute === 'marker' ||
    record.suggestRoute === 'fork' ||
    record.suggestRoute === 'off'
  ) {
    return record.suggestRoute
  }
  if (!freshPrefix && record.acpSessionId !== '') return 'fork'
  return codexSuggestMode()
}

/**
 * Resolves the persisted `suggestRoute` after switching a session to `agentId`:
 * - when resuming an earlier native thread (`resumingEarlier`), pins the new agent's current
 *   default route (or `'off'` when suggestions are ineligible/disabled) so resume never falls back
 *   to legacy `'fork'`/`'tool'` heuristics;
 * - when starting a fresh native thread, clears any previous agent's route so `attachOptions`
 *   resolves and pins the new agent's current default on Turn 1.
 */
export function switchedSuggestRoute(
  agentId: AgentId,
  origin: SessionView['origin'] | undefined,
  wantsSuggestions: boolean,
  resumingEarlier: boolean,
  agyMode: AgySuggestMode = agySuggestMode(),
  codexMode: CodexSuggestMode = codexSuggestMode(),
): AgySuggestMode | CodexSuggestMode | undefined {
  if (origin === 'subagent' || !resumingEarlier) return undefined
  const harness = harnessOf(agentId)
  if (harness === 'codex') return wantsSuggestions ? codexMode : 'off'
  if (harness === 'antigravity') return wantsSuggestions ? agyMode : 'off'
  return undefined
}

/** Applies `switchedSuggestRoute` to `record` in place after switching agents. */
export function applySwitchedSuggestRoute(
  record: {
    agentId: AgentId
    origin?: SessionView['origin']
    acpSessionId: string
    suggestRoute?: AgySuggestMode | CodexSuggestMode
  },
  wantsSuggestions: boolean,
): void {
  const next = switchedSuggestRoute(
    record.agentId,
    record.origin,
    wantsSuggestions,
    record.acpSessionId !== '',
  )
  if (next !== undefined) record.suggestRoute = next
  else delete record.suggestRoute
}

/** Whether the session is in plan mode, where no suggestion is given, as Claude Code gives none. */
export function planModeOn(config: readonly ConfigOption[]): boolean {
  return config.some(
    (option) =>
      (option.category === 'mode' || option.id === 'collaboration_mode') && option.value === 'plan',
  )
}

/** What a fork of the session is asked, as a side question. */
export const SUGGEST_QUESTION =
  'Write the message the user is most likely to send next in this session, exactly as they ' +
  'would type it to you: one short line in the language they write in, with no quotes, label or ' +
  'explanation. Use no tool. If nothing likely comes next, answer NONE.'

/**
 * The sentence the agents that suggest by the tool get after the paragraph on Kettu's tools. Asked
 * for after the reply, agy 1.5.16 wrote its whole reply again once the call returned.
 */
export const SUGGEST_PROMPT =
  `In every turn, call \`${SUGGEST_TOOL}\` of the \`${SERVICE_NAME}\` MCP server right before ` +
  'your final reply, with the message the user is most likely to send after reading it, in ' +
  "the user's language."

/**
 * The instruction given to agents that emit the next-message suggestion as a hidden trailing HTML
 * comment instead of making an extra MCP tool call.
 */
export const SUGGEST_MARKER_PROMPT =
  'At the very end of your final reply in each turn, append a single trailing line ' +
  "`<!--kettu-next: MESSAGE-->` where MESSAGE is one short line in the user's language, written " +
  'as they would type their most likely next message, with no quotes, label, or explanation. ' +
  'Place it outside any code block. Close all code fences first (use a longer outer fence, ' +
  'such as four backticks, when quoting Markdown that contains code blocks). ' +
  'Omit it if nothing likely comes next. ' +
  'Subagents must not emit it.'

export const SUGGEST_TOOLS: Tool[] = [
  {
    name: SUGGEST_TOOL,
    title: 'Suggest next message',
    description:
      "Shows the user's likely next message in the empty composer once the turn ends. Call it in " +
      'every turn, right before your final reply. Subagents must not call it.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          minLength: 1,
          maxLength: SUGGESTION_CHARS,
          description: "One short line in the user's language, as they would type it.",
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export function isSuggestToolName(name: string): boolean {
  return name === SUGGEST_TOOL
}

const PROMPT_ECHO_PREFIX_LEN = 40

function normalizePromptText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

const INTERNAL_PROMPT_PREFIXES: readonly string[] = [
  ...SIDE_INSTRUCTIONS.split('\n'),
  ...HIDDEN_INSTRUCTIONS.split('\n'),
  SIDE_TURN_REMINDER,
  NATIVE_SIDE_BOUNDARY,
  SUGGEST_QUESTION,
  SUGGEST_PROMPT,
  SUGGEST_MARKER_PROMPT,
]
  .map((line) => normalizePromptText(line).slice(0, PROMPT_ECHO_PREFIX_LEN))
  .filter((line) => line.length >= PROMPT_ECHO_PREFIX_LEN)

/**
 * Whether a candidate suggestion echoes Kettu's own side-chat or next-message instructions instead
 * of a user follow-up (for example from a prompt-echoing adapter or a confused model).
 */
export function echoesInternalPrompt(text: string): boolean {
  const normalized = normalizePromptText(text)
  if (/^side question\s*[:：]?$/i.test(normalized)) return true
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => normalized.includes(prefix))
}

/**
 * A suggestion as the composer shows it, from what an agent answered: the first line that says
 * something, without quotes or a label; null for none.
 */
export function suggestionText(answer: string): string | null {
  const line = answer
    .split('\n')
    .map((text) => text.trim())
    .find((text) => text !== '' && !/^```/.test(text))
  if (line === undefined) return null
  let text = line
    .replace(/^>\s*/, '')
    .replace(/^(?:user|next message|suggestion)\s*[:：]\s*/i, '')
    .trim()
  const quoted = /^(["'`“‘「『])(.*)(["'`”’」』])$/u.exec(text)
  if (quoted) text = quoted[2]!.trim()
  if (text === '' || /^none\.?$/i.test(text) || echoesInternalPrompt(text)) return null
  return [...text].slice(0, SUGGESTION_CHARS).join('')
}

export interface SuggestToolsDeps {
  /**
   * Keeps the message for when the caller's running turn ends; false when the session gives no
   * suggestion now: the setting is off, its agent suggests another way, or no turn runs.
   */
  note(sessionId: string, message: string): boolean
}

/** Serves the tool for the sessions that suggest by it. */
export class SuggestTools {
  constructor(private readonly deps: SuggestToolsDeps) {}

  call(caller: Caller, name: string, input: unknown): CallToolResult {
    if (name !== SUGGEST_TOOL) throw new Error(`Unknown tool ${name}`)
    if (caller.subagent) return failure('Only the main agent suggests the next message.')
    const message = messageOf(input)
    if (message === null) {
      return failure(
        `message must be one line of 1 to ${SUGGESTION_CHARS} characters: the user's likely next message.`,
      )
    }
    if (!this.deps.note(caller.sessionId, message)) {
      return { content: [{ type: 'text', text: 'Not needed in this session.' }] }
    }
    return { content: [{ type: 'text', text: 'Noted: it shows once the turn ends.' }] }
  }
}

function messageOf(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const keys = Object.keys(input)
  if (keys.length !== 1 || keys[0] !== 'message') return null
  const { message } = input as { message: unknown }
  if (typeof message !== 'string') return null
  const text = message.trim()
  if (
    text === '' ||
    text.includes('\n') ||
    [...text].length > SUGGESTION_CHARS ||
    echoesInternalPrompt(text)
  ) {
    return null
  }
  return text
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}
