// Pure path- and session-key-retargeting helpers for SessionSummary objects forwarded across hosts.

import type { SessionSummary } from '@shared/agent-host'
import { sessionKey } from '@shared/session-keys'
import { hostPath, onHost } from './host-paths'

function retargetPath(targetHostId: string | null, value: string): string {
  const raw = hostPath(value)
  return targetHostId !== null ? onHost(targetHostId, raw) : raw
}

function retargetNonEmptyPath(targetHostId: string | null, value: string): string {
  return value === '' ? '' : retargetPath(targetHostId, value)
}

function retargetWorktree(
  targetHostId: string | null,
  worktree: NonNullable<SessionSummary['worktree']>,
): NonNullable<SessionSummary['worktree']> {
  return {
    ...worktree,
    path: retargetNonEmptyPath(targetHostId, worktree.path),
    ...(typeof worktree.cwd === 'string'
      ? { cwd: retargetNonEmptyPath(targetHostId, worktree.cwd) }
      : {}),
    ...(Array.isArray(worktree.repositories)
      ? {
          repositories: worktree.repositories.map((entry) => ({
            ...entry,
            repo: retargetNonEmptyPath(targetHostId, entry.repo),
            path: retargetNonEmptyPath(targetHostId, entry.path),
          })),
        }
      : {}),
    ...(Array.isArray(worktree.kept)
      ? {
          kept: worktree.kept.map((entry) => ({
            ...entry,
            repo: retargetNonEmptyPath(targetHostId, entry.repo),
            path: retargetNonEmptyPath(targetHostId, entry.path),
          })),
        }
      : {}),
  }
}

/**
 * Re-qualifies every host-scoped path field on a `SessionSummary` (`projectPath`, `projectOwner`,
 * `folders`, `worktree`, `agentWorktree`) to match `targetHostId` (unqualified when null).
 * Strips any prior `kettu-host:<other>:` prefix first so summaries forwarded through a different
 * origin host never keep that host's prefix.
 */
export function retargetSessionSummary(
  targetHostId: string | null,
  summary: SessionSummary,
): SessionSummary {
  return {
    ...summary,
    id: sessionKey(targetHostId, summary.id),
    ...(typeof summary.parentId === 'string' && summary.parentId.length > 0
      ? { parentId: sessionKey(targetHostId, summary.parentId) }
      : {}),
    projectPath: retargetPath(targetHostId, summary.projectPath),
    ...(typeof summary.projectOwner === 'string'
      ? { projectOwner: retargetPath(targetHostId, summary.projectOwner) }
      : {}),
    ...(Array.isArray(summary.folders)
      ? { folders: summary.folders.map((folder) => retargetPath(targetHostId, folder)) }
      : {}),
    ...(summary.worktree ? { worktree: retargetWorktree(targetHostId, summary.worktree) } : {}),
    ...(summary.agentWorktree
      ? {
          agentWorktree: {
            ...summary.agentWorktree,
            path: retargetNonEmptyPath(targetHostId, summary.agentWorktree.path),
          },
        }
      : {}),
  }
}
