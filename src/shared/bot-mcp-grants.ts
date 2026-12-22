// Concrete MCP tool identity resolution for Bot-level persistent MCP tool authorization (#4605).
// Resolves direct MCP calls (`mcp__server__tool` / `server: tool`), third-party calls routed via
// Kettu's gateway (`call_kettu_tool`), and single-tool router invocations (such as Magpie's
// `call_tool`), while strictly refusing blanket wildcards, opaque code execution (`run_code`),
// multi-tool/batch calls, and Kettu's own built-in tools.

import { KETTU_SERVER, mcpCallOf } from './mcp-call'
import type { ToolKind } from './thread'

/** Stable concrete MCP tool identifier bound to a Bot grant. */
export interface BotMcpToolTarget {
  server: string
  tool: string
}

/** Inputs available when inspecting a permission request for Bot-level MCP authorization. */
export interface BotMcpToolCandidate {
  /**
   * Authoritative MCP origin provided directly by the harness adapter when known; null when the
   * adapter found no single server, so the title must not stand in for it.
   */
  mcpTool?: { server: string; tool: string; rawInput?: unknown } | null
  /** Tool entry title fallback (e.g. `mcp__server__tool` or `server: tool`). */
  title?: string
  /** Tool kind of the entry; colon-formatted titles are only parsed when `toolKind === 'other'`. */
  toolKind?: ToolKind
  /** Tool entry raw input fallback (JSON string or plain object). */
  rawInput?: unknown
}

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const COLON_MCP_RE =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\s*[:：]\s*([A-Za-z0-9][A-Za-z0-9._:/-]{0,255})$/
const URL_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'file',
  'ssh',
  'ftp',
  'ws',
  'wss',
  'mailto',
])

const KETTU_GATEWAY_TOOL = 'call_kettu_tool'

/**
 * Meta-tools that execute arbitrary code or dynamic multi-tool batches.
 * These MUST never collapse into a blanket persistent Bot grant.
 */
const OPAQUE_META_TOOLS: ReadonlySet<string> = new Set([
  'run_code',
  'execute_code',
  'eval_code',
  'eval',
  'exec_code',
  'run_script',
  'execute_script',
  'code_mode',
  'codemode',
  'call_tools',
  'batch_call',
  'batch_tools',
  'multi_tool_use',
  'parallel_call',
])

/**
 * Generic single-tool router/dispatcher tools (e.g. Magpie `call_tool`).
 * Never granted directly; only allowed when a single concrete target tool can be extracted.
 */
const ROUTED_DISPATCH_TOOLS: ReadonlySet<string> = new Set([
  'call_tool',
  'invoke_tool',
  'execute_tool',
  'call_mcp_tool',
  'mcp_call',
  'run_tool',
])

const MULTI_TOOL_OR_SCRIPT_KEYS = [
  'tools',
  'calls',
  'batch',
  'steps',
  'requests',
  'code',
  'script',
] as const

export function isValidBotMcpServerName(value: string): boolean {
  return SERVER_NAME_RE.test(value)
}

export function isValidBotMcpToolName(value: string): boolean {
  return TOOL_NAME_RE.test(value)
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return null
}

function trailingToolSegment(tool: string): string {
  const lower = tool.toLowerCase()
  const parts = lower.split(/__|[:./]/).filter(Boolean)
  return parts.at(-1) ?? lower
}

function isOpaqueMetaTool(tool: string): boolean {
  const lower = tool.toLowerCase()
  return OPAQUE_META_TOOLS.has(lower) || OPAQUE_META_TOOLS.has(trailingToolSegment(tool))
}

function isRoutedDispatchTool(tool: string): boolean {
  const lower = tool.toLowerCase()
  return ROUTED_DISPATCH_TOOLS.has(lower) || ROUTED_DISPATCH_TOOLS.has(trailingToolSegment(tool))
}

function hasMultiToolOrScriptPayload(input: Record<string, unknown>): boolean {
  for (const key of MULTI_TOOL_OR_SCRIPT_KEYS) {
    const value = input[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value) && value.length > 0) return true
    if (typeof value === 'string' && value.trim().length > 0) return true
    if (typeof value === 'object') return true
  }
  return false
}

function readSingleString(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | null | 'invalid' {
  for (const key of keys) {
    if (!(key in input) || input[key] === undefined || input[key] === null) continue
    const value = input[key]
    if (typeof value !== 'string') return 'invalid'
    const trimmed = value.trim()
    if (!trimmed) return 'invalid'
    return trimmed
  }
  return null
}

function extractRawOrigin(
  candidate: BotMcpToolCandidate,
): { server: string; tool: string; rawInput: unknown } | null {
  if (candidate.mcpTool === null) return null
  if (candidate.mcpTool) {
    const server = candidate.mcpTool.server.trim()
    const tool = candidate.mcpTool.tool.trim()
    if (!server || !tool) return null
    return {
      server,
      tool,
      rawInput:
        candidate.mcpTool.rawInput !== undefined ? candidate.mcpTool.rawInput : candidate.rawInput,
    }
  }
  const title = candidate.title?.trim() ?? ''
  if (!title || title.includes(',')) return null
  const direct = mcpCallOf(title)
  if (direct && direct.direct) {
    return { server: direct.server, tool: direct.tool, rawInput: candidate.rawInput }
  }
  if (candidate.toolKind === 'other') {
    const colon = COLON_MCP_RE.exec(title)
    if (colon) {
      const server = colon[1]!
      const tool = colon[2]!
      if (URL_SCHEMES.has(server.toLowerCase())) return null
      return { server, tool, rawInput: candidate.rawInput }
    }
  }
  return null
}

function resolveRoutedTarget(
  server: string,
  tool: string,
  rawInput: unknown,
  depth = 0,
): BotMcpToolTarget | null {
  if (depth > 3) return null
  if (!isValidBotMcpServerName(server) || !isValidBotMcpToolName(tool)) return null

  // Kettu's own built-in tools are governed by Kettu's permission cards & grant levels, never by
  // Bot MCP tool grants — EXCEPT when `call_kettu_tool` forwards to a third-party MCP server.
  if (server === KETTU_SERVER) {
    if (tool !== KETTU_GATEWAY_TOOL) return null
    const input = asPlainObject(rawInput)
    if (!input) return null
    const rawTool = readSingleString(input, ['tool'])
    if (!rawTool || rawTool === 'invalid') return null
    const explicitServer = readSingleString(input, ['server'])
    if (explicitServer === 'invalid') return null
    let targetServer = explicitServer
    let targetTool = rawTool
    if (!targetServer) {
      const parsed = mcpCallOf(rawTool)
      if (!parsed || !parsed.direct) return null
      targetServer = parsed.server
      targetTool = parsed.tool
    }
    if (!targetServer || targetServer === KETTU_SERVER) return null
    const innerArgs = input.arguments === undefined ? {} : asPlainObject(input.arguments)
    if (!innerArgs) return null
    return resolveRoutedTarget(targetServer, targetTool, innerArgs, depth + 1)
  }

  // Opaque code execution and multi-tool/batch callers never qualify for blanket persistent grants.
  if (isOpaqueMetaTool(tool)) return null

  // Single-tool routers (e.g. Magpie `call_tool`) MUST resolve to one exact target tool.
  if (isRoutedDispatchTool(tool)) {
    const input = asPlainObject(rawInput)
    if (!input || hasMultiToolOrScriptPayload(input)) return null
    const targetTool = readSingleString(input, ['tool', 'tool_name', 'toolName', 'name'])
    if (!targetTool || targetTool === 'invalid' || !isValidBotMcpToolName(targetTool)) {
      return null
    }
    if (isOpaqueMetaTool(targetTool) || isRoutedDispatchTool(targetTool)) return null
    const targetServer = readSingleString(input, ['server', 'server_name', 'serverName'])
    if (targetServer === 'invalid') return null
    if (targetServer !== null && !isValidBotMcpServerName(targetServer)) return null
    const concreteTool =
      targetServer && !targetTool.startsWith(`${targetServer}__`)
        ? `${targetServer}__${targetTool}`
        : targetTool
    if (!isValidBotMcpToolName(concreteTool)) return null
    return { server, tool: concreteTool }
  }

  return { server, tool }
}

/**
 * Resolves a permission request to a concrete third-party `{ server, tool }` target suitable for
 * Bot-level persistent MCP tool authorization, or returns `null` if the call cannot be bound to
 * one exact concrete tool (e.g. non-MCP tool, Kettu built-in, `run_code`, batch call, or missing
 * router target argument).
 */
export function resolveBotMcpToolTarget(candidate: BotMcpToolCandidate): BotMcpToolTarget | null {
  const origin = extractRawOrigin(candidate)
  if (!origin) return null
  return resolveRoutedTarget(origin.server, origin.tool, origin.rawInput)
}
