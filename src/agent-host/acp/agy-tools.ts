// agy's tool calls in the shape the ACP mapper reads every agent's. agy 1.5.9 sends its tool's own
// name beside each call, a command's input as `{ CommandLine, toolSummary }`, its output under a
// header of times and the exit code, and an MCP server's tool as `mcp_<server>_<tool>`. A command
// that went on in the background ends without the times (1.5.15), and one a signal ended says so in
// place of its exit code. It keeps what it writes for itself, such as a Plan mode plan, in
// `~/.gemini/antigravity-cli/brain/`.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import { compactDiffItem, crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import { kettuTool } from '@shared/locales/en/session.json'
import { mcpCallOf } from '@shared/mcp-call'
import { isBinaryMediaPlaceholder, mediaKindOfName } from '@shared/media'
import { fenced } from '../codex/mapper'
import { unsafeCommand, type Shell } from '../command-safety'
import type { McpServer } from '../connection'
import { GUIDE_TOOL } from '../guide/guide'
import { SERVICE_NAME } from '../service-name'
import { findActiveToolEntryId, toLf, type MapperContext, type TurnScope } from '../session-updates'
import { GATEWAY_TOOL } from '../tool-gateway'

const RESULT =
  /^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?(Command exited with code (-?\d+)\.|Command was terminated by signal or canceled\.)\n\n/
const OUTPUT = 'Command output:\n'
const NO_OUTPUT = 'No output from the command.'
const OWN_FOLDER = /(?:^|\/)\.gemini\/antigravity(?:-cli)?\/brain\//
const OWN_PREFIX = `mcp_${SERVICE_NAME}_`
const GATEWAY_NAME = `${OWN_PREFIX}${GATEWAY_TOOL}`
const TERMINAL_RUN_NAME = `${OWN_PREFIX}terminal_run`
const LAZY_MCP_TOOL = 'call_mcp_tool'
const AGY_MCP_ORIGIN = Symbol('agyMcpOrigin')
const TITLE_MCP_NAME = /^(?:run\s+)?(mcp_\S+)$/i
const LAZY_WRAPPER_TITLE = /^(?:run\s+)?call_mcp_tool$/i
const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set(['list_resources', 'read_resource'])

/** Kettu's tools clients name in a thread, to tell a flat name of theirs from another server's. */
const KETTU_TOOLS: ReadonlySet<string> = new Set(Object.keys(kettuTool))

/** 经 agy `call_mcp_tool` 或 Kettu 网关解包后的精确 MCP 来源（按 server 严格隔离）。 */
export interface AgyMcpOrigin {
  readonly server: string
  readonly tool: string
  /** Set when the call came through Kettu's gateway: whether the gateway's own name was flat. */
  readonly gateway?: 'flat' | 'named'
}

/** The MCP server and tool a call runs, as `resolveAgyMcpIdentity` finds them. */
export interface AgyMcpIdentity {
  readonly server: string
  readonly tool: string
  /** Whether it is exactly one configured server; only then may a lasting grant name it. */
  readonly configured: boolean
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

/** Reads the tool name agy attaches beside the call, which standard ACP has no field for. */
function toolName(update: acp.ToolCallUpdate): string | null {
  const name = (update as { name?: unknown }).name
  return nonEmptyString(name)
}

/** Reads a fallback tool name from ACP `_meta` when `name` is absent. */
function readAgyMetaToolName(update: acp.ToolCallUpdate): string | null {
  const meta = record(update._meta)
  if (!meta) return null
  return (
    nonEmptyString(meta.toolName) ??
    nonEmptyString(record(meta.antigravity)?.toolName) ??
    nonEmptyString(record(meta.claudeCode)?.toolName)
  )
}

/** Reads explicit MCP server/tool identity from ACP `_meta` when present. */
function readAgyMetaMcpOrigin(update: acp.ToolCallUpdate): AgyMcpOrigin | null {
  const meta = record(update._meta)
  if (!meta) return null
  const mcp = record(meta.mcp)
  if (mcp) {
    const server = nonEmptyString(mcp.server) ?? nonEmptyString(mcp.serverName)
    const tool = nonEmptyString(mcp.tool) ?? nonEmptyString(mcp.toolName)
    if (server && tool) return { server, tool }
  }
  const server = nonEmptyString(meta.serverName) ?? nonEmptyString(meta.server)
  const tool = nonEmptyString(meta.toolName) ?? nonEmptyString(meta.tool)
  if (server && tool) return { server, tool }
  return null
}

function isLazyWrapperTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && LAZY_WRAPPER_TITLE.test(title.trim())
}

function titleMcpName(title: string | null | undefined): string | null {
  if (typeof title !== 'string') return null
  const match = TITLE_MCP_NAME.exec(title.trim())
  return match?.[1] ?? null
}

/** The names a server goes by in agy's calls: its own, and the one agy rewrites it to. */
function agyNamesOf(server: string): Set<string> {
  return new Set([server, server.replace(/[^A-Za-z0-9_]/g, '_')])
}

/**
 * Every server and tool an agy flat MCP tool name (`mcp_<server>_<tool>` or
 * `mcp__<server>__<tool>`) may stand for among the configured servers. Kettu's own server always
 * counts, for the tools it has.
 */
function flatCandidates(flatName: string, servers: readonly string[]): AgyMcpOrigin[] {
  const found = new Map<string, AgyMcpOrigin>()
  for (const server of new Set([SERVICE_NAME, ...servers])) {
    if (server === '') continue
    for (const name of agyNamesOf(server)) {
      for (const prefix of [`mcp_${name}_`, `mcp__${name}__`]) {
        if (!flatName.startsWith(prefix) || flatName.length === prefix.length) continue
        const tool = flatName.slice(prefix.length)
        if (server === SERVICE_NAME && !KETTU_TOOLS.has(tool)) continue
        found.set(`${server}\0${tool}`, { server, tool })
      }
    }
  }
  return [...found.values()]
}

function resolveFlat(flatName: string, servers: readonly string[]): AgyMcpIdentity | null {
  const found = flatCandidates(flatName, servers)
  return found.length === 1 ? { ...found[0]!, configured: true } : null
}

/** Resolves a server a call names apart from its tool, which agy may have rewritten. */
function resolveNamed(origin: AgyMcpOrigin, servers: readonly string[]): AgyMcpIdentity | null {
  const { server, tool } = origin
  const found = [...new Set([SERVICE_NAME, ...servers])].filter((one) =>
    agyNamesOf(one).has(server),
  )
  if (found.length > 1) return null
  return { server: found[0] ?? server, tool, configured: found.length === 1 }
}

/**
 * The one place that decides which MCP server an agy tool call belongs to, for its title, its
 * permission card and any lasting grant. A flat name counts only when it fits exactly one server
 * of `knownServers`, by its own name or the one agy rewrites it to; otherwise this is null. A
 * server the call names apart from its tool, but which is not configured, comes back with
 * `configured` false: it may be shown, and never granted.
 */
export function resolveAgyMcpIdentity(
  update: acp.ToolCallUpdate,
  knownServers: readonly string[] = [],
): AgyMcpIdentity | null {
  const origin = agyMcpOrigin(update)
  if (origin) {
    // Kettu's gateway takes a server's exact name, so only the gateway itself can be mistaken.
    if (origin.gateway === 'flat' && !resolveFlat(GATEWAY_NAME, knownServers)) return null
    if (!origin.gateway) return resolveNamed(origin, knownServers)
    return { server: origin.server, tool: origin.tool, configured: true }
  }
  const rawName = toolName(update) ?? readAgyMetaToolName(update)
  if (rawName !== null) {
    if (rawName === LAZY_MCP_TOOL) return null
    if (rawName.startsWith('mcp_')) return resolveFlat(rawName, knownServers)
    // `_meta` may give the tool's bare name beside its server.
    if (toolName(update) !== null) return null
  }
  const metaOrigin = readAgyMetaMcpOrigin(update)
  if (metaOrigin) return resolveNamed(metaOrigin, knownServers)
  const fromTitle = rawName === null ? titleMcpName(update.title) : null
  return fromTitle !== null ? resolveFlat(fromTitle, knownServers) : null
}

/**
 * The MCP tool a permission request hands the host for lasting grants. Null says an agy call has
 * no single configured server, so none is offered or applied, nor read from the call's title.
 */
export function permissionMcpTool(
  call: acp.ToolCallUpdate,
  identity: AgyMcpIdentity | null,
): { server: string; tool: string; rawInput?: unknown } | null {
  if (!identity?.configured) return null
  return {
    server: identity.server,
    tool: identity.tool,
    ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
  }
}

/** The MCP tool another ACP agent's call names, by its name or, without one, its title. */
export function titledMcpTool(
  call: acp.ToolCallUpdate,
  title: string | null | undefined,
): { server: string; tool: string; rawInput?: unknown } | undefined {
  const named = mcpCallOf(toolName(call) ?? '') ?? mcpCallOf(title ?? '')
  if (!named?.direct) return undefined
  return {
    server: named.server,
    tool: named.tool,
    ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
  }
}

/** The names of the MCP servers a session is opened with, and of those its folder declares. */
export function mcpServerNames(options: {
  mcpServers?: readonly McpServer[]
  projectServers?: readonly string[]
}): string[] {
  const given = (options.mcpServers ?? []).map((server) => server.name)
  return [...new Set([...given, ...(options.projectServers ?? [])])].filter(Boolean)
}

/** Whether a flat name may be Kettu's own tool. */
export function namesKettuTool(flatName: string): boolean {
  return flatName.startsWith(OWN_PREFIX) && KETTU_TOOLS.has(flatName.slice(OWN_PREFIX.length))
}

/**
 * Formats an agy MCP tool call into Kettu's canonical `mcp__<server>__<tool>` title when safe
 * (no whitespace and no `__` inside `server` that could alias another server), else `server: tool`.
 */
export function formatAgyMcpTitle(server: string, tool: string): string {
  if (!/\s/.test(server) && !/\s/.test(tool) && !server.includes('__')) {
    return `mcp__${server}__${tool}`
  }
  return `${server}: ${tool}`
}

/** 读取工具调用携带的参数对象（优先 `rawInput`，缺失时回退 agy 附加的 `args`）。 */
function toolInput(update: acp.ToolCallUpdate): Record<string, unknown> | null {
  return record(update.rawInput) ?? record((update as { args?: unknown }).args)
}

/** 读取经解包后的精确 MCP 来源；未经过解包（如旧版直调 `mcp_*`）时返回 null。 */
export function agyMcpOrigin(update: acp.ToolCallUpdate): AgyMcpOrigin | null {
  const origin = (update as { [AGY_MCP_ORIGIN]?: unknown })[AGY_MCP_ORIGIN]
  if (!origin || typeof origin !== 'object') return null
  const { server, tool, gateway } = origin as Partial<AgyMcpOrigin>
  if (typeof server !== 'string' || typeof tool !== 'string') return null
  return { server, tool, ...(gateway ? { gateway } : {}) }
}

/** 为工具调用更新附着精确 MCP 来源（使用 Symbol 键，不参与 JSON 序列化且随浅拷贝传播）。 */
export function withAgyMcpOrigin<T extends acp.ToolCallUpdate>(
  update: T,
  origin: AgyMcpOrigin | null,
): T {
  if (!origin) return update
  return { ...update, [AGY_MCP_ORIGIN]: origin }
}

/** 单个 MCP 服务器在 agy 会话下的自动放行名单。 */
export interface AgyServerAutoAllow {
  readonly always: ReadonlySet<string>
  readonly onAuto: ReadonlySet<string>
}

/** agy 会话按权限模式分层的 MCP 自动放行名单。 */
export interface AgyAutoAllow {
  /** 所有权限模式下均可直接放行的扁平工具名（兼容旧版直调 `mcp_<server>_<tool>`）。 */
  readonly always: ReadonlySet<string>
  /** 仅在 Auto 权限模式下自动放行的扁平工具名（兼容旧版直调）。 */
  readonly onAuto: ReadonlySet<string>
  /** 按 MCP 服务器名严格隔离的自动放行名单，杜绝第三方下划线服务器名伪造 Kettu 工具。 */
  readonly byServer: ReadonlyMap<string, AgyServerAutoAllow>
  /** 当前会话是否挂载了 Kettu 内置 MCP 服务（用于限定安全命令动态判定范围）。 */
  readonly hasKettu: boolean
}

/**
 * 收集 agy 会话挂载的 MCP 服务器的自动放行名单（分为全模式放行与仅 Auto 模式放行，并按 server 严格隔离）。
 */
export function agyAutoAllowed(servers: readonly McpServer[] | undefined): AgyAutoAllow {
  const always = new Set<string>()
  const onAuto = new Set<string>()
  const byServer = new Map<string, { always: Set<string>; onAuto: Set<string> }>()
  let hasKettu = false
  for (const server of servers ?? []) {
    if (
      server.type === 'stdio' &&
      server.name !== SERVICE_NAME &&
      !server.autoAllow?.length &&
      !server.autoModeAllow?.length
    ) {
      continue
    }
    if (server.name === SERVICE_NAME) hasKettu = true
    let bucket = byServer.get(server.name)
    if (!bucket) {
      bucket = { always: new Set<string>(), onAuto: new Set<string>() }
      byServer.set(server.name, bucket)
    }
    for (const tool of server.autoAllow ?? []) {
      always.add(`mcp_${server.name}_${tool}`)
      bucket.always.add(tool)
    }
    for (const tool of server.autoModeAllow ?? []) {
      onAuto.add(`mcp_${server.name}_${tool}`)
      bucket.onAuto.add(tool)
    }
  }
  return { always, onAuto, byServer, hasKettu }
}

/** 判断工具调用是否属于 Kettu 内置 MCP 服务（已解包时严格核验 server === 'kettu'）。 */
export function isAgyOwnKettuTool(update: acp.ToolCallUpdate): boolean {
  const origin = agyMcpOrigin(update)
  if (origin) return origin.server === SERVICE_NAME
  const name = toolName(update)
  return name !== null && name.startsWith(OWN_PREFIX)
}

/** 返回 Kettu 内置 MCP 工具名；第三方服务器或伪造名一律返回 null。 */
export function agyOwnKettuToolName(update: acp.ToolCallUpdate): string | null {
  const origin = agyMcpOrigin(update)
  if (origin) return origin.server === SERVICE_NAME ? origin.tool : null
  const name = toolName(update)
  return name !== null && name.startsWith(OWN_PREFIX) ? name.slice(OWN_PREFIX.length) : null
}

/** 判断工具调用是否命中全模式白名单（已解包时严格按 server 隔离匹配）。 */
export function isAgyMcpAlwaysAllowed(
  toolCall: acp.ToolCallUpdate,
  allowed: AgyAutoAllow | undefined,
): boolean {
  if (!allowed) return false
  const origin = agyMcpOrigin(toolCall)
  if (origin) {
    return allowed.byServer.get(origin.server)?.always.has(origin.tool) === true
  }
  const name = toolName(toolCall)
  return name !== null && allowed.always.has(name)
}

/** 判断工具调用是否命中 Auto 模式白名单（已解包时严格按 server 隔离匹配）。 */
export function isAgyMcpAutoAllowed(
  toolCall: acp.ToolCallUpdate,
  allowed: AgyAutoAllow | undefined,
): boolean {
  if (!allowed) return false
  const origin = agyMcpOrigin(toolCall)
  if (origin) {
    return allowed.byServer.get(origin.server)?.onAuto.has(origin.tool) === true
  }
  const name = toolName(toolCall)
  return name !== null && allowed.onAuto.has(name)
}

/** 判断当前会话白名单是否允许 Kettu 网关免确认查询工具说明。 */
export function allowsKettuGatewayLookup(allowed: AgyAutoAllow | undefined): boolean {
  if (!allowed) return false
  return (
    allowed.byServer.get(SERVICE_NAME)?.always.has(GUIDE_TOOL) === true ||
    allowed.always.has(`${OWN_PREFIX}${GUIDE_TOOL}`)
  )
}

/** 判断调用是否仅为 Kettu 网关的工具说明查询（不含 `arguments`，不执行任何实际操作）。 */
export function isAgyGatewayDescribeOnly(toolCall: acp.ToolCallUpdate): boolean {
  if (agyOwnKettuToolName(toolCall) !== GATEWAY_TOOL) return false
  const input = toolInput(toolCall)
  return nonEmptyString(input?.tool) !== null && input?.arguments == null
}

/** 解析 `call_mcp_tool` 内层参数对象；省略或 null 视为 `{}`，兼容 JSON 对象字符串。 */
function parseLazyArguments(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return {}
  const obj = record(value)
  if (obj) return obj
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return {}
    try {
      return record(JSON.parse(trimmed))
    } catch {
      return null
    }
  }
  return null
}

/** 同回合内已识别或解包的 MCP 工具调用元数据，防止后续省略 `name`/`rawInput` 的更新帧丢失身份。 */
interface RememberedMcpCall {
  readonly name: string
  readonly title: string
  readonly origin: AgyMcpOrigin | null
}

const unwrappedCalls = new WeakMap<TurnScope, Map<string, RememberedMcpCall>>()

function rememberUnwrapped(scope: TurnScope, toolCallId: string, info: RememberedMcpCall): void {
  let calls = unwrappedCalls.get(scope)
  if (!calls) {
    calls = new Map()
    unwrappedCalls.set(scope, calls)
  }
  calls.set(toolCallId, info)
}

/** 解析对象或 JSON 对象字符串，用于兼容 `call_kettu_tool.arguments` 字符串载荷。 */
function parseObjectArgument(value: unknown): Record<string, unknown> | null {
  const obj = record(value)
  if (obj) return obj
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      return record(JSON.parse(trimmed))
    } catch {
      return null
    }
  }
  return null
}

/** 判断续帧标题是否缺失或仍为未解包的包装壳占位标题。 */
function isWrapperOrEmptyTitle(title: string | null | undefined): boolean {
  if (!title) return true
  const trimmed = title.trim()
  const lower = trimmed.toLowerCase()
  return (
    trimmed === '' ||
    lower === LAZY_MCP_TOOL ||
    lower === `run ${LAZY_MCP_TOOL}` ||
    lower === GATEWAY_NAME ||
    lower === `run ${GATEWAY_NAME}`
  )
}

function restoreRemembered<T extends acp.ToolCallUpdate>(
  update: T,
  remembered: RememberedMcpCall,
): T {
  return withAgyMcpOrigin(
    {
      ...update,
      name: remembered.name,
      ...(isWrapperOrEmptyTitle(update.title) ? { title: remembered.title } : {}),
    },
    remembered.origin,
  )
}

/**
 * 将 Kettu 网关调用（`mcp_kettu_call_kettu_tool`）解包为实际执行的目标工具：
 * - 严格要求来源是真正的 Kettu 网关，绝不允许第三方服务器伪造进入；
 * - 若网关参数指定了第三方 `server`（非 `kettu`），按第三方 server 精确标记来源并隔离权限；
 * - 省略 `arguments` 时视为仅查询工具说明，保持网关调用原样。
 */
export function throughGateway<T extends acp.ToolCallUpdate>(update: T): T {
  if (agyOwnKettuToolName(update) !== GATEWAY_TOOL) return update
  const input = toolInput(update)
  const tool = nonEmptyString(input?.tool)
  if (input?.arguments == null) return update
  const args = parseObjectArgument(input.arguments)
  if (!tool || !args) return update
  const explicitServer = nonEmptyString(input?.server)
  const server = explicitServer ?? SERVICE_NAME
  const name = `mcp_${server}_${tool}`
  const summary = input?.toolSummary
  const rawInput =
    typeof summary === 'string' && !('toolSummary' in args)
      ? { ...args, toolSummary: summary }
      : args
  return withAgyMcpOrigin(
    {
      ...update,
      name,
      title: `Run ${name}`,
      rawInput,
      ...('args' in update ? { args: rawInput } : {}),
    },
    { server, tool, gateway: agyMcpOrigin(update) ? 'named' : 'flat' },
  )
}

/**
 * 解包 agy 1.5.26+ 的懒加载 MCP 包装层 `call_mcp_tool`（兼容 `ServerName`/`serverName`、
 * `ToolName`/`toolName`、`Arguments`/`arguments`），映射为 `mcp_<server>_<tool>` 并附着精确
 * server 来源后再级联执行 `throughGateway()`，从而完整支持单层与双层（`call_mcp_tool` ->
 * `call_kettu_tool`）调用；同时在提供 `scope` 时记忆已识别调用，防止后续省略 `name`/`rawInput` 的更新回退。
 */
function unwrapLazyWrapper<T extends acp.ToolCallUpdate>(update: T, scope?: TurnScope): T | null {
  const input = toolInput(update)
  const server =
    nonEmptyString(input?.ServerName) ??
    nonEmptyString(input?.serverName) ??
    nonEmptyString(input?.server_name)
  const tool =
    nonEmptyString(input?.ToolName) ??
    nonEmptyString(input?.toolName) ??
    nonEmptyString(input?.tool_name)
  if (!input || !server || !tool) return null
  const rawArgs = 'Arguments' in input ? input.Arguments : input.arguments
  const args = parseLazyArguments(rawArgs)
  if (!args) return null
  const name = `mcp_${server}_${tool}`
  const summary = input.toolSummary
  const rawInput =
    typeof summary === 'string' && !('toolSummary' in args)
      ? { ...args, toolSummary: summary }
      : args
  const unwrapped = withAgyMcpOrigin(
    {
      ...update,
      name,
      title: `Run ${name}`,
      rawInput,
      ...('args' in update ? { args: rawInput } : {}),
    },
    { server, tool },
  )
  const resolved = throughGateway(unwrapped)
  const resolvedName = toolName(resolved)
  const resolvedOrigin = agyMcpOrigin(resolved)
  if (scope && resolvedName && resolvedOrigin) {
    rememberUnwrapped(scope, update.toolCallId, {
      name: resolvedName,
      title: resolved.title ?? `Run ${resolvedName}`,
      origin: resolvedOrigin,
    })
  }
  return resolved
}

export function unwrapAgyMcpTool<T extends acp.ToolCallUpdate>(update: T, scope?: TurnScope): T {
  const currentName = toolName(update)
  if (currentName === null) {
    if (isLazyWrapperTitle(update.title)) {
      const unwrapped = unwrapLazyWrapper(update, scope)
      if (unwrapped) return unwrapped
    }
    const remembered = scope ? unwrappedCalls.get(scope)?.get(update.toolCallId) : undefined
    if (remembered) return restoreRemembered(update, remembered)
    const fallbackName = readAgyMetaToolName(update) ?? titleMcpName(update.title)
    // Remembering an origin makes later updates trust it, which a claim to be Kettu's must not gain.
    const claimed = readAgyMetaMcpOrigin(update)
    const metaOrigin = claimed?.server === SERVICE_NAME ? null : claimed
    if (scope && !unwrappedCalls.get(scope)?.has(update.toolCallId)) {
      if (fallbackName && fallbackName.startsWith('mcp_')) {
        rememberUnwrapped(scope, update.toolCallId, {
          name: fallbackName,
          title: update.title ?? `Run ${fallbackName}`,
          origin: metaOrigin,
        })
      } else if (metaOrigin) {
        const synthesized = `mcp_${metaOrigin.server}_${metaOrigin.tool}`
        rememberUnwrapped(scope, update.toolCallId, {
          name: synthesized,
          title: update.title ?? `Run ${synthesized}`,
          origin: metaOrigin,
        })
      }
    }
    return update
  }
  if (currentName === LAZY_MCP_TOOL) {
    const unwrapped = unwrapLazyWrapper(update, scope)
    if (unwrapped) return unwrapped
    const remembered = scope ? unwrappedCalls.get(scope)?.get(update.toolCallId) : undefined
    if (remembered) return restoreRemembered(update, remembered)
    return update
  }

  const resolved = throughGateway(update)
  const resolvedOrigin = agyMcpOrigin(resolved)
  if (resolved !== update && scope && resolvedOrigin) {
    const resolvedName = toolName(resolved)
    if (resolvedName) {
      rememberUnwrapped(scope, update.toolCallId, {
        name: resolvedName,
        title: resolved.title ?? `Run ${resolvedName}`,
        origin: resolvedOrigin,
      })
    }
    return resolved
  }
  if (currentName === GATEWAY_NAME && scope) {
    const remembered = unwrappedCalls.get(scope)?.get(update.toolCallId)
    if (remembered && !toolInput(update)) return restoreRemembered(update, remembered)
  }
  if (
    currentName.startsWith('mcp_') &&
    scope &&
    !unwrappedCalls.get(scope)?.has(update.toolCallId)
  ) {
    rememberUnwrapped(scope, update.toolCallId, {
      name: currentName,
      title: update.title ?? `Run ${currentName}`,
      origin: agyMcpOrigin(update),
    })
  }
  return resolved
}

/** 判断 terminal_run 在 Auto 模式下运行的命令是否属于可回滚的安全命令。 */
function isSafeTerminalRun(toolCall: acp.ToolCallUpdate, shell: Shell): boolean {
  const command = toolInput(toolCall)?.command
  return typeof command === 'string' && command.trim() !== '' && !unsafeCommand(command, shell)
}

/**
 * 判断 agy 的 MCP 工具调用是否可直接回复 allow_once：
 * - 命中全模式白名单或仅查询 Kettu 网关工具说明时直接放行；
 * - 处于 Auto 权限模式时，额外放行可回滚的 Kettu 内置工具与通过安全检查的 terminal_run；
 * - 不可逆操作（删除、危险命令、桌面操控、第三方外部 MCP 等）返回 null 交由用户确认。
 */
export function agyAllowOnce(
  toolCall: acp.ToolCallUpdate,
  options: readonly acp.PermissionOption[],
  allowed: AgyAutoAllow | undefined,
  autoMode = false,
  shell: Shell = process.platform === 'win32' ? 'powershell' : 'posix',
): string | null {
  const name = toolName(toolCall)
  if (name === null || !allowed) return null
  const lookup = isAgyGatewayDescribeOnly(toolCall) && allowsKettuGatewayLookup(allowed)
  const ownTool = agyOwnKettuToolName(toolCall)
  const allow =
    lookup ||
    isAgyMcpAlwaysAllowed(toolCall, allowed) ||
    (autoMode &&
      (isAgyMcpAutoAllowed(toolCall, allowed) ||
        (ownTool === 'terminal_run' &&
          name === TERMINAL_RUN_NAME &&
          allowed.hasKettu &&
          isSafeTerminalRun(toolCall, shell))))
  if (!allow) return null
  return options.find((option) => option.kind === 'allow_once')?.optionId ?? null
}

/**
 * What a finished command printed, the line that says how it ended, and its exit code, null for
 * one a signal ended; null for a result of another shape.
 */
function commandResult(
  text: string,
): { output: string; ending: string; exitCode: number | null } | null {
  const match = RESULT.exec(toLf(text))
  if (!match) return null
  const rest = toLf(text).slice(match[0].length)
  const output = rest.startsWith(OUTPUT)
    ? rest.slice(OUTPUT.length)
    : rest === NO_OUTPUT
      ? ''
      : null
  if (output === null) return null
  return {
    output: output.replace(/\n+$/, ''),
    ending: match[1]!,
    exitCode: match[2] === undefined ? null : Number(match[2]),
  }
}

/** The text of a command call's result, when it carries one. */
function resultText(update: acp.ToolCallUpdate): string | null {
  const block = update.content?.length === 1 ? update.content[0] : undefined
  return block?.type === 'content' && block.content.type === 'text' ? block.content.text : null
}

/** The line that says how a finished command of agy's ended, such as its exit code; null for none. */
export function commandEnding(update: acp.ToolCallUpdate): string | null {
  const text = resultText(update)
  return text === null ? null : (commandResult(text)?.ending ?? null)
}

/** A command's call: its command line with what it says it does, and what it printed. */
function command(update: acp.ToolCallUpdate, line: string, summary: unknown): acp.ToolCallUpdate {
  const shaped: acp.ToolCallUpdate = {
    ...update,
    rawInput:
      typeof summary === 'string' ? { command: line, description: summary } : { command: line },
  }
  const text = resultText(update)
  const result = text === null ? null : commandResult(text)
  if (!result) return shaped
  shaped.content = result.output
    ? [{ type: 'content', content: { type: 'text', text: fenced(result.output) } }]
    : []
  // agy reports a command that exited non-zero as completed; Claude Code and Codex fail it.
  if (update.status === 'completed' && result.exitCode !== 0) shaped.status = 'failed'
  return shaped
}

/** 从 MCP 工具完成帧的 `rawOutput` 提取纯文本，兜底 `content` 被省略的场景。 */
function mcpRawOutputText(raw: unknown): string | null {
  if (typeof raw === 'string') return raw.trim() !== '' ? raw : null
  const obj = record(raw)
  if (!obj) return null
  if (Array.isArray(obj.content)) {
    const parts: string[] = []
    for (const item of obj.content) {
      const entry = record(item)
      if (!entry) continue
      if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push(entry.text)
      } else if (entry.type === 'content') {
        const inner = record(entry.content)
        if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text)
      }
    }
    const joined = parts.join('\n').trim()
    if (joined !== '') return joined
  }
  for (const key of ['output', 'result', 'text', 'message'] as const) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  const structured = record(obj.structuredContent)
  if (structured) {
    try {
      const serialized = JSON.stringify(structured)
      if (serialized && serialized !== '{}') return serialized
    } catch {
      // 忽略无法序列化的结构化负载。
    }
  }
  return null
}

/** Whether a read update targets at least one media file that Kettu's tool card renders directly. */
function readsMediaFile(
  update: acp.ToolCallUpdate,
  input: Record<string, unknown> | null,
): boolean {
  if (update.locations != null) {
    return update.locations.some((location) => mediaKindOfName(location.path) !== null)
  }
  return typeof input?.Path === 'string' && mediaKindOfName(input.Path) !== null
}

/**
 * An agy tool call in the shape the mapper reads every agent's. `hasContent` says the call keeps
 * content from earlier updates, which its raw output must not replace.
 */
export function fromAgy<T extends acp.ToolCallUpdate>(
  update: T,
  knownServers?: readonly string[],
  hasContent = false,
): T {
  const origin = agyMcpOrigin(update)
  const rawName = toolName(update) ?? readAgyMetaToolName(update)
  const mcp = resolveAgyMcpIdentity(update, knownServers)
  const isMcp =
    origin !== null ||
    mcp !== null ||
    rawName === LAZY_MCP_TOOL ||
    rawName?.startsWith('mcp_') === true ||
    (rawName === null && (isLazyWrapperTitle(update.title) || titleMcpName(update.title) !== null))
  const input = record(update.rawInput)
  if (!isMcp && origin === null && typeof input?.CommandLine === 'string') {
    return command(update, input.CommandLine, input.toolSummary) as T
  }
  if (
    !isMcp &&
    origin === null &&
    update.status !== 'failed' &&
    (update.kind === 'read' || toolName(update) === 'read_file') &&
    readsMediaFile(update, input)
  ) {
    const text = resultText(update)
    if (text !== null && isBinaryMediaPlaceholder(text)) {
      return { ...update, content: [] }
    }
  }
  // An ask is titled by its first question, as Claude Code's is, not "Run ask_question".
  if (toolName(update) === 'ask_question' && Array.isArray(input?.questions)) {
    const first = record(input.questions[0])?.question
    if (typeof first === 'string' && first !== '') return { ...update, title: first }
  }
  if (rawName !== null && MCP_RESOURCE_TOOLS.has(rawName) && update.kind === 'execute') {
    return { ...update, kind: 'other' }
  }
  if (isMcp) {
    let next: T = update
    // `mcp_kettu_evil_foo` may be `foo` of a server `kettu_evil`: only an unwrapped origin or a tool
    // Kettu has makes a call Kettu's.
    if (
      mcp !== null &&
      (origin !== null || mcp.server !== SERVICE_NAME || KETTU_TOOLS.has(mcp.tool))
    ) {
      const canonical = formatAgyMcpTitle(mcp.server, mcp.tool)
      if (next.title !== canonical) next = { ...next, title: canonical }
    } else {
      const flatName = rawName ?? titleMcpName(next.title)
      if (
        flatName?.startsWith('mcp_') &&
        (isWrapperOrEmptyTitle(next.title) ||
          mcpCallOf(next.title ?? '') !== null ||
          next.title?.trim().toLowerCase() === `run ${flatName.toLowerCase()}`)
      ) {
        // `mcp__a__b` reads as tool `b` of a server `a`, which is not known here.
        next = { ...next, title: flatName.replace(/^mcp__/, '') }
      }
    }
    // MCP tool calls are never shell commands; avoid terminal icons and `Run {}` command cards.
    if (next.kind === 'execute') {
      next = { ...next, kind: 'other' }
    }
    if (
      (next.status === 'completed' || next.status === 'failed') &&
      !hasContent &&
      (!next.content || next.content.length === 0) &&
      next.rawOutput != null
    ) {
      const text = mcpRawOutputText(next.rawOutput)
      if (text !== null) {
        next = {
          ...next,
          content: [{ type: 'content', content: { type: 'text', text } }],
        }
      }
    }
    return next
  }
  return update
}

/**
 * agy's `edit_file` request with the whole file in place of the snippet it names: agy's request
 * carries its `Target` and `Replacement` as the diff, which shows with wrong line numbers and a
 * changed last line, while the finished call carries the whole file's. `read` gives the file's
 * text; a file that cannot be read, or has the target not exactly once, leaves the snippet.
 */
export async function inWholeFile<T extends acp.ToolCallUpdate>(
  update: T,
  read: (path: string) => Promise<string | null>,
): Promise<T> {
  if (toolName(update) !== 'edit_file') return update
  const input = record(update.rawInput)
  const { Path: file, Target: target, Replacement: replacement } = input ?? {}
  if (typeof file !== 'string' || typeof target !== 'string' || typeof replacement !== 'string') {
    return update
  }
  if (target === '') return update
  const text = await read(file)
  if (text === null) return update
  const at = text.indexOf(target)
  if (at < 0 || text.indexOf(target, at + 1) >= 0) return update
  const edited = text.slice(0, at) + replacement + text.slice(at + target.length)
  // Normalize large whole-file edits into structured hunks with real 1-based line numbers so
  // permission cards and stored entries never carry multi-megabyte unchanged file bodies.
  const oldEol = encodeOldEol(text)
  const diff = compactDiffItem(
    {
      type: 'diff',
      path: file,
      oldText: crlfToLf(text),
      newText: crlfToLf(edited),
      ...(oldEol ? { oldEol } : {}),
    },
    { toolKind: update.kind ?? undefined },
  )
  return { ...update, content: [diff as acp.ToolCallContent] }
}

/** Calls on agy's own files that show no row, per turn, for their updates that name no file. */
const ownFileCalls = new WeakMap<TurnScope, Set<string>>()

/** Calls of agy's `update_steps` tool suppressed as rows, per turn, for follow-up updates. */
const stepCalls = new WeakMap<TurnScope, Set<string>>()

/** Maps agy's `update_steps` step statuses into ACP's standard plan entry statuses. */
function mapAgyStepStatus(status: unknown): acp.PlanEntryStatus {
  switch (status) {
    case 'done':
    case 'completed':
    case 'skipped':
      return 'completed'
    case 'in_progress':
      return 'in_progress'
    case 'pending':
    case 'failed':
    default:
      return 'pending'
  }
}

/**
 * Extracts standard ACP plan entries from an agy `update_steps` tool call payload.
 * Returns null when the input is missing, empty, or contains no valid titled steps.
 */
export function extractAgyPlanEntries(input: unknown): acp.PlanEntry[] | null {
  const fields = record(input)
  if (!fields || !Array.isArray(fields.steps) || fields.steps.length === 0) return null
  const entries: acp.PlanEntry[] = []
  for (const item of fields.steps) {
    const step = record(item)
    if (!step) continue
    const rawTitle =
      typeof step.title === 'string'
        ? step.title
        : typeof step.content === 'string'
          ? step.content
          : ''
    const content = rawTitle.replace(/\s+/g, ' ').trim()
    if (content === '') continue
    entries.push({
      content,
      priority: 'medium',
      status: mapAgyStepStatus(step.status),
    })
  }
  return entries.length > 0 ? entries : null
}

/** Whether a tool call update belongs to agy's built-in `update_steps` tool. */
function isUpdateStepsCall(update: acp.ToolCallUpdate): boolean {
  return toolName(update) === 'update_steps' || update.title === 'Run update_steps'
}

/**
 * Translates agy's `update_steps` tool calls into ACP `plan` updates so the top-bar `PlanChip`
 * displays step progress instead of stacking plain tool rows. Returns:
 * - an `acp.Plan` payload when valid steps should update the session plan,
 * - `'suppress'` when the call is a known `update_steps` update with no new valid steps, or
 * - `null` when the update is not an `update_steps` call.
 */
export function agyPlanUpdate(
  update: acp.ToolCallUpdate,
  ctx: MapperContext,
): acp.Plan | 'suppress' | null {
  let tracked = stepCalls.get(ctx.scope)
  const known = tracked?.has(update.toolCallId) === true
  if (!known && !isUpdateStepsCall(update)) return null
  if (!known) {
    if (!tracked) {
      tracked = new Set()
      stepCalls.set(ctx.scope, tracked)
    }
    tracked.add(update.toolCallId)
  }
  const entries = extractAgyPlanEntries(update.rawInput)
  if (!entries) return 'suppress'
  return { entries }
}

/**
 * Whether a call works only on files agy keeps for itself, which are agy's, not the project's: it
 * shows no row and changes nothing in the project. A call whose row the thread has keeps it.
 */
export function onAgyOwnFiles(update: acp.ToolCallUpdate, ctx: MapperContext): boolean {
  if (findActiveToolEntryId(ctx, update.toolCallId) !== null) return false
  let calls = ownFileCalls.get(ctx.scope)
  if (calls?.has(update.toolCallId)) return true
  const paths = (update.locations ?? []).map((location) => location.path.replace(/\\/g, '/'))
  if (paths.length === 0 || !paths.every((path) => OWN_FOLDER.test(path))) return false
  if (!calls) {
    calls = new Set()
    ownFileCalls.set(ctx.scope, calls)
  }
  calls.add(update.toolCallId)
  return true
}
