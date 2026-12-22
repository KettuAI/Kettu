// The MCP tool a tool call runs, read from the call's title as each agent writes it, so a client
// names the call when it draws it, in sessions recorded before as well.

/** The server name agents know Kettu's own MCP service by. */
export const KETTU_SERVER = 'kettu'

export interface McpCall {
  server: string
  tool: string
  /** False when a script the agent ran called the tool, so the call's input is the script. */
  direct: boolean
}

// Claude Code, dsh's own names and the ACP agents that title a call as Claude Code does.
const CLAUDE = /^mcp__(\S+?)__(\S+)$/
// Codex, Cline, dsh and Pi as Kettu's hosts title them, with a full-width colon in Chinese.
const COLON = /^kettu\s*[:：]\s*([a-z0-9_]+)$/
// Other agents' spellings; a dot is OpenCode's Code Mode, whose script calls `tools.kettu.<tool>`.
const OTHER = /^kettu([_./])([a-z0-9_]+)$/

/** The tool a call's title names, or null for a title that names no MCP tool. */
export function mcpCallOf(title: string): McpCall | null {
  const name = title.trim()
  const claude = CLAUDE.exec(name)
  if (claude) return { server: claude[1]!, tool: claude[2]!, direct: true }
  const colon = COLON.exec(name)
  if (colon) return { server: KETTU_SERVER, tool: colon[1]!, direct: true }
  const other = OTHER.exec(name)
  if (other) return { server: KETTU_SERVER, tool: other[2]!, direct: other[1] !== '.' }
  return null
}

/**
 * The tools a title names, one or, as OpenCode titles a script that calls several, a list
 * separated by commas; null unless every part names one.
 */
export function mcpCallsOf(title: string): McpCall[] | null {
  const calls = title.split(',').map(mcpCallOf)
  return calls.every((call) => call !== null) ? calls : null
}

/**
 * Parses a serialized JSON object string (such as `rawInput` on non-command tool calls).
 * Returns null for shell commands, plain strings, arrays, primitives, or invalid JSON.
 */
export function parseJsonToolInput(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const RUN_PREFIX = /^run\s+/i
const AGY_FLAT_MCP = /^mcp_([^_\s]+)_(\S+)$/
const AGY_ANY_MCP_TITLE = /^(?:run\s+)?(?:call_mcp_tool|mcp_\S+)$/i

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

export interface DisplayMcpCalls {
  calls: McpCall[]
  /** False for unverified legacy single-underscore `mcp_kettu_*` titles to avoid Kettu spoofing. */
  allowKettuLookup: boolean
  /** Inner arguments extracted when unwrapping a legacy `call_mcp_tool` / gateway wrapper. */
  unwrappedArgs?: Record<string, unknown>
}

/**
 * Resolves MCP tool calls for display, supporting canonical titles (`mcp__<server>__<tool>`,
 * `kettu: <tool>`, OpenCode lists) as well as legacy/unnormalized Antigravity titles
 * (`Run mcp_<server>_<tool>`, `Run mcp__<server>__<tool>`, `Run call_mcp_tool`).
 * Security-sensitive callers must continue using `mcpCallOf` / `workflowToolOfCall`.
 */
export function displayMcpCallsOf(title: string, rawInput?: string): DisplayMcpCalls | null {
  const canonical = mcpCallsOf(title)
  if (canonical) return { calls: canonical, allowKettuLookup: true }

  const trimmed = title.trim()
  const bare = trimmed.replace(RUN_PREFIX, '')
  if (bare !== trimmed) {
    const stripped = mcpCallOf(bare)
    if (stripped) return { calls: [stripped], allowKettuLookup: true }
  }

  if (bare === 'call_mcp_tool') {
    const input = parseJsonToolInput(rawInput)
    if (input) {
      const server =
        nonEmptyTrimmed(input.ServerName) ??
        nonEmptyTrimmed(input.serverName) ??
        nonEmptyTrimmed(input.server_name)
      const tool =
        nonEmptyTrimmed(input.ToolName) ??
        nonEmptyTrimmed(input.toolName) ??
        nonEmptyTrimmed(input.tool_name)
      if (server && tool) {
        const rawInner = 'Arguments' in input ? input.Arguments : input.arguments
        const innerArgs =
          rawInner === undefined || rawInner === null ? {} : (asObjectRecord(rawInner) ?? {})
        if (server === KETTU_SERVER && tool === GATEWAY_TOOL_NAME) {
          const gwTool = nonEmptyTrimmed(innerArgs.tool)
          const gwArgs =
            innerArgs.arguments !== undefined && innerArgs.arguments !== null
              ? asObjectRecord(innerArgs.arguments)
              : null
          if (gwTool && gwArgs) {
            const gwServer = nonEmptyTrimmed(innerArgs.server) ?? KETTU_SERVER
            return {
              calls: [{ server: gwServer, tool: gwTool, direct: true }],
              allowKettuLookup: true,
              unwrappedArgs: gwArgs,
            }
          }
        }
        return {
          calls: [{ server, tool, direct: true }],
          allowKettuLookup: true,
          unwrappedArgs: innerArgs,
        }
      }
    }
  }

  // The host leaves a flat name bare when it found no single server for it, so none is shown.
  const flat = bare !== trimmed ? AGY_FLAT_MCP.exec(bare) : null
  if (flat) {
    const server = flat[1]!
    const tool = flat[2]!
    return {
      calls: [{ server, tool, direct: true }],
      allowKettuLookup: server !== KETTU_SERVER,
    }
  }
  return null
}

/** Whether a tool entry represents an MCP tool call for icon/command classification. */
export function isMcpToolDisplay(entry: { title: string; rawInput?: string }): boolean {
  return (
    displayMcpCallsOf(entry.title, entry.rawInput) !== null ||
    AGY_ANY_MCP_TITLE.test(entry.title.trim())
  )
}

/**
 * Extracts an explicit human-readable `toolSummary` from JSON tool arguments when present and
 * distinct from the tool name itself. Never exposes raw arbitrary argument values.
 */
export function mcpToolSummaryOf(
  rawInput: string | undefined,
  redundantNames?: readonly string[],
): string | null {
  const input = parseJsonToolInput(rawInput)
  if (!input) return null
  const nested =
    asObjectRecord('Arguments' in input ? input.Arguments : input.arguments) ?? undefined
  const raw = nonEmptyTrimmed(input.toolSummary) ?? nonEmptyTrimmed(nested?.toolSummary)
  if (!raw) return null
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  if (redundantNames?.some((name) => name.trim().toLowerCase() === collapsed.toLowerCase())) {
    return null
  }
  return collapsed
}

/** The workflow tools on Kettu's MCP server that render as dedicated cards in a thread. */
export const WORKFLOW_CARD_TOOLS = {
  start: 'suggest_workflow',
  create: 'create_workflow',
  report: 'report_step',
  pick: 'pick_step_agents',
} as const

export type WorkflowCardTool = keyof typeof WORKFLOW_CARD_TOOLS

const WORKFLOW_CARD_BY_NAME = new Map<string, WorkflowCardTool>(
  Object.entries(WORKFLOW_CARD_TOOLS).map(([tool, name]) => [name, tool as WorkflowCardTool]),
)

const GATEWAY_TOOL_NAME = 'call_kettu_tool'
const AGY_KETTU_PREFIX = `mcp_${KETTU_SERVER}_`
// 匹配 OMP 等通过 shell 包装调用的 Kettu 工具名（如 mcp__kettu_suggest_workflow、mcp__kettu__suggest_workflow、mcp_kettu_suggest_workflow）。
const SHELL_KETTU_TOOL = new RegExp(`^mcp__?${KETTU_SERVER}__?([a-z0-9_]+)$`)
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

export interface KettuGatewayCall {
  tool: string
  arguments: Record<string, unknown>
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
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

/** 判断标题是否表示通过 Kettu 内置网关 `call_kettu_tool` 发起的调用。 */
function isKettuGatewayTitle(title: string): boolean {
  const trimmed = title.trim()
  const single = mcpCallOf(trimmed)
  if (single) return single.server === KETTU_SERVER && single.tool === GATEWAY_TOOL_NAME
  if (trimmed === `${AGY_KETTU_PREFIX}${GATEWAY_TOOL_NAME}` || trimmed === GATEWAY_TOOL_NAME) {
    return true
  }
  return false
}

/**
 * 若工具调用是经 Kettu 内置网关 `call_kettu_tool` 执行 Kettu 自有工具（而非仅查询工具说明或调用第三方 MCP），
 * 解包返回目标工具名与内层参数对象；否则返回 null。
 */
export function kettuGatewayCallOf(title: string, rawInput?: unknown): KettuGatewayCall | null {
  if (!isKettuGatewayTitle(title)) return null
  const input = asObjectRecord(rawInput)
  if (!input) return null
  const rawServer = input.server
  if (rawServer !== undefined && rawServer !== null) {
    if (typeof rawServer !== 'string') return null
    const server = rawServer.trim()
    if (server !== '' && server !== KETTU_SERVER) return null
  }
  const rawTool = input.tool
  if (typeof rawTool !== 'string') return null
  const tool = rawTool.trim()
  if (tool === '') return null
  // 省略或 null 的 arguments 属于仅查询工具说明，不是实际执行调用。
  if (input.arguments === undefined || input.arguments === null) return null
  const args = asObjectRecord(input.arguments)
  if (!args) return null
  return { tool, arguments: args }
}

/**
 * 将 shell 命令行按引号感知的方式切分为多条子命令（按非引号内的 `;`、`&&`、`||` 或换行分隔），
 * 每条子命令再拆分为参数列表，供识别 OMP 包装的 Kettu 工作流工具调用。
 */
function splitShellCommands(command: string): string[][] {
  const segments: string[][] = []
  let tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  const pushToken = (): void => {
    if (!hasToken) return
    tokens.push(current)
    current = ''
    hasToken = false
  }
  const pushSegment = (): void => {
    pushToken()
    if (tokens.length > 0) {
      segments.push(tokens)
      tokens = []
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < command.length) {
        current += command[++i]!
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!
      hasToken = true
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSegment()
      continue
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      pushSegment()
      i++
      continue
    }
    if (/\s/.test(ch)) {
      pushToken()
      continue
    }
    current += ch
    hasToken = true
  }
  pushSegment()
  return segments
}

/**
 * 解析以 `$ ` 开头的 shell 执行标题中的 Kettu 工作流卡片工具：
 * 兼容多命令拼接（取最后一个有效卡片工具），并排除 `--help` / `-h` 探测命令。
 */
function workflowToolOfShell(trimmed: string): WorkflowCardTool | null {
  if (!/^\$\s+/.test(trimmed)) return null
  const segments = splitShellCommands(trimmed.replace(/^\$\s+/, ''))
  for (let i = segments.length - 1; i >= 0; i--) {
    const tokens = segments[i]!
    let cmdIndex = 0
    while (cmdIndex < tokens.length && ENV_ASSIGNMENT.test(tokens[cmdIndex]!)) cmdIndex++
    const cmd = tokens[cmdIndex]
    if (!cmd) continue
    const match = SHELL_KETTU_TOOL.exec(cmd)
    if (!match) continue
    const tool = WORKFLOW_CARD_BY_NAME.get(match[1]!)
    if (!tool) continue
    const args = tokens.slice(cmdIndex + 1)
    // 排除仅查看帮助的探测调用，避免被误识别为工作流卡片。
    if (args.some((arg) => arg === '--help' || arg === '-h')) continue
    return tool
  }
  return null
}

/**
 * The Kettu workflow card tool a tool call title names, or null for any other call (including
 * identically named tools on third-party MCP servers).
 */
export function workflowToolOfTitle(title: string): WorkflowCardTool | null {
  const trimmed = title.trim()
  const single = mcpCallOf(trimmed)
  if (single) {
    return single.server === KETTU_SERVER ? (WORKFLOW_CARD_BY_NAME.get(single.tool) ?? null) : null
  }
  const multi = mcpCallsOf(trimmed)
  if (multi) {
    // A script calling several Kettu tools (e.g. list_workflows then suggest_workflow): take the last card tool.
    for (let i = multi.length - 1; i >= 0; i--) {
      const call = multi[i]!
      if (call.server !== KETTU_SERVER) continue
      const tool = WORKFLOW_CARD_BY_NAME.get(call.tool)
      if (tool) return tool
    }
    return null
  }
  if (trimmed.startsWith(AGY_KETTU_PREFIX)) {
    return WORKFLOW_CARD_BY_NAME.get(trimmed.slice(AGY_KETTU_PREFIX.length)) ?? null
  }
  const shellTool = workflowToolOfShell(trimmed)
  if (shellTool) return shellTool
  // A bare tool name, as some agents title a call, is Kettu's: no other tool has these names.
  return WORKFLOW_CARD_BY_NAME.get(trimmed) ?? null
}

/**
 * 识别直接调用或经 `call_kettu_tool` 网关间接调用的 Kettu 工作流卡片工具；
 * 仅查询工具说明或调用第三方 MCP 服务器时返回 null。
 */
export function workflowToolOfCall(title: string, rawInput?: unknown): WorkflowCardTool | null {
  const direct = workflowToolOfTitle(title)
  if (direct) return direct
  const gateway = kettuGatewayCallOf(title, rawInput)
  return gateway ? (WORKFLOW_CARD_BY_NAME.get(gateway.tool) ?? null) : null
}
