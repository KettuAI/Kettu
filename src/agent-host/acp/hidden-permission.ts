// 隐藏收集会话（侧聊 fork/hidden、后台标题/摘要等通过 `collect()` 驱动的会话）的只读权限判定策略。
//
// 隐藏会话没有交互审批卡片：
// - 安全只读工具（文件读取/搜索、纯思考、安全网页查证）静默返回 `allow_once`（绝不选 `allow_always`）；
// - 写/修改/删除/执行/MCP/敏感读取/危险 URL/未知工具返回 `reject_once`，仅拒绝单次工具调用而不返回
//   `cancelled` 取消整个 Turn，使模型得以继续自然作答。

import os from 'node:os'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import {
  canonicalizePathSync,
  isSensitiveReadPath,
  normalizePath,
  type AgyAskRule,
} from './agy-auto-policy'
import { agyMcpOrigin } from './agy-tools'

/** 兼容 ACP v1 与 v2 的权限请求工具调用最小视图。 */
export interface HiddenPermissionToolCall {
  readonly kind?: string | null
  readonly locations?: readonly { readonly path?: string | null }[] | null
  readonly rawInput?: unknown
  readonly name?: unknown
  readonly args?: unknown
}

/** 兼容 ACP v1 与 v2 的权限选项最小视图。 */
export interface HiddenPermissionOption {
  readonly optionId: string
  readonly kind: string
}

/** 评估隐藏会话权限请求所需的上下文。 */
export interface HiddenPermissionContext {
  readonly cwd: string | null
  readonly agy: boolean
  readonly platform?: Platform
  readonly homeDir?: string
  /** agy 用户 settings.json 中显式配置的 permissions.ask 规则（命中时绝不静默放行）。 */
  readonly userAskRules?: readonly AgyAskRule[]
}

/** 隐藏会话权限判定结果及对应的 ACP 协议响应体。 */
export interface HiddenPermissionResolution {
  readonly decision: 'allow_once' | 'reject_once' | 'cancelled'
  readonly response:
    { outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }
}

/** 明确具有写/改/删/执行/状态切换语义的 ACP ToolKind（命中即拒）。 */
const NON_READONLY_KINDS = new Set(['edit', 'delete', 'move', 'execute', 'switch_mode'])

/** agy 安全文件读取与搜索工具名。 */
const AGY_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
])

/** agy 网页只读查证工具名。 */
const AGY_WEB_READ_TOOLS = new Set(['search_web', 'read_url', 'read_url_content'])

/** 明确非只读或带交互/副作用的 agy 内置工具名（防止 kind 误标时绕过）。 */
const FORBIDDEN_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'remove_file',
  'run_command',
  'call_mcp_tool',
  'call_kettu_tool',
  'ask_question',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'manage_task',
  'schedule',
  'send_message',
  'swarm',
  'run_workflow',
])

/** 禁止静默抓取的云元数据主机。 */
const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
])

/** 文件类工具常见路径参数键。 */
const PATH_INPUT_KEYS = [
  'Path',
  'TargetFile',
  'AbsolutePath',
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
  'path',
  'file_path',
  'filePath',
  'directory',
  'dir',
] as const

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toolName(toolCall: HiddenPermissionToolCall): string | null {
  return typeof toolCall.name === 'string' && toolCall.name !== '' ? toolCall.name : null
}

function toolInput(toolCall: HiddenPermissionToolCall): Record<string, unknown> | null {
  return record(toolCall.rawInput) ?? record(toolCall.args)
}

function isMcpCall(
  toolCall: HiddenPermissionToolCall,
  name: string | null,
  input: Record<string, unknown> | null,
): boolean {
  if (agyMcpOrigin(toolCall as acp.ToolCallUpdate) !== null) return true
  if (
    name !== null &&
    (name === 'call_mcp_tool' || name === 'call_kettu_tool' || name.startsWith('mcp_'))
  ) {
    return true
  }
  if (
    input !== null &&
    (typeof input.ServerName === 'string' || typeof input.serverName === 'string') &&
    (typeof input.ToolName === 'string' || typeof input.toolName === 'string')
  ) {
    return true
  }
  return false
}

function hasMutationOrCommandInput(input: Record<string, unknown> | null): boolean {
  if (!input) return false
  if (typeof input.CommandLine === 'string') return true
  if (
    ('Target' in input && 'Replacement' in input) ||
    ('TargetContent' in input && 'ReplacementContent' in input) ||
    typeof input.CodeContent === 'string' ||
    input.Overwrite === true
  ) {
    return true
  }
  return false
}

function extractPaths(
  toolCall: HiddenPermissionToolCall,
  input: Record<string, unknown> | null,
): string[] {
  const paths = new Set<string>()
  for (const loc of toolCall.locations ?? []) {
    if (typeof loc.path === 'string' && loc.path.trim() !== '') paths.add(loc.path)
  }
  if (input) {
    for (const key of PATH_INPUT_KEYS) {
      const value = input[key]
      if (typeof value === 'string' && value.trim() !== '') paths.add(value)
    }
    if (Array.isArray(input.paths)) {
      for (const item of input.paths) {
        if (typeof item === 'string' && item.trim() !== '') paths.add(item)
      }
    }
  }
  return [...paths]
}

function compareKey(normalized: string, platform: Platform): string {
  return platform === 'linux' ? normalized : normalized.toLowerCase()
}

function isInsideDir(normalizedPath: string, normalizedDir: string, platform: Platform): boolean {
  const target = compareKey(normalizedPath, platform)
  const dir = compareKey(normalizedDir, platform)
  if (target === dir) return true
  const prefix = dir.endsWith('/') ? dir : `${dir}/`
  return target.startsWith(prefix)
}

function matchesPathAskRule(
  filePath: string,
  target: string,
  cwd: string | null,
  platform: Platform,
  homeDir: string,
): boolean {
  if (target === '*') return true
  const normFile = normalizePath(filePath, cwd, platform, homeDir)
  const normTarget = normalizePath(target, cwd, platform, homeDir)
  if (isInsideDir(normFile, normTarget, platform)) return true
  const canonicalFile = canonicalizePathSync(filePath, cwd, platform, homeDir)
  const canonicalTarget = canonicalizePathSync(target, cwd, platform, homeDir)
  if (canonicalFile !== null && canonicalTarget !== null) {
    return isInsideDir(canonicalFile, canonicalTarget, platform)
  }
  return false
}

function matchesUrlAskRule(rawUrl: string, target: string): boolean {
  if (target === '*') return true
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    const pattern = target.toLowerCase()
    return host === pattern || host.endsWith(`.${pattern}`)
  } catch {
    return false
  }
}

function isSafeWebRead(
  name: string | null,
  input: Record<string, unknown> | null,
  ctx: HiddenPermissionContext,
): boolean {
  const hasUrlKey = input !== null && ('Url' in input || 'url' in input || 'uri' in input)
  if (name === 'search_web' && !hasUrlKey) return true
  const rawUrl =
    typeof input?.Url === 'string'
      ? input.Url
      : typeof input?.url === 'string'
        ? input.url
        : typeof input?.uri === 'string'
          ? input.uri
          : null
  if (rawUrl === null) {
    // 明确携带了 URL 字段但不是字符串时保守拒绝；无 URL 字段的纯查询放行。
    return !hasUrlKey
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (CLOUD_METADATA_HOSTS.has(parsed.hostname.toLowerCase())) return false
  } catch {
    return false
  }
  if (ctx.agy && ctx.userAskRules && ctx.userAskRules.length > 0) {
    const blockedByUser = ctx.userAskRules.some(
      (rule) =>
        (rule.action === 'read_url' || rule.action === 'execute_url') &&
        matchesUrlAskRule(rawUrl, rule.target),
    )
    if (blockedByUser) return false
  }
  return true
}

/**
 * 判断隐藏收集会话中的单次工具调用是否符合安全只读策略（默认 fail-closed）。
 */
export function isSafeHiddenReadOnlyTool(
  toolCall: HiddenPermissionToolCall | null | undefined,
  ctx: HiddenPermissionContext,
): boolean {
  if (!toolCall) return false

  const kind = typeof toolCall.kind === 'string' ? toolCall.kind : null
  if (kind !== null && NON_READONLY_KINDS.has(kind)) return false

  const name = toolName(toolCall)
  const input = toolInput(toolCall)

  if (name !== null && FORBIDDEN_TOOL_NAMES.has(name)) return false
  if (isMcpCall(toolCall, name, input)) return false
  if (hasMutationOrCommandInput(input)) return false

  if (kind === 'think') return true

  const isWebRead = kind === 'fetch' || (ctx.agy && name !== null && AGY_WEB_READ_TOOLS.has(name))
  if (isWebRead) {
    return isSafeWebRead(name, input, ctx)
  }

  const isFileReadOrSearch =
    kind === 'read' || kind === 'search' || (ctx.agy && name !== null && AGY_READ_TOOLS.has(name))
  if (!isFileReadOrSearch) return false

  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const paths = extractPaths(toolCall, input)
  for (const p of paths) {
    const canonical = canonicalizePathSync(p, ctx.cwd, platform, home)
    if (canonical === null) return false
    if (isSensitiveReadPath(p, ctx.cwd, platform, home)) return false
  }
  if (ctx.agy && ctx.userAskRules && ctx.userAskRules.length > 0) {
    const blockedByUser = paths.some((p) =>
      ctx.userAskRules!.some(
        (rule) =>
          rule.action === 'read_file' &&
          matchesPathAskRule(p, rule.target, ctx.cwd, platform, home),
      ),
    )
    if (blockedByUser) return false
  }
  return true
}

/**
 * 为隐藏收集会话（侧聊 / collectors）决策权限请求响应：
 * - 安全只读工具优先选择 `allow_once`（绝不选 `allow_always`）；
 * - 非只读/执行/危险/敏感/未知工具选择 `reject_once` 拒绝单次调用而不中止整轮 Turn；
 * - 仅当协议选项完全缺失 `reject_once` 时才回退 `cancelled`。
 */
export function resolveHiddenPermission(
  toolCall: HiddenPermissionToolCall | null | undefined,
  options: readonly HiddenPermissionOption[],
  ctx: HiddenPermissionContext,
): HiddenPermissionResolution {
  if (isSafeHiddenReadOnlyTool(toolCall, ctx)) {
    const allowOnce = options.find((option) => option.kind === 'allow_once')
    if (allowOnce) {
      return {
        decision: 'allow_once',
        response: { outcome: { outcome: 'selected', optionId: allowOnce.optionId } },
      }
    }
  }
  const rejectOnce = options.find((option) => option.kind === 'reject_once')
  if (rejectOnce) {
    return {
      decision: 'reject_once',
      response: { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } },
    }
  }
  return {
    decision: 'cancelled',
    response: { outcome: { outcome: 'cancelled' } },
  }
}

/**
 * Returns a concise, safe identifier for a denied tool call in a hidden session without leaking
 * file paths, command lines, or raw tool arguments.
 */
export function describeHiddenDeniedTool(
  toolCall: HiddenPermissionToolCall | null | undefined,
  fallback?: string | null,
): string | null {
  const name = toolCall ? toolName(toolCall) : null
  if (name) return name
  const kind =
    typeof toolCall?.kind === 'string' && toolCall.kind.trim() !== '' ? toolCall.kind.trim() : null
  if (kind) return kind
  const alt = typeof fallback === 'string' && fallback.trim() !== '' ? fallback.trim() : null
  return alt
}

/**
 * Builds a one-shot plain-text recovery prompt for hidden ACP sessions whose harness aborts the
 * active turn with an empty `end_turn` right after receiving `reject_once`.
 */
export function hiddenPermissionRecoveryPrompt(deniedTools: readonly string[]): string {
  const unique = [...new Set(deniedTools.map((name) => name.trim()).filter((name) => name !== ''))]
  const subject =
    unique.length > 0
      ? `Your previous tool request (${unique.join(', ')}) was`
      : 'Your previous tool request was'
  return (
    `${subject} denied because this hidden side conversation is read-only and cannot run shell ` +
    'commands, call MCP/external tools, or modify state. Do not call any tools on this turn. ' +
    'Reply directly in plain text to the side question using only the conversation history and ' +
    'your own knowledge; if answering requires running commands, fetching external resources, ' +
    'or making changes, briefly state that limitation and suggest asking in the main conversation.'
  )
}
