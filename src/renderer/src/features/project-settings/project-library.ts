// What a project's sessions get of its computer's library, and what the project brings itself: the
// data behind the Skills and MCP servers pages and their counts.

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Project, ProjectMcpOverview } from '@shared/agent-host'
import { pluginItem } from '@shared/plugins'
import { buildProjectMcpSummary } from '@shared/project-mcp-view'
import { buildProjectSkillSummary, type ProjectOwnSkill } from '@shared/project-skill-view'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useHostScope } from '@renderer/stores/host-scope'
import { subscribeProjectConfigConsentsChanged } from '@renderer/stores/project-config-events'

const UNKNOWN_METHOD = /unknown method/i
const NO_SERVERS: ProjectMcpOverview['declared'] = []
const NO_SKILLS: ProjectOwnSkill[] = []

/** Whether the host is from before the request. */
function isUnsupported(error: unknown): boolean {
  return errorCode(error) === 'not_implemented' || UNKNOWN_METHOD.test(errorMessage(error))
}

/** Tells the items of plugins that are turned off, which no switch here can turn on. */
function useIsPluginOff(): (id: string) => boolean {
  const { useMarketplaceStore } = useHostScope()
  const plugins = useMarketplaceStore((s) => s.plugins)
  const off = useMemo(
    () => new Set((plugins ?? []).filter((plugin) => !plugin.enabled).map((plugin) => plugin.id)),
    [plugins],
  )
  return useCallback(
    (id) => {
      const ref = pluginItem(id)
      return ref !== null && off.has(ref.pluginId)
    },
    [off],
  )
}

export function useProjectMcp(project: Project) {
  const scope = useHostScope()
  const servers = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const loaded = scope.useSettingsStore((s) => s.loaded)
  const isPluginOff = useIsPluginOff()
  const path = hostPath(project.path)
  const hostId = hostOfPath(project.path)
  const [attempt, setAttempt] = useState(0)
  const [overview, setOverview] = useState<ProjectMcpOverview | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    let seq = 0
    const load = () => {
      const turn = ++seq
      scope.request('projects.mcp', { path }).then(
        (result) => {
          if (!live || turn !== seq) return
          setOverview(result)
          setError(null)
        },
        (failure: unknown) => {
          if (!live || turn !== seq) return
          if (!isUnsupported(failure)) return setError(errorMessage(failure))
          setOverview({ folder: path, declared: [], consentStatus: null })
          setError(null)
        },
      )
    }
    load()
    const off = subscribeProjectConfigConsentsChanged(hostId, load)
    return () => {
      live = false
      off()
    }
    // The project's files are read again once it has been scanned again.
  }, [scope, path, hostId, attempt, project.repositories])

  const declared = overview?.declared ?? NO_SERVERS
  const summarize = useCallback(
    (pinnedManagedOrder?: readonly string[]) =>
      buildProjectMcpSummary({
        servers,
        projectPath: path,
        declared,
        isPluginDisabled: isPluginOff,
        ...(pinnedManagedOrder ? { pinnedManagedOrder } : {}),
      }),
    [servers, path, declared, isPluginOff],
  )
  const count = useMemo(() => summarize().activeCount, [summarize])
  return {
    ready: loaded && (overview !== null || error !== null),
    count,
    summarize,
    overview,
    error,
    reload: () => setAttempt((n) => n + 1),
  }
}

export type ProjectMcp = ReturnType<typeof useProjectMcp>

export function useProjectSkills(project: Project) {
  const scope = useHostScope()
  const skills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const loaded = scope.useSettingsStore((s) => s.loaded)
  const isPluginOff = useIsPluginOff()
  const path = hostPath(project.path)
  const [own, setOwn] = useState<ProjectOwnSkill[] | null>(null)

  useEffect(() => {
    let live = true
    scope.request('projects.skills', { path }).then(
      (result) => {
        if (live) setOwn(result.skills)
      },
      // Those of its folder are only listed, so the switches do without them.
      () => {
        if (live) setOwn((had) => had ?? NO_SKILLS)
      },
    )
    return () => {
      live = false
    }
  }, [scope, path, project.repositories])

  const summarize = useCallback(
    (pinnedOrder?: readonly string[]) =>
      buildProjectSkillSummary({
        skills,
        projectPath: path,
        own: own ?? NO_SKILLS,
        isPluginDisabled: isPluginOff,
        ...(pinnedOrder ? { pinnedOrder } : {}),
      }),
    [skills, path, own, isPluginOff],
  )
  const count = useMemo(() => {
    const summary = summarize()
    return summary.activeCount + summary.own.length
  }, [summarize])
  return { ready: loaded && own !== null, count, summarize }
}

export type ProjectSkills = ReturnType<typeof useProjectSkills>

/**
 * The order a page lists its items in: what is on comes first when it opens, and a row stays where
 * it is while its switch is flipped.
 */
export function usePinnedOrder(ready: boolean, order: () => string[]): string[] | undefined {
  const [pinned, setPinned] = useState<string[] | null>(() => (ready ? order() : null))
  if (pinned === null && ready) setPinned(order())
  return pinned ?? undefined
}
