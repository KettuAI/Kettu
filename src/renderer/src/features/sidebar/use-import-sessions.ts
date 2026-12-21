import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { readiness } from '@renderer/features/agents/readiness'
import { projectNameHints } from '@renderer/features/session/project-names'
import { basename } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession, useViewStore } from '@renderer/stores/view'
import {
  applySessionPage,
  emptyScopedLists,
  filterImportSessions,
  importableKeys,
  importInOrder,
  importKey,
  isSelectableForImport,
  markImported,
  pruneSelectedForAgent,
  selectedSessions,
  shownAgent,
  withKeys,
  type ImportScope,
  type ScopedAgentLists,
} from './import-sessions-model'

/**
 * Stateful controller for `ImportSessionsDialog`: owns session pagination, generation-guarded
 * batch/fork imports, and selection pruning across reloads.
 */
export function useImportSessions({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const hostId = hostOfPath(project.path)
  const agents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId).filter(
        (a) =>
          !a.disabled &&
          (a.capabilities.listSessions || a.capabilities.diskDiscovery === true) &&
          readiness(a).kind !== 'missing',
      )
    }),
  )
  const storedProjects = useProjectsStore(
    useShallow((s) =>
      activeProjects(s.projects).filter((p) => hostOfPath(p.path) === hostId && !p.missing),
    ),
  )
  const hostProjects = useMemo(
    () =>
      storedProjects.some((p) => p.path === project.path)
        ? storedProjects
        : [project, ...storedProjects],
    [storedProjects, project],
  )
  const projectHints = useMemo(() => projectNameHints(hostProjects), [hostProjects])
  const projectNames = useMemo(
    () => new Map(hostProjects.map((p) => [p.path, p.name])),
    [hostProjects],
  )

  const agentIds = agents.map((a) => a.id)
  const [targetPath, setTargetPath] = useState(project.path)
  const [scopedLists, setScopedLists] = useState<ScopedAgentLists>(emptyScopedLists)
  const [scopes, setScopes] = useState<Partial<Record<AgentId, ImportScope>>>({})
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<AgentId | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  // The session being imported, and why the ones that failed did.
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<Record<string, string>>({})
  const [running, setRunning] = useState(false)
  // Each opening, closing, or unmount bumps `run` so late import/fork callbacks cannot affect
  // a newer dialog or navigate away after cancellation.
  const run = useRef(0)
  // Each target project switch bumps `projectRun` so stale project-scoped pages are dropped.
  const projectRun = useRef(0)
  // Per-(scope, agentId) request sequence so an older list response cannot overwrite a newer one.
  const listSeq = useRef<Map<string, number>>(new Map())
  // Agents already requested for the current opening and target project, so agents that finish
  // initializing while the dialog is open load right away instead of staying on skeletons.
  const requestedProject = useRef<Set<AgentId>>(new Set())
  // Mirrors of latest `scopedLists` and `selected` for async callbacks without side effects in updaters.
  const scopedListsRef = useRef<ScopedAgentLists>(emptyScopedLists())
  const selectedRef = useRef<ReadonlySet<string>>(new Set())

  const updateScopedLists = (
    updater: (prev: ScopedAgentLists) => ScopedAgentLists,
  ): ScopedAgentLists => {
    const next = updater(scopedListsRef.current)
    scopedListsRef.current = next
    setScopedLists(next)
    return next
  }

  const updateSelected = (
    updater: (prev: ReadonlySet<string>) => ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const next = updater(selectedRef.current)
    selectedRef.current = next
    setSelected(next)
    return next
  }

  const targetProject = hostProjects.find((p) => p.path === targetPath) ?? project

  // Requests only: the loading marker is set by whoever starts a load, never inside an effect.
  const request = (
    agentId: AgentId,
    scope: ImportScope,
    forProjectPath: string,
    cursor?: string,
  ) => {
    const at = run.current
    const atProject = projectRun.current
    const reqKey = `${scope}\n${agentId}`
    const seq = (listSeq.current.get(reqKey) ?? 0) + 1
    listSeq.current.set(reqKey, seq)
    host('agents.listSessions', {
      agentId,
      projectPath: forProjectPath,
      ...(cursor ? { cursor } : {}),
      ...(scope === 'all' ? { allFolders: true } : {}),
    })
      .then((page) => {
        if (run.current !== at) return
        if (scope === 'project' && projectRun.current !== atProject) return
        if (listSeq.current.get(reqKey) !== seq) return
        const nextScoped = updateScopedLists((s) =>
          applySessionPage(s, agentId, scope, page, Boolean(cursor)),
        )
        const pruned = pruneSelectedForAgent(
          selectedRef.current,
          agentId,
          page.sessions,
          nextScoped,
          !cursor,
        )
        if (pruned.removed > 0) {
          updateSelected(() => pruned.selected)
          toast(t('import.selectionPruned', { count: pruned.removed }), undefined, { tone: 'info' })
        }
      })
      .catch((error: unknown) => {
        if (run.current !== at) return
        if (scope === 'project' && projectRun.current !== atProject) return
        if (listSeq.current.get(reqKey) !== seq) return
        updateScopedLists((s) => ({
          ...s,
          [scope]: {
            ...s[scope],
            [agentId]: {
              sessions: s[scope][agentId]?.sessions ?? [],
              nextCursor: null,
              loading: false,
              error: errorMessage(error),
            },
          },
        }))
      })
  }

  const reload = (agentId: AgentId, scope: ImportScope) => {
    updateScopedLists((s) => ({
      ...s,
      [scope]: {
        ...s[scope],
        [agentId]: { sessions: [], nextCursor: null, loading: true, error: null },
      },
    }))
    request(agentId, scope, targetProject.path)
  }

  const loadMore = (agentId: AgentId, scope: ImportScope, cursor: string) => {
    updateScopedLists((s) => ({
      ...s,
      [scope]: {
        ...s[scope],
        [agentId]: {
          sessions: s[scope][agentId]?.sessions ?? [],
          nextCursor: null,
          loading: true,
          error: null,
        },
      },
    }))
    request(agentId, scope, targetProject.path, cursor)
  }

  // Each opening (or switching to another project) starts over with that host's ready agents.
  const openKey = open ? project.path : null
  const [shownKey, setShownKey] = useState<string | null>(null)
  if (openKey !== shownKey) {
    setShownKey(openKey)
    if (open) {
      setTargetPath(project.path)
      setScopedLists(emptyScopedLists())
      setScopes({})
      setQuery('')
      setChosen(null)
      setSelected(new Set())
      setBusy(null)
      setFailed({})
      setRunning(false)
    }
  }

  const agentIdsKey = agentIds.join('\n')

  useEffect(() => {
    run.current += 1
    projectRun.current += 1
    listSeq.current = new Map()
    requestedProject.current = new Set()
    scopedListsRef.current = emptyScopedLists()
    selectedRef.current = new Set()
    if (!open) return
    for (const agent of agents) {
      requestedProject.current.add(agent.id)
      request(agent.id, 'project', project.path)
    }
    return () => {
      run.current += 1
      projectRun.current += 1
    }
    // Reset only when the dialog opens, closes, or switches projects; late-ready agents are picked up below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKey])

  useEffect(() => {
    if (!open) return
    for (const agent of agents) {
      if (requestedProject.current.has(agent.id)) continue
      requestedProject.current.add(agent.id)
      request(agent.id, 'project', targetProject.path)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentIdsKey, targetProject.path])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      run.current += 1
      projectRun.current += 1
    }
    onOpenChange(nextOpen)
  }

  const changeTarget = (nextPath: string | null) => {
    if (!nextPath || nextPath === targetProject.path || running) return
    projectRun.current += 1
    requestedProject.current = new Set()
    setTargetPath(nextPath)
    // Keep all-folders lists and selectable selections from them; refresh project-scoped lists.
    const nextScoped = updateScopedLists((s) => ({ ...s, project: {} }))
    updateSelected((prev) => {
      const keep = new Set<string>()
      for (const agent of agents) {
        for (const item of nextScoped.all[agent.id]?.sessions ?? []) {
          if (!isSelectableForImport(item)) continue
          const key = importKey(agent.id, item.acpSessionId)
          if (prev.has(key)) keep.add(key)
        }
      }
      return keep
    })
    for (const agent of agents) {
      requestedProject.current.add(agent.id)
      request(agent.id, 'project', nextPath)
    }
  }

  const changeScope = (agentId: AgentId, next: ImportScope) => {
    setChosen(agentId)
    setScopes((s) => ({ ...s, [agentId]: next }))
    if (next === 'all' && !scopedListsRef.current.all[agentId]) {
      reload(agentId, 'all')
    }
  }

  const selectKeys = (picked: readonly string[], on: boolean) => {
    updateSelected((s) => withKeys(s, picked, on))
  }

  const shown = shownAgent(agentIds, scopedLists.project, chosen)
  const shownStatus = shown ? agents.find((a) => a.id === shown) : undefined
  const canListAll =
    shownStatus?.capabilities.listAllSessions === true ||
    shownStatus?.capabilities.diskListAllSessions === true
  const shownScope: ImportScope = shown && canListAll ? (scopes[shown] ?? 'project') : 'project'
  const shownList = shown ? scopedLists[shownScope][shown] : undefined
  const visibleSessions = useMemo(
    () => (shownList ? filterImportSessions(shownList.sessions, canListAll ? query : '') : []),
    [shownList, query, canListAll],
  )
  const keys = shown ? importableKeys(shown, visibleSessions) : []
  const toImport = selectedSessions(agentIds, scopedLists, selected)

  const importSelected = async () => {
    if (running || toImport.length === 0) return
    const token = run.current
    const destination = targetProject.path
    setRunning(true)
    setFailed({})
    const failures = await importInOrder(
      toImport,
      async ({ agentId, acpSessionId }) => {
        const key = importKey(agentId, acpSessionId)
        setBusy(key)
        try {
          const summary = await host('sessions.import', {
            agentId,
            projectPath: destination,
            acpSessionId,
          })
          useSessionsStore.getState().upsert(summary)
          if (run.current !== token) return true
          updateScopedLists((s) => markImported(s, agentId, acpSessionId, destination))
          updateSelected((s) => withKeys(s, [key], false))
          return true
        } catch (error) {
          if (run.current !== token) return false
          setFailed((f) => ({ ...f, [key]: errorMessage(error) }))
          return false
        }
      },
      () => run.current === token,
    )
    if (run.current !== token) return
    // Expand the target project in the sidebar so newly imported sessions are immediately visible.
    if (failures.length < toImport.length) {
      useViewStore.setState((s) => {
        if (!s.collapsedProjects[destination]) return s
        const collapsedProjects = { ...s.collapsedProjects }
        delete collapsedProjects[destination]
        return { collapsedProjects }
      })
    }
    setBusy(null)
    setRunning(false)
    // The failed ones stay selected beside their reasons, to try again.
    if (failures.length === 0) handleOpenChange(false)
  }

  // A session a terminal still has open is not attached; a copy of it is imported and opened.
  const forkSession = async (agentId: AgentId, acpSessionId: string) => {
    if (running) return
    const token = run.current
    const destination = targetProject.path
    const key = importKey(agentId, acpSessionId)
    setBusy(key)
    setRunning(true)
    try {
      const summary = await host('sessions.import', {
        agentId,
        projectPath: destination,
        acpSessionId,
        fork: true,
      })
      useSessionsStore.getState().upsert(summary)
      if (run.current !== token) return
      setBusy(null)
      setRunning(false)
      handleOpenChange(false)
      openSession(summary.id, summary.projectPath)
    } catch (error) {
      if (run.current !== token) return
      setFailed((f) => ({ ...f, [key]: errorMessage(error) }))
      setBusy(null)
      setRunning(false)
    }
  }

  const projectLabel = (folderPath: string): string =>
    projectNames.get(folderPath) ?? basename(hostPath(folderPath))

  return {
    agents,
    hostProjects,
    projectHints,
    targetProject,
    scopedLists,
    scopes,
    query,
    setQuery,
    setChosen,
    selected,
    busy,
    failed,
    running,
    shown,
    shownStatus,
    canListAll,
    shownScope,
    shownList,
    visibleSessions,
    keys,
    toImport,
    handleOpenChange,
    changeTarget,
    changeScope,
    selectKeys,
    reload,
    loadMore,
    importSelected,
    forkSession,
    projectLabel,
  }
}
