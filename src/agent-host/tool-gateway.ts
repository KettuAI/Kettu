// The short tool list for an agent that drops MCP tools past a budget of its own and cannot call a
// dropped one, as agy 1.5.14 over ACP: a core of Kettu's tools declared as they are, and one tool
// that runs any other. agy drops the largest tools first, so the gateway is the smallest listed.
// An agent that declares every tool it is given gets all but the tools that act only when the
// user asks, which the same gateway runs.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import { versionAtLeast } from './versions'

/**
 * First Antigravity CLI version whose ACP server loads client MCP tools lazily via
 * `call_mcp_tool` by default and honors per-tool `_meta["antigravity/alwaysLoad"]`.
 */
export const AGY_LAZY_MCP_VERSION = '1.5.26'

/**
 * Whether the agent version natively defers MCP tools behind `call_mcp_tool`, so Kettu can
 * declare all built-in tools (with `antigravity/alwaysLoad` on entries) and hand library MCP
 * servers directly to the agent instead of gating them behind `call_kettu_tool`.
 */
export function agySupportsLazyMcp(agentId: AgentId, version: string | null | undefined): boolean {
  return harnessOf(agentId) === 'antigravity' && versionAtLeast(version, AGY_LAZY_MCP_VERSION)
}

/**
 * How Kettu's server lists its tools to an agent: `all` for one that declares MCP tools only as
 * it needs them; `core` and the gateway to the rest for one that drops tools past a budget;
 * `tiered`, all but the tools that act only when the user asks, for one that declares every tool.
 */
export type ToolListing = 'all' | 'core' | 'tiered'

export const GATEWAY_TOOL = 'call_kettu_tool'
/** Finds a tool by words, among Kettu's and the servers behind the gateway. */
export const FIND_TOOL = 'find_tools'
/** The most tools a search answers with. */
const FOUND = 20
/** Upper bound when serializing structuredContent as fallback text. */
const FALLBACK_TEXT_CHARS = 64 * 1024

/**
 * The tools such an agent still gets declared: the entries it must reach without a lookup. With no
 * device tool in its list agy 1.5.14 ran `xcrun` for the user's simulators, so `device_list` is one.
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  'read_kettu_guide',
  'list_skills',
  'create_artifact',
  'update_artifact',
  'read_artifact',
  'list_artifacts',
  'set_plan',
  'suggest_next_message',
  'list_targets',
  'start_session',
  'send_message',
  'list_agents',
  'get_session',
  'archive_session',
  'remember',
  'list_workflows',
  'suggest_workflow',
  'browser_navigate',
  'device_list',
  'request_file_access',
])

/**
 * Tools declared directly on gateway agents (such as Antigravity) inside workflow step sessions.
 * Keeps `report_step`, `pick_step_agents`, and `create_artifact_from_type` within the 16,800-byte
 * declaration budget while leaving session orchestration, plan, and memory tools behind the gateway.
 */
export const STEP_CORE_TOOLS: ReadonlySet<string> = new Set([
  'read_kettu_guide',
  'list_skills',
  'create_artifact',
  'create_artifact_from_type',
  'update_artifact',
  'read_artifact',
  'list_artifacts',
  'browser_navigate',
  'device_list',
  'report_step',
  'pick_step_agents',
  'request_file_access',
])

export const GATEWAY: Tool = {
  name: GATEWAY_TOOL,
  description:
    'Runs a Kettu tool not in your function list; leave out arguments to read its arguments.',
  inputSchema: {
    type: 'object',
    properties: { tool: { type: 'string' }, arguments: { type: 'object' } },
    required: ['tool'],
  },
}

/** The gateway for a session with MCP servers behind it too, which `server` names. */
export const GATEWAY_WITH_SERVERS: Tool = {
  ...GATEWAY,
  description:
    'Runs a tool not in your function list, Kettu’s or an MCP server’s by server; leave out ' +
    'arguments to read them.',
  inputSchema: {
    type: 'object',
    properties: {
      tool: { type: 'string' },
      server: { type: 'string' },
      arguments: { type: 'object' },
    },
    required: ['tool'],
  },
}

export const FIND: Tool = {
  name: FIND_TOOL,
  description:
    'Finds tools not in your function list by words, among Kettu’s and your MCP servers’, with ' +
    'the server and tool to call them by with call_kettu_tool.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Words the tool’s name or use has' } },
    required: ['query'],
  },
}

/** What a harness keeps of a tool to declare it: its name, description and arguments. */
export function declared(tool: Tool): { name: string; description?: string; inputSchema: unknown } {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema }
}

const AGY_ALWAYS_LOAD_META = { 'antigravity/alwaysLoad': true } as const

export function markAgyAlwaysLoad(tool: Tool): Tool {
  return {
    ...tool,
    _meta: { ...tool._meta, ...AGY_ALWAYS_LOAD_META },
  }
}

/**
 * Whether a gateway list has any tool held behind `call_kettu_tool` (either a non-core Kettu tool
 * or a gated third-party MCP server).
 */
export function gatewayHasHidden(tools: readonly Tool[], servers = false): boolean {
  if (servers) return true
  const allowed = tools.some((tool) => tool.name === 'report_step') ? STEP_CORE_TOOLS : CORE_TOOLS
  return tools.some((tool) => !allowed.has(tool.name))
}

/**
 * The list such an agent gets from the full one: its core tools there, and the gateway when any
 * tool or server sits behind it; with servers behind the gateway, the gateway that names them and
 * the search. Every returned tool is marked `antigravity/alwaysLoad` so agy 1.5.26+ loads Kettu's
 * curated core tools eagerly instead of hiding them behind `call_mcp_tool`.
 */
export function gatewayList(tools: readonly Tool[], servers = false): Tool[] {
  const allowed = tools.some((tool) => tool.name === 'report_step') ? STEP_CORE_TOOLS : CORE_TOOLS
  const core = tools.filter((tool) => allowed.has(tool.name))
  const list = servers
    ? [...core, GATEWAY_WITH_SERVERS, FIND]
    : core.length < tools.length
      ? [...core, GATEWAY]
      : core
  return list.map(markAgyAlwaysLoad)
}

/**
 * The tiered list: every tool but those `behind` says to hold back, and a gateway that names them
 * all, so the agent knows they exist without their descriptions and arguments.
 */
export function tieredList(tools: readonly Tool[], behind: (tool: Tool) => boolean): Tool[] {
  const held = tools.filter(behind)
  if (held.length === 0) return [...tools]
  const listed = tools.filter((tool) => !behind(tool))
  return [
    ...listed,
    {
      ...GATEWAY,
      description:
        `Runs these Kettu tools, which act only when the user asks and are not in your function ` +
        `list: ${held.map((tool) => tool.name).join(', ')}. Leave out arguments to read a tool's ` +
        'description and arguments first.',
    },
  ]
}

export type GatewayInput =
  { tool: string; server?: string; arguments?: Record<string, unknown> } | { error: string }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A gateway call's arguments; without `arguments` the call only describes the tool. */
export function gatewayInput(input: unknown): GatewayInput {
  const o = input ?? {}
  if (!isObject(o)) return { error: 'The arguments must be an object.' }
  const extra = Object.keys(o).find((key) => !['tool', 'server', 'arguments'].includes(key))
  if (extra !== undefined) return { error: `Unknown argument ${extra}.` }
  if (typeof o.tool !== 'string' || o.tool === '') return { error: 'tool must be a tool name.' }
  const serverValue = o.server === null ? undefined : o.server
  if (serverValue !== undefined && (typeof serverValue !== 'string' || serverValue === '')) {
    return { error: 'server must be the name of an MCP server.' }
  }
  const server = typeof serverValue === 'string' ? { server: serverValue } : {}
  const argsValue = o.arguments === null ? undefined : o.arguments
  if (argsValue === undefined) return { tool: o.tool, ...server }
  if (!isObject(argsValue)) {
    return { error: 'arguments must be an object of the tool’s arguments, {} when it takes none.' }
  }
  return { tool: o.tool, ...server, arguments: argsValue }
}

/** A tool a search can find: Kettu's own without a server, or one of a server's. */
export interface Findable {
  server: string | null
  tool: Tool
}

function firstLine(text: string | undefined): string {
  const line = (text ?? '').split(/\n/)[0]!.trim()
  return line.length > 160 ? `${line.slice(0, 160)}…` : line
}

const FIND_STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'by',
  'for',
  'from',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
])

function splitSearchTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_./:,;()[\]{}|+-]+/)
    .filter(Boolean)
}

interface SearchDoc {
  item: Findable
  index: number
  server: string
  serverTokens: string
  name: string
  nameTokens: string
  title: string
  description: string
  full: string
  normalized: string
}

function indexFindable(item: Findable, index: number): SearchDoc {
  const server = (item.server ?? '').toLowerCase()
  const serverTokens = splitSearchTokens(item.server ?? '').join(' ')
  const name = item.tool.name.toLowerCase()
  const nameTokens = splitSearchTokens(item.tool.name).join(' ')
  const title = (item.tool.title ?? '').toLowerCase()
  const description = (item.tool.description ?? '').toLowerCase()
  const full = `${server} ${name} ${title} ${description}`
  const normalized = splitSearchTokens(
    `${item.server ?? ''} ${item.tool.name} ${item.tool.title ?? ''} ${item.tool.description ?? ''}`,
  ).join(' ')
  return {
    item,
    index,
    server,
    serverTokens,
    name,
    nameTokens,
    title,
    description,
    full,
    normalized,
  }
}

function docHasWord(doc: SearchDoc, word: string): boolean {
  return doc.full.includes(word) || doc.normalized.includes(word)
}

function scoreDoc(doc: SearchDoc, words: readonly string[], queryLower: string): number {
  let score = 0
  if (doc.name === queryLower) score += 100
  if (doc.server !== '' && words.includes(doc.server)) score += 25
  for (const word of words) {
    if (doc.server.includes(word) || doc.serverTokens.includes(word)) score += 10
    if (doc.name.includes(word) || doc.nameTokens.includes(word)) score += 10
    else if (doc.title.includes(word)) score += 5
    else if (doc.description.includes(word)) score += 2
  }
  return score
}

/**
 * Finds tools matching `query` across server name, tool name, title and description.
 * Prefers entries matching every token; for multi-word queries with no full match, falls back to
 * ranked partial matches so natural-language lookups still find gated MCP tools.
 */
export function findTools(query: unknown, tools: readonly Findable[]): CallToolResult {
  if (typeof query !== 'string' || query.trim() === '') {
    return { content: [{ type: 'text', text: 'query must be words to look for.' }], isError: true }
  }
  const trimmed = query.trim()
  const queryLower = trimmed.toLowerCase()
  const rawTerms = trimmed.split(/\s+/).filter(Boolean)
  const words = splitSearchTokens(trimmed)
  if (words.length === 0) {
    return { content: [{ type: 'text', text: `No tool has ${trimmed}.` }] }
  }
  const docs = tools.map(indexFindable)
  const exact = docs
    .filter((doc) => words.every((word) => docHasWord(doc, word)))
    .map((doc) => ({ doc, score: scoreDoc(doc, words, queryLower) }))
    .sort((a, b) => b.score - a.score || a.doc.index - b.doc.index)
    .map(({ doc }) => doc.item)

  let found = exact
  if (found.length === 0 && rawTerms.length >= 2) {
    const filtered = words.filter((word) => !FIND_STOP_WORDS.has(word))
    const terms = [...new Set(filtered.length > 0 ? filtered : words)]
    found = docs
      .map((doc) => {
        const matched = terms.filter((word) => docHasWord(doc, word))
        return {
          doc,
          matchedCount: matched.length,
          score: matched.length > 0 ? scoreDoc(doc, matched, queryLower) : 0,
        }
      })
      .filter((entry) => entry.matchedCount > 0)
      .sort(
        (a, b) => b.matchedCount - a.matchedCount || b.score - a.score || a.doc.index - b.doc.index,
      )
      .map(({ doc }) => doc.item)
  }

  if (found.length === 0) {
    const servers = [
      ...new Set(tools.map((entry) => entry.server).filter((s): s is string => s !== null)),
    ]
    const hint = servers.length > 0 ? ` Available MCP servers: ${servers.join(', ')}.` : ''
    return { content: [{ type: 'text', text: `No tool has ${words.join(' ')}.${hint}` }] }
  }
  const lines = found.slice(0, FOUND).map(({ server, tool }) => {
    const where =
      server === null ? `tool "${tool.name}"` : `server "${server}", tool "${tool.name}"`
    return `- ${where}: ${firstLine(tool.description)}`
  })
  const more = found.length > FOUND ? `\n…and ${found.length - FOUND} more; use more words.` : ''
  return {
    content: [
      {
        type: 'text',
        text:
          `${lines.join('\n')}${more}\n\nCall one with ${GATEWAY_TOOL}, its server and tool; ` +
          'leave out arguments to read them first.',
      },
    ],
  }
}

const schemaText = (tool: Tool): string =>
  `Arguments of ${tool.name} (JSON Schema): ${JSON.stringify(tool.inputSchema)}`

/** A gateway call without arguments: the tool as it would have been declared. */
export function described(tool: Tool, server?: string): CallToolResult {
  const by = server === undefined ? '' : `server "${server}", `
  const text =
    `${tool.name}: ${tool.description ?? ''}\n\n${schemaText(tool)}\n\n` +
    `Call it with ${GATEWAY_TOOL}, ${by}tool "${tool.name}" and these arguments, {} when it takes none.`
  return { content: [{ type: 'text', text }] }
}

/** A failed call through the gateway, with the tool's arguments to correct it by. */
export function withArguments(result: CallToolResult, tool: Tool): CallToolResult {
  return { ...result, content: [...result.content, { type: 'text', text: schemaText(tool) }] }
}

/**
 * Ensures a result carrying `structuredContent` also has non-empty text in `content`, so MCP
 * clients that only forward `content` blocks to the model still receive structured payloads.
 */
export function withTextFallback(result: CallToolResult): CallToolResult {
  if (result.structuredContent === undefined) return result
  const hasText = result.content.some(
    (block) => block.type === 'text' && block.text.trim().length > 0,
  )
  if (hasText) return result
  let serialized: string
  try {
    serialized = JSON.stringify(result.structuredContent) ?? ''
  } catch {
    return result
  }
  if (serialized === '') return result
  const text =
    serialized.length > FALLBACK_TEXT_CHARS
      ? `${serialized.slice(0, FALLBACK_TEXT_CHARS)}... (truncated)`
      : serialized
  return { ...result, content: [...result.content, { type: 'text', text }] }
}

/** A gateway call that names no tool the session can use, with the names it can. */
export function unknownTool(name: string, tools: readonly Tool[]): CallToolResult {
  const names = tools.map((tool) => tool.name).filter((tool) => tool !== GATEWAY_TOOL)
  const text =
    names.length === 0
      ? `${name} is not a Kettu tool this session can use. This session has no Kettu tools enabled.`
      : `${name} is not a Kettu tool this session can use. Its tools: ${names.join(', ')}.`
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * What a guide topic ends with for such an agent: every tool of its part with its arguments, the
 * core ones too, since the harness may drop them as well under the room other servers take.
 */
export function topicTools(tools: readonly Tool[]): string {
  const listed = tools.filter((tool) => tool.name !== GATEWAY_TOOL)
  if (listed.length === 0) return ''
  const blocks = listed.map(
    (tool) => `### ${tool.name}\n\n${tool.description ?? ''}\n\n${schemaText(tool)}`,
  )
  return (
    `\n\n## The tools\n\n` +
    `Call one missing from your function list with ${GATEWAY_TOOL}, its name as tool and its ` +
    `arguments as arguments.\n\n${blocks.join('\n\n')}`
  )
}
