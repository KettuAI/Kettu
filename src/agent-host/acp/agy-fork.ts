// Antigravity (agy) 会话分叉能力与 CLI 版本探测工具：
// 1. agy 1.5.23 起在 ACP `initialize` 声明 `sessionCapabilities.fork` 并实现原生 `session/fork`；
// 2. 兼容未来上游在 ACP v1/v2 `sessionCapabilities.fork` 或 `_meta.antigravity` 开放原生消息点分叉；
// 3. 识别旧版 CLI 或上游拒绝 `session/fork` 的方法不存在错误以便优雅降级提示。

import { compareVersions } from '../versions'
import { formatRpcErrorMessage } from './rpc-error'

/** Antigravity CLI 引入标准 ACP `session/fork` 支持的最低版本。 */
export const AGY_FORK_MIN_VERSION = '1.5.23'

/** Minimum Antigravity CLI version supporting per-turn `session/fork` via `_meta.jetbrains.air.fork`. */
export const AGY_FORK_AT_MESSAGE_MIN_VERSION = '1.5.28'

/** JSON-RPC 方法未找到错误码（旧版或未实现 `session/fork` 的上游返回值）。 */
export const METHOD_NOT_FOUND_CODE = -32601

/** JSON-RPC invalid params code returned by agy when a fork point messageId is unknown or malformed. */
export const INVALID_PARAMS_CODE = -32602

const UNSUPPORTED_FORK_TEXT =
  /\bmethod not found\b|\bsession\/fork\b.*(?:not supported|unsupported|unknown|not implemented)/i

const SUBAGENT_FORK_UNSUPPORTED_TEXT =
  /\bfork(?:ing)?\b[^.\n]*\b(?:not supported|unsupported|cannot|disallowed)\b[^.\n]*\bsub-?agents?\b|\bsub-?agents?\b[^.\n]*\bfork(?:ing)?\b[^.\n]*\b(?:not supported|unsupported|cannot|disallowed)\b/i

const INVALID_FORK_POINT_TEXT = /\bfork point\b|\bfork step\b|\bmessage(?:Id)?\b.*\bnot found\b/i

/** 判断指定 Antigravity CLI 版本是否已知具备原生 ACP `session/fork` 能力。 */
export function agyVersionSupportsFork(version: string | null | undefined): boolean {
  if (!version) return false
  const normalized = version.trim().replace(/^v/i, '')
  if (!/^\d/.test(normalized)) return false
  return compareVersions(normalized, AGY_FORK_MIN_VERSION) >= 0
}

/** Whether the detected Antigravity CLI version supports native turn-level fork points. */
export function agyVersionSupportsForkAtMessage(version: string | null | undefined): boolean {
  if (!version) return false
  const normalized = version.trim().replace(/^v/i, '')
  if (!/^\d/.test(normalized)) return false
  return compareVersions(normalized, AGY_FORK_AT_MESSAGE_MIN_VERSION) >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function declaresForkFlags(record: Record<string, unknown>): boolean {
  return (
    record.atMessage === true ||
    record.forkAtMessage === true ||
    record.cursors === true ||
    record.cursor === true ||
    record.messagePoint === true
  )
}

/**
 * 探测上游 ACP `initialize` 响应是否显式声明支持原生历史消息点分叉（`forkAtMessage`）。
 * 注意：标准 ACP v1/v2 的空对象 `fork: {}` 仅代表整会话末尾分叉，必须返回 false。
 */
export function acpDeclaresForkAtMessage(
  sessionForkCapability: unknown,
  agentMeta?: unknown,
): boolean {
  if (isRecord(sessionForkCapability)) {
    if (declaresForkFlags(sessionForkCapability)) return true
    if (isRecord(sessionForkCapability._meta)) {
      if (declaresForkFlags(sessionForkCapability._meta)) return true
      if (
        isRecord(sessionForkCapability._meta.antigravity) &&
        declaresForkFlags(sessionForkCapability._meta.antigravity)
      ) {
        return true
      }
    }
  }
  if (isRecord(agentMeta) && isRecord(agentMeta.antigravity)) {
    const agyMeta = agentMeta.antigravity
    if (agyMeta.forkAtMessage === true) return true
    if (
      isRecord(agyMeta.fork) &&
      (agyMeta.fork.atMessage === true || agyMeta.fork.cursors === true)
    ) {
      return true
    }
  }
  return false
}

function forkErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const candidate = error as { message?: unknown; data?: unknown }
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  if (candidate.data !== undefined) {
    return formatRpcErrorMessage({ message, data: candidate.data })
  }
  return message
}

/**
 * Whether `session/fork` failed because upstream Antigravity does not support forking
 * conversations that have invoked subagents.
 */
export function isAgyForkSubagentUnsupportedError(error: unknown): boolean {
  const text = forkErrorText(error)
  return text !== '' && SUBAGENT_FORK_UNSUPPORTED_TEXT.test(text)
}

/** 判断 `session/fork` 失败是否源于上游 CLI 尚未实现该方法（用于降级提示）。 */
export function isAgyForkUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (isAgyForkSubagentUnsupportedError(error)) return false
  const candidate = error as { rpcCode?: unknown; code?: unknown; message?: unknown }
  if (candidate.rpcCode === METHOD_NOT_FOUND_CODE || candidate.code === METHOD_NOT_FOUND_CODE) {
    return true
  }
  return typeof candidate.message === 'string' && UNSUPPORTED_FORK_TEXT.test(candidate.message)
}

/** Whether `session/fork` failed because agy rejected the fork point messageId (-32602). */
export function isAgyForkInvalidPointError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (isAgyForkSubagentUnsupportedError(error)) return false
  const candidate = error as { rpcCode?: unknown; code?: unknown; message?: unknown }
  if (candidate.rpcCode === INVALID_PARAMS_CODE || candidate.code === INVALID_PARAMS_CODE) {
    return true
  }
  return typeof candidate.message === 'string' && INVALID_FORK_POINT_TEXT.test(candidate.message)
}
