// What Kettu's session options mean on each ACP adapter: the `_meta` a session opens with, and
// how a session Kettu opened for itself is removed so that none of the agent's history keeps it.

import { harnessOf, type HarnessId } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { AgentInit, SessionOptions } from '../connection'
import { compareVersions } from '../versions'
import { JUNIE_USAGE_VERSION } from '../vendor-usage/junie'
import { SESSION_FLAG_META, SESSION_FLAG_PENDING_META } from './agy-access'

/** CodeBuddy CLI flag that keeps hidden probe sessions in memory without writing `.jsonl` files. */
export const CODEBUDDY_NO_PERSIST_FLAG = '--no-session-persistence'

/**
 * Whether the session router advertised `flag` in `initialize._meta` (or marked it pending after a
 * transient `--help` probe timeout; the router still verifies `--help` before launching a child).
 */
export function offersSessionFlag(meta: unknown, flag: string): boolean {
  if (typeof meta !== 'object' || meta === null) return false
  const record = meta as Record<string, unknown>
  return record[SESSION_FLAG_META] === flag || record[SESSION_FLAG_PENDING_META] === flag
}

/**
 * How a hidden session is removed so that none of the agent's history keeps it: `session/delete`,
 * once more after a while as claude-agent-acp needs (DELETE_AGAIN_MS), `session/close`, or
 * `close-and-clean`（先等待 worker 退出再由外部清理命令删除磁盘记录，如 agy 1.5.19+ 的
 * `agy conversations clean --yes`）。
 * `close-unprompted`, `close-unprompted-file` and `delete-unprompted` leave no trace only for a
 * session never prompted, so such a session may only be opened and read, as the agent menu's
 * options are. After `close-unprompted-file` Kettu deletes the file the agent wrote for it.
 */
export type Removal =
  | 'delete'
  | 'delete-again'
  | 'delete-unprompted'
  | 'close'
  | 'close-unprompted'
  | 'close-unprompted-file'
  | 'close-and-clean'

/** agy 引入 `agy conversations clean --yes <id>` 支持静默清理隐藏会话的起始版本。 */
export const AGY_CLEAN_MIN_VERSION = '1.5.19'
/** agy 关闭未提问隐藏会话不留历史记录的起始版本。 */
const AGY_CLOSE_UNPROMPTED_MIN_VERSION = '1.5.9'

// Each agent's removal, as checked against its own history. One not listed is held to what ACP says
// of `session/delete`, that it takes the session out of the agent's list: where the agent offers it,
// a session may be opened to read its options, never to prompt. Without it no hidden session opens.
const REMOVALS: Partial<Record<AgentId, Removal>> = {
  opencode: 'delete',
  // The session router turns the delete into ending the session's adapter process, then deleting.
  pi: 'delete',
  // Closes the session, then drops it from its session index and deletes its folder.
  junie: 'delete',
  // agy 1.5.19+ 在 close 退出 worker 后调用 `agy conversations clean --yes <id>` 静默清理；
  // 1.5.9–1.5.18 在运行时自动降级为 `close-unprompted`（仅允许打开未提问会话）。
  antigravity: 'close-and-clean',
  // CodeBuddy writes session transcripts on `session/new` unless launched with
  // `--no-session-persistence`; unprompted option probes pass that flag through the session router
  // and close the session child immediately afterwards.
  codebuddy: 'close-unprompted',
  // Devin persists sessions on `session/new` (`persistOnCreate`); `session/close` keeps the row
  // listed, while `session/delete` removes an unprompted probe session completely from its local
  // session store and `session/list`. Keep it unprompted-only so Kettu never sends background
  // prompts whose prompt history has not been verified for cleanup.
  devin: 'delete-unprompted',
  // OMP writes a session's `.jsonl` on `session/new`, keeps it through `session/close` and offers no
  // delete, checked on 18.22.2 (`../omp/hidden-session.ts`).
  omp: 'close-unprompted-file',
  // The fake agent removes a session as claude-agent-acp 0.94 did, which its tests keep.
  'fake-agent': 'delete-again',
}

/**
 * Whether agents of this harness may open hidden sessions to ask something, as far as Kettu knows
 * before one starts; a version that was not checked still opens none once it reports itself. One
 * whose hidden sessions are only opened and read takes the way of an agent without them.
 */
export function removesHiddenSessions(harness: HarnessId): boolean {
  return promptsHidden(REMOVALS[harness] ?? null)
}

/**
 * 判断该 harness 在已知版本下是否支持可无痕删除的隐藏会话；
 * 当 version 为 null 时按静态最高能力判定（运行时再以 initialize 能力为准）。
 */
export function removesHiddenSessionsForVersion(
  harness: HarnessId,
  version: string | null,
): boolean {
  if (version === null) return removesHiddenSessions(harness)
  return promptsHidden(hiddenRemoval(harness, { closeSession: true, deleteSession: true }, version))
}

/** Whether how the harness answers in a hidden session was checked, rather than taken from ACP. */
export function checkedHidden(harness: HarnessId): boolean {
  return REMOVALS[harness] !== undefined
}

// The removals checked on one version alone, as the agent names it in `initialize`.
const REMOVAL_VERSIONS: Partial<Record<AgentId, string>> = {
  junie: JUNIE_USAGE_VERSION,
}

// The removals checked on a version that later ones keep.
const REMOVALS_SINCE: Partial<Record<AgentId, string>> = {
  antigravity: AGY_CLOSE_UNPROMPTED_MIN_VERSION,
}

/**
 * How the agent's hidden sessions are removed, or null when it may open none: it was not checked,
 * at least not on this version, or it does not offer the request its removal needs. There is no
 * fallback to the other request, which can leave a trace (OpenCode's close keeps the session
 * listed).
 */
export function hiddenRemoval(
  agentId: AgentId | undefined,
  capabilities: Pick<AgentInit['capabilities'], 'closeSession' | 'deleteSession'>,
  version: string | null = null,
  meta?: unknown,
): Removal | null {
  const harness = agentId ? harnessOf(agentId) : undefined
  if (!harness) return null
  const removal = REMOVALS[harness] ?? 'delete-unprompted'
  const checked = REMOVAL_VERSIONS[harness]
  if (checked !== undefined && version !== checked) return null
  const since = REMOVALS_SINCE[harness]
  if (since !== undefined && (version === null || compareVersions(version, since) < 0)) return null
  if (harness === 'codebuddy' && !offersSessionFlag(meta, CODEBUDDY_NO_PERSIST_FLAG)) return null
  const { closeSession, deleteSession } = capabilities
  if (!(closesHidden(removal) ? closeSession : deleteSession)) return null
  if (
    harness === 'antigravity' &&
    removal === 'close-and-clean' &&
    (version === null || compareVersions(version, AGY_CLEAN_MIN_VERSION) < 0)
  ) {
    return 'close-unprompted'
  }
  return removal
}

/** Whether a hidden session removed so may be prompted, rather than only opened and read. */
export function promptsHidden(removal: Removal | null): boolean {
  return removal !== null && !removal.includes('unprompted')
}

/** Whether the removal goes through `session/close` rather than `session/delete`. */
export function closesHidden(removal: Removal): boolean {
  return removal.startsWith('close')
}

// claude-agent-acp 0.94 deletes the transcript without waiting for Claude Code to exit, and
// Claude Code writes the session's title and costs back as it exits, which lists the session
// again. Deleting once more after that removes it; deleting what is gone does nothing there.
export const DELETE_AGAIN_MS = [1_000, 5_000]

// The agents that read the `_meta` of claude-agent-acp 0.94: the fake agent, as that adapter did.
const CLAUDE_AGENTS: Partial<Record<AgentId, true>> = {
  'fake-agent': true,
}

/**
 * `_meta` for opening a hidden session, added to `meta`. Claude Code's adapter passes
 * `claudeCode.options` to its SDK: `disableAllHooks` keeps the user's, the project's and plugins'
 * hooks and the status line from running for a session nobody sees (managed hooks still run), and
 * `persistSession: false` writes no transcript. Other agents get `meta` as it is.
 */
export function hiddenSessionMeta(
  agentId: AgentId,
  meta?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!CLAUDE_AGENTS[agentId]) return meta
  const claudeCode = (meta?.claudeCode ?? {}) as { options?: { settings?: object } }
  const options = claudeCode.options ?? {}
  return {
    ...meta,
    claudeCode: {
      ...claudeCode,
      options: {
        ...options,
        persistSession: false,
        settings: { ...options.settings, disableAllHooks: true },
      },
    },
  }
}

/** The `_meta` a session opens with, which only the fake agent reads. */
export function sessionMeta(
  agentId: AgentId | undefined,
  options: SessionOptions,
): Record<string, unknown> | undefined {
  if (!agentId || !CLAUDE_AGENTS[agentId]) return undefined
  return options.hidden ? hiddenSessionMeta(agentId) : undefined
}
