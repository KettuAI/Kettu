import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { ProjectScript, SessionBranchesResult, SessionSummary } from '@shared/agent-host'
import { resolveHarnessCapabilities } from '@shared/harness-capabilities'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import type { ConfigOption, PlanEntry, PlanItem, SessionStatus, ThreadState } from '@shared/thread'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { isLocalProject } from '@renderer/features/files/operations'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { errorMessage } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import {
  compactDisplayPath,
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  repoPathBasename,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import {
  findProjectForSession,
  isSessionInArchivedProject,
  useProjectsStore,
} from '@renderer/stores/projects'
import { sameSteadyList, type SteadySummary } from '@renderer/stores/session-nodes'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  branchSwitchBlockReason,
  fetchSessionBranches,
  supportsNativeBranches,
  type BranchSwitchBlockReason,
} from './branch-navigator-model'
import {
  buildSessionFamily,
  familyMemberStatus,
  isActiveFamilyMemberStatus,
  selectSessionFamilyMembers,
  type SessionFamily,
} from './session-family-model'
import type { SessionHead } from './session-head'

const READ_ONLY_MODES = new Set(['read-only', 'readonly', 'plan'])

function isReadOnlyConfig(config: readonly ConfigOption[] | undefined): boolean {
  if (!config) return false
  const modeOption = config.find((opt) => opt.category === 'mode' || opt.id === 'mode')
  if (!modeOption || typeof modeOption.value !== 'string') return false
  return READ_ONLY_MODES.has(modeOption.value.toLowerCase())
}

function familySelector(sessionId: string) {
  let latest: readonly SessionSummary[] = []
  let members = latest
  return ({ byId }: { byId: Record<string, SessionSummary> }): readonly SessionSummary[] => {
    const next = selectSessionFamilyMembers(byId, sessionId)
    if (!sameSteadyList(latest, next)) members = next
    latest = next
    return members
  }
}

/**
 * The family a session belongs to, for `SessionFamilyMenu`; null for a session on its own. It
 * stands while its members' turns only go on, so when each last worked can be older here.
 */
export function useSessionFamily(sessionId: string): SessionFamily | null {
  const members = useSessionsStore(useMemo(() => familySelector(sessionId), [sessionId]))
  return useMemo(() => buildSessionFamily(members, sessionId), [members, sessionId])
}

/** A family with its members as they are now, for its open list, which tells when each ended. */
export function useLiveSessionFamily(family: SessionFamily): SessionFamily {
  const { id } = family.current
  const members = useSessionsStore(useShallow((s) => selectSessionFamilyMembers(s.byId, id)))
  return useMemo(() => buildSessionFamily(members, id) ?? family, [members, id, family])
}

export interface WorkspaceFolderRow {
  path: string
  name: string
  location: string
  kind: 'primary' | 'subdir' | 'extra'
  git: boolean
}

export interface SessionWorkspaceModel {
  sessionId: string
  /** 当前会话实际工作目录（worktree 会话为其 worktree 目录）。 */
  targetFolder: string
  /** Local desktop path for opening in the file manager or external editors (mapped for WSL 2 on Windows), or null. */
  localExternalTarget: string | null
  /** 供界面展示的精简工作目录路径（已去 host 前缀）。 */
  cwdLocation: string
  cwdName: string
  /** 若当前会话运行在独立 worktree 中，记录其分支名。 */
  worktreeBranch: string | null
  /** 会话所属已注册项目主路径（用于读写项目脚本），未归属已注册项目时为 null。 */
  ownerProjectPath: string | null
  /** 当前归属项目已持久化的自定义一键脚本。 */
  scripts: ProjectScript[]
  /** 本机桌面端且目录位于本机，支持「在 ... 中打开」。 */
  canOpenExternal: boolean
  /** 允许对归属项目增删改排项目脚本。 */
  canEditScripts: boolean
  /** 允许在内置终端中一键执行项目脚本。 */
  canRunScripts: boolean
  /** 是否为多目录工作区会话（决定芯片与弹框是否展示多目录授权明细）。 */
  isMultiFolder: boolean
  otherCount: number
  rows: WorkspaceFolderRow[]
  extraCount: number
  limitedToCwd: boolean
  unverifiedAcp: boolean
  readOnly: boolean
  agentLabel: string
}

const EMPTY_SCRIPTS: ProjectScript[] = []

/**
 * 解析会话顶栏工作区芯片与弹出面板的完整视图模型：
 * 统一承载单目录/多目录/worktree 会话的外部打开入口、项目级自定义脚本与多目录授权明细。
 */
export function useSessionWorkspaceModel(
  summary: SteadySummary,
  session: SessionHead | undefined,
): SessionWorkspaceModel | null {
  const hostId = hostOfSession(summary)
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const ownerProject = useProjectsStore(
    (s) =>
      findProjectForSession(s.projects, summary) ??
      findProjectForRepoPath(s.projects, summary.projectOwner ?? summary.projectPath),
  )
  const sessionIsArchived = useSessionsStore((s) => sessionArchived(s.byId, summary.id))
  const projectIsArchived = useProjectsStore((s) => isSessionInArchivedProject(summary, s.projects))
  const terminalAllowed = useTerminalAllowed(summary.projectPath)
  const botWork = useBotWorkReadOnly(summary)
  const readOnly = isReadOnlyConfig(session?.config)
  const agentLabel = agentName(summary.agentId, hostId)
  const wslDistro = useLocalWslDistroForHost(hostId)

  return useMemo(() => {
    if (summary.scratch || summary.origin === 'subagent' || summary.origin === 'bot_main') {
      return null
    }
    const archived = sessionIsArchived || projectIsArchived
    const targetFolder = sessionFolder(summary)
    const displayFolder = hostPath(targetFolder)
    const localExternalTarget = isLocalProject(targetFolder)
      ? targetFolder
      : !isWeb && wslDistro
        ? mapWslPathToWindows(displayFolder, wslDistro)
        : null
    const canOpenExternal = !isWeb && localExternalTarget !== null
    const ownerProjectPath = ownerProject?.path ?? null
    const scripts = ownerProject?.scripts ?? EMPTY_SCRIPTS
    const canEditScripts = ownerProjectPath !== null && !archived && !botWork
    const canRunScripts = canEditScripts && terminalAllowed

    const cwd = summary.projectPath
    const deduped: string[] = [cwd]
    if (!summary.worktree && summary.folders && summary.folders.length > 1) {
      for (const folder of summary.folders) {
        if (!folder || deduped.some((existing) => sameRepoPath(existing, folder))) continue
        deduped.push(folder)
      }
    }
    const isMultiFolder = !summary.worktree && deduped.length > 1

    // 若既不可外部打开、无归属项目、又非多目录会话，则不展示多余芯片。
    if (!canOpenExternal && ownerProjectPath === null && !isMultiFolder) return null

    const gitByPath = (folder: string): boolean => {
      const repo = ownerProject?.repositories?.find((item) => sameRepoPath(item.path, folder))
      return repo?.git === true
    }

    const rows: WorkspaceFolderRow[] = isMultiFolder
      ? deduped.map((folder) => {
          const primary = sameRepoPath(folder, cwd)
          const insideCwd = !primary && isPathWithinRepo(folder, cwd)
          const kind: WorkspaceFolderRow['kind'] = primary
            ? 'primary'
            : insideCwd
              ? 'subdir'
              : 'extra'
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
      : []

    const extraCount = rows.filter((row) => row.kind === 'extra').length
    const additionalCap = isMultiFolder
      ? resolveHarnessCapabilities(summary.agentId, agentStatus?.capabilities ?? null).find(
          (item) => item.id === 'additionalDirectories',
        )
      : undefined
    const capStatus = additionalCap?.status ?? 'unavailable'
    const limitedToCwd = isMultiFolder && extraCount > 0 && capStatus === 'unavailable'
    const unverifiedAcp = isMultiFolder && extraCount > 0 && capStatus === 'partial'

    return {
      sessionId: summary.id,
      targetFolder,
      localExternalTarget,
      cwdLocation: compactDisplayPath(displayFolder),
      cwdName: repoPathBasename(displayFolder),
      worktreeBranch: summary.worktree?.branch ?? null,
      ownerProjectPath,
      scripts,
      canOpenExternal,
      canEditScripts,
      canRunScripts,
      isMultiFolder,
      otherCount: Math.max(0, rows.length - 1),
      rows,
      extraCount,
      limitedToCwd,
      unverifiedAcp,
      readOnly,
      agentLabel,
    }
  }, [
    summary,
    agentStatus,
    ownerProject,
    sessionIsArchived,
    projectIsArchived,
    terminalAllowed,
    botWork,
    readOnly,
    agentLabel,
    wslDistro,
  ])
}

export interface BranchNavigatorState {
  supported: boolean
  data: SessionBranchesResult | null
  /** Why the latest read failed; `data` is then what was read before, if anything. */
  error: string | null
  branchCount: number
  hasBranches: boolean
  blocked: BranchSwitchBlockReason | null
  setData: (next: SessionBranchesResult) => void
  /** Reads the branches again; settles once the read has, whether or not it worked. */
  refresh: () => Promise<void>
}

/** The native session branches both the top bar's count and the open branch list show. */
export function useBranchNavigatorState(
  summary: SteadySummary,
  session: SessionHead | undefined,
  archived: boolean,
  enabled = true,
): BranchNavigatorState {
  const hostId = hostOfSession(summary)
  const agent = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const supported = enabled && supportsNativeBranches(agent, summary)
  const [cached, setCached] = useState<{
    sessionId: string
    data: SessionBranchesResult | null
    error: string | null
  } | null>(null)
  // The read whose answer counts: a newer read or a branch switch makes the ones before it stale.
  const latestRead = useRef<{ sessionId: string } | null>(null)
  const { id: sessionId, projectPath } = summary

  const refresh = useCallback(async () => {
    const read = { sessionId }
    latestRead.current = read
    try {
      const data = await fetchSessionBranches({ id: sessionId, projectPath })
      if (latestRead.current === read) setCached({ sessionId, data, error: null })
    } catch (reason) {
      if (latestRead.current !== read) return
      setCached((prev) => ({
        sessionId,
        data: prev?.sessionId === sessionId ? prev.data : null,
        error: errorMessage(reason),
      }))
    }
  }, [sessionId, projectPath])

  const blocked = branchSwitchBlockReason(session, summary, archived)
  const acpSessionId = session?.acpSessionId ?? null
  const status = session?.status ?? summary.status
  // 仅随会话、ACP 绑定与状态跃迁刷新分支计数，不再跟随流式心跳的 summary.updatedAt 反复请求 IPC。
  const refreshKey = `${summary.id}:${acpSessionId ?? ''}:${status}`

  // Keep the header chip count fresh as turns complete, without polling while idle.
  useEffect(() => {
    if (!supported) return
    if (status === 'starting') return
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `refreshKey` tracks the relevant session changes
  }, [supported, refreshKey])

  const own = cached?.sessionId === sessionId ? cached : null
  const data = own?.data ?? null
  const error = own?.error ?? null
  const setData = useCallback(
    (next: SessionBranchesResult) => {
      // A switch that ends after the header moved on to another session.
      if (latestRead.current !== null && latestRead.current.sessionId !== sessionId) return
      latestRead.current = null
      setCached({ sessionId, data: next, error: null })
    },
    [sessionId],
  )
  return useMemo(
    () => ({
      supported,
      data,
      error,
      branchCount: data?.branchCount ?? 0,
      hasBranches: data?.hasBranches === true,
      blocked,
      setData,
      refresh,
    }),
    [supported, data, error, blocked, setData, refresh],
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
  /** Whether the plan belongs to the session's latest turn (no newer user prompt followed it). */
  ownTurn: boolean
  /** Count of completed steps, matching the header count and popover header. */
  done: number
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
  // Narrow boolean selector over explicitly linked sub-sessions on in-progress steps so the chip
  // never subscribes to the full thread or unrelated sessions.
  const hasActiveSubsession = useSessionsStore((s) => {
    if (!enabled || !plan) return false
    for (const item of plan.items) {
      if (item.status !== 'in_progress' || !item.sessionIds?.length) continue
      for (const id of item.sessionIds) {
        const summary = s.byId[id]
        if (
          summary &&
          !summary.prepared &&
          isActiveFamilyMemberStatus(familyMemberStatus(summary, false))
        ) {
          return true
        }
      }
    }
    return false
  })

  return useMemo(() => {
    if (!enabled || !status || !plan || plan.items.length === 0) return null
    const items = plan.items
    // Keep chip exit behavior unchanged: once all steps are done and the turn stops running, leave.
    const running =
      ownTurn && ((status === 'running' && !waitingBackground) || status === 'awaiting_permission')
    const done = items.filter((item) => item.status === 'completed').length
    const allDone = done === items.length
    if (allDone && !running) return null
    const continuing = running || (ownTurn && waitingBackground) || hasActiveSubsession
    const tone: SessionPlanTone = !continuing
      ? 'ended'
      : ownTurn && status === 'awaiting_permission'
        ? 'waiting'
        : 'running'
    const total = items.length
    const doing = items.findIndex((item) => item.status === 'in_progress')
    const next = items.findIndex((item) => item.status === 'pending')
    const index = doing >= 0 ? doing : next >= 0 ? next : total - 1
    const step = index + 1
    const stepText = doing >= 0 || next >= 0 ? items[index]!.content : null
    return { plan, items, tone, ownTurn, done, step, total, stepText }
  }, [enabled, status, plan, ownTurn, waitingBackground, hasActiveSubsession])
}
