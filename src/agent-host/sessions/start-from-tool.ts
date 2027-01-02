import type { AgentId } from '@shared/thread'

/** What `start_session` asks for. */
export interface StartFromToolParams {
  parentId?: string
  prompt: import('@shared/host-dispatch').ToolMessage
  title?: string
  agentId?: AgentId
  mode?: string
  options: Record<string, string | boolean>
  report: boolean
  /** A role to start as, by its reference. */
  role?: string
  /** Optional target project path; null creates a no-project scratch session. */
  projectPath?: string | null
  /** Optional target host identity. */
  targetHostId?: string
  /** Optional: start the new session in an isolated git worktree (when not sharing parent worktree). */
  worktree?: boolean
  /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
  repositories?: string[]
  /** Optional explicit base branch/ref for the new worktree. */
  baseBranch?: string
  /** Start an independent top-level session with no parent/startedBy or report chain. */
  detach?: boolean
  /** 外部 MCP 发起时的来源展示名（写入会话 `from.title`）。 */
  externalTitle?: string
}
