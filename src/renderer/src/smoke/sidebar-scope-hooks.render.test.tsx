import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import { workspaceFilterOf } from '@shared/host-workspaces'
import { useSidebarStatusMatches } from '@renderer/features/sidebar/use-sidebar-status-matches'
import { useActiveWorkspaceNewSessionScope, useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'

afterEach(cleanup)

describe('useActiveWorkspaceNewSessionScope', () => {
  it('keeps one reference until its inputs change (#8469)', () => {
    const workspace = { id: 'team', name: 'Team', hostIds: ['host-a'] }
    const setWorkspaces = (hostIds: string[]) =>
      useSettingsStore.setState((s) => ({
        settings: { ...s.settings, hostWorkspaces: [{ ...workspace, hostIds }] },
      }))
    useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: ['host-a', 'host-b'].map((id) => ({
          id,
          name: id,
          platform: 'linux',
          connection: { state: 'online', relay: 'self' },
        })),
      } as never,
    })
    setWorkspaces(['host-a'])
    useViewStore.setState({ hostFilter: workspaceFilterOf('team') })

    const hook = renderHook(() => useActiveWorkspaceNewSessionScope())
    const first = hook.result.current
    expect(first?.memberHostIds).toEqual(['host-a'])
    hook.rerender()
    expect(hook.result.current).toBe(first)

    setWorkspaces(['host-a', 'host-b'])
    hook.rerender()
    expect(hook.result.current?.memberHostIds).toEqual(['host-a', 'host-b'])
  })
})

describe('useSidebarStatusMatches', () => {
  it('reads no sessions while disabled (#8468)', () => {
    const project = { path: '/p', name: 'p', missing: false, archivedAt: null } as Project
    const summary = { id: 's', agentId: 'claude-code', projectPath: '/p', parentId: null }
    const byId = { s: summary as SessionSummary }
    let reads = 0
    useSessionsStore.setState({
      byId: new Proxy(byId, {
        ownKeys: (target) => {
          reads++
          return Reflect.ownKeys(target)
        },
      }),
    })
    useViewStore.setState({ sessionStatusFilters: ['running'] })
    const args = {
      projects: [project],
      allProjects: [project],
      hosts: [null],
      shownBotIds: undefined,
    }

    const hook = renderHook(
      ({ enabled }: { enabled: boolean }) => useSidebarStatusMatches({ ...args, enabled }),
      { initialProps: { enabled: false } },
    )
    expect(hook.result.current).toBeNull()
    expect(reads).toBe(0)
    hook.rerender({ enabled: true })
    expect(hook.result.current).not.toBeNull()
    expect(reads).toBeGreaterThan(0)
  })
})
