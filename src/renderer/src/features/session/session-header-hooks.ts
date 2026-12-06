import { useCallback, useEffect, useMemo, useState } from 'react'
import type { SessionBranchesResult, SessionSummary } from '@shared/agent-host'
import { resolveHarnessCapabilities } from '@shared/harness-capabilities'
import type {
  ConfigOption,
  PlanEntry,
  PlanItem,
  SessionStatus,
  SessionView,
  ThreadState,
} from '@shared/thread'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  compactDisplayPath,
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  repoPathBasename,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  branchSwitchBlockReason,
  fetchSessionBranches,
  supportsNativeBranches,
  type BranchSwitchBlockReason,
} from './branch-navigator-model'

const READ_ONLY_MODES = new Set(['read-only', 'readonly', 'plan'])

function isReadOnlyConfig(config: readonly ConfigOption[] | undefined): boolean {
  if (!config) return false
  const modeOption = config.find((opt) => opt.category === 'mode' || opt.id === 'mode')
  if (!modeOption || typeof modeOption.value !== 'string') return false
  return READ_ONLY_MODES.has(modeOption.value.toLowerCase())
}

export interface WorkspaceFolderRow {
  path: string
  name: string
  location: string
  kind: 'primary' | 'subdir' | 'extra'
  git: boolean
}

export interface SessionWorkspaceModel {
  cwdName: string
  otherCount: number
  rows: WorkspaceFolderRow[]
  extraCount: number
  limitedToCwd: boolean
  unverifiedAcp: boolean
  readOnly: boolean
  agentLabel: string
}

/** Resolves multi-directory workspace metadata for the session header chip and overflow menu. */
export function useSessionWorkspaceModel(
  summary: SessionSummary,
  session: SessionView | undefined,
): SessionWorkspaceModel | null {
  const hostId = hostOfSession(summary)
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const ownerProject = useProjectsStore((s) =>
    findProjectForRepoPath(s.projects, summary.projectOwner ?? summary.projectPath),
  )
  const readOnly = isReadOnlyConfig(session?.config)
  const agentLabel = agentName(summary.agentId, hostId)

  return useMemo(() => {
    if (summary.worktree) return null
    const rawFolders = summary.folders
    if (!rawFolders || rawFolders.length <= 1) return null

    const cwd = summary.projectPath
    const deduped: string[] = [cwd]
    for (const folder of rawFolders) {
      if (!folder || deduped.some((existing) => sameRepoPath(existing, folder))) continue
      deduped.push(folder)
    }
    if (deduped.length <= 1) return null

    const gitByPath = (folder: string): boolean => {
      const repo = ownerProject?.repositories?.find((item) => sameRepoPath(item.path, folder))
      return repo?.git === true
    }

    const rows: WorkspaceFolderRow[] = deduped.map((folder) => {
      const primary = sameRepoPath(folder, cwd)
      const insideCwd = !primary && isPathWithinRepo(folder, cwd)
      const kind: WorkspaceFolderRow['kind'] = primary ? 'primary' : insideCwd ? 'subdir' : 'extra'
      const loc = primary
        ? compactDisplayPath(folder)
        : insideCwd
          ? formatRepoLocation(folder, 'discovered', cwd).text || compactDisplayPath(folder)
          : compactDisplayPath(folder)
      return {
        path: folder,
        name: repoPathBasename(folder),
        location: loc,
        kind,
        git: gitByPath(folder),
      }
    })

    const extraCount = rows.filter((row) => row.kind === 'extra').length
    const additionalCap = resolveHarnessCapabilities(
      summary.agentId,
      agentStatus?.capabilities ?? null,
    ).find((item) => item.id === 'additionalDirectories')
    const capStatus = additionalCap?.status ?? 'unavailable'
    const limitedToCwd = extraCount > 0 && capStatus === 'unavailable'
    const unverifiedAcp = extraCount > 0 && capStatus === 'partial'

    return {
      cwdName: repoPathBasename(cwd),
      otherCount: rows.length - 1,
      rows,
      extraCount,
      limitedToCwd,
      unverifiedAcp,
      readOnly,
      agentLabel,
    }
  }, [
    summary.worktree,
    summary.folders,
    summary.projectPath,
    summary.agentId,
    agentStatus,
    ownerProject,
    readOnly,
    agentLabel,
  ])
}

export interface BranchNavigatorState {
  supported: boolean
  data: SessionBranchesResult | null
  branchCount: number
  hasBranches: boolean
  blocked: BranchSwitchBlockReason | null
  setData: (next: SessionBranchesResult) => void
}

/** Tracks native session branch availability and cached branch counts for the top bar. */
export function useBranchNavigatorState(
  summary: SessionSummary,
  session: SessionView | undefined,
  archived: boolean,
  enabled = true,
): BranchNavigatorState {
  const hostId = hostOfSession(summary)
  const agent = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const supported = enabled && supportsNativeBranches(agent, summary)
  const [cached, setCached] = useState<{
    sessionId: string
    data: SessionBranchesResult
  } | null>(null)

  const blocked = branchSwitchBlockReason(session, summary, archived)
  const acpSessionId = session?.acpSessionId ?? null
  const status = session?.status ?? summary.status
  // 仅随会话、ACP 绑定与状态跃迁刷新分支计数，不再跟随流式心跳的 summary.updatedAt 反复请求 IPC。
  const refreshKey = `${summary.id}:${acpSessionId ?? ''}:${status}`

  // Keep the header chip count fresh as turns complete, without polling while idle.
  useEffect(() => {
    if (!supported) return
    if (status === 'starting') return
    let cancelled = false
    void fetchSessionBranches(summary)
      .then((data) => {
        if (!cancelled) setCached({ sessionId: summary.id, data })
      })
      .catch(() => {
        // Opening the popover surfaces load errors cleanly; background count stays quiet.
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `refreshKey` tracks the relevant session changes
  }, [supported, refreshKey])

  const data = cached?.sessionId === summary.id ? cached.data : null
  const setData = useCallback(
    (next: SessionBranchesResult) => setCached({ sessionId: summary.id, data: next }),
    [summary.id],
  )
  return useMemo(
    () => ({
      supported,
      data,
      branchCount: data?.branchCount ?? 0,
      hasBranches: data?.hasBranches === true,
      blocked,
      setData,
    }),
    [supported, data, blocked, setData],
  )
}

interface CachedPlanLookup {
  plan: PlanEntry | null
  ownTurn: boolean
}

const planLookupCache = new WeakMap<ThreadState, CachedPlanLookup>()

function lookupSessionPlan(state: ThreadState): CachedPlanLookup {
  const cached = planLookupCache.get(state)
  if (cached) return cached
  let plan: PlanEntry | null = null
  let ownTurn = false
  let sawUserBeforePlan = false
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'plan') {
      plan = entry
      ownTurn = !sawUserBeforePlan
      break
    }
    if (entry.kind === 'user' && !entry.steered) sawUserBeforePlan = true
  }
  const result = { plan, ownTurn }
  planLookupCache.set(state, result)
  return result
}

export type SessionPlanTone = 'running' | 'waiting' | 'ended'

export interface SessionPlanState {
  plan: PlanEntry
  items: PlanItem[]
  tone: SessionPlanTone
  step: number
  total: number
  stepText: string | null
}

/** Resolves the active top-bar plan summary when the latest plan is still relevant to display. */
export function useSessionPlanState(
  sessionId: string,
  status: SessionStatus | undefined,
  enabled = true,
): SessionPlanState | null {
  const plan = useThreadsStore((s) => {
    if (!enabled) return null
    const replica = s.replicas[sessionId]
    const state = replica?.state
    if (!state) return null
    return lookupSessionPlan(state).plan ?? replica.plan
  })
  // A prompt after the plan started a turn the plan is no part of.
  const ownTurn = useThreadsStore((s) => {
    if (!enabled) return false
    const state = s.replicas[sessionId]?.state
    return state ? lookupSessionPlan(state).ownTurn : false
  })
  const waitingBackground = useThreadsStore(
    (s) => enabled && s.replicas[sessionId]?.state?.session.waitingBackground === true,
  )

  return useMemo(() => {
    if (!enabled || !status || !plan || plan.items.length === 0) return null
    const items = plan.items
    const running =
      ownTurn && ((status === 'running' && !waitingBackground) || status === 'awaiting_permission')
    const allDone = items.every((item) => item.status === 'completed')
    if (allDone && !running) return null
    const tone: SessionPlanTone = !running
      ? 'ended'
      : status === 'awaiting_permission'
        ? 'waiting'
        : 'running'
    const total = items.length
    const doing = items.findIndex((item) => item.status === 'in_progress')
    const next = items.findIndex((item) => item.status === 'pending')
    const index = doing >= 0 ? doing : next >= 0 ? next : total - 1
    const step = index + 1
    const stepText = doing >= 0 || next >= 0 ? items[index]!.content : null
    return { plan, items, tone, step, total, stepText }
  }, [enabled, status, plan, ownTurn, waitingBackground])
}
