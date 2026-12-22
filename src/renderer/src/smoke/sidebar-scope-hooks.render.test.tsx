import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import { workspaceFilterOf } from '@shared/host-workspaces'
import { useHeadingSortScope } from '@renderer/features/sidebar/heading-sort-scope'
import {
  activityOf,
  useHostActivity,
  waitingElsewhere,
} from '@renderer/features/sidebar/host-activity'
import { HostHover } from '@renderer/features/sidebar/host-hover'
import { useSidebarStatusMatches } from '@renderer/features/sidebar/use-sidebar-status-matches'
import { onHost } from '@renderer/lib/host-paths'
import { useGitStore } from '@renderer/stores/git'
import {
  useActiveWorkspaceNewSessionScope,
  useHostsStore,
  type OtherHost,
} from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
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

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const HOST_C = 'c'.repeat(32)

function setHosts(states: Record<string, 'online' | 'offline'>): OtherHost[] {
  useHostsStore.setState({
    status: {
      self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
      hosts: Object.entries(states).map(([id, state]) => ({
        id,
        name: id,
        platform: 'linux',
        connection: { state, relay: 'self' },
      })),
    } as never,
  })
  return useHostsStore.getState().status!.hosts as unknown as OtherHost[]
}

const session = (id: string, projectPath: string, rest: Partial<SessionSummary>) =>
  ({
    id,
    agentId: 'claude-code',
    projectPath,
    parentId: null,
    permissionCount: 0,
    status: 'idle',
    ...rest,
  }) as SessionSummary

describe('useHostActivity', () => {
  it('leaves out the sessions and tasks of archived projects (#8849)', () => {
    useProjectsStore.setState({
      projects: [
        { path: '/kept', name: 'kept', archivedAt: null } as Project,
        { path: '/gone', name: 'gone', archivedAt: 1 } as Project,
      ],
    })
    useSessionsStore.setState({
      byId: {
        kept: session('kept', '/kept', { permissionCount: 1 }),
        gone: session('gone', '/gone', { permissionCount: 1 }),
        run: session('run', '/gone', { status: 'running' }),
      },
    })
    const task = { status: 'running', needsYou: true, archivedAt: null }
    useTasksStore.setState({
      summaries: {
        t1: { ...task, id: 't1', projectPath: '/kept' },
        t2: { ...task, id: 't2', projectPath: '/gone' },
      } as never,
    })
    const hook = renderHook(() => useHostActivity())
    expect(activityOf(hook.result.current, null)).toEqual({ waiting: 2, running: 0 })
  })

  it('has no waiting dot for an offline computer (#8849)', () => {
    const waiting = new Map([[HOST_A, { waiting: 1, running: 0 }]])
    expect(waitingElsewhere(waiting, setHosts({ [HOST_A]: 'offline' }), null)).toBe(false)
    expect(waitingElsewhere(waiting, setHosts({ [HOST_A]: 'online' }), null)).toBe(true)
  })
})

describe('useHeadingSortScope', () => {
  it('reaches the shown online computers and their listed No project groups (#8850)', () => {
    setHosts({ [HOST_A]: 'online', [HOST_B]: 'online', [HOST_C]: 'offline' })
    const paths = ['/p', onHost(HOST_A, '/p'), onHost(HOST_B, '/p'), onHost(HOST_C, '/p')]
    const projects = paths.map((path) => ({ path, name: 'p', archivedAt: null }) as Project)
    useSessionsStore.setState({
      byId: {
        a: session('a', onHost(HOST_A, '/tmp/a'), { scratch: true }),
        b: session('b', onHost(HOST_B, '/tmp/b'), { scratch: true }),
        c: session('c', onHost(HOST_C, '/tmp/c'), { scratch: true }),
      },
    })
    const hosts = [null, HOST_A, HOST_C]
    const hook = renderHook(() =>
      useHeadingSortScope({ hosts, projects, statusMatches: null, pinned: false }),
    )
    expect(hook.result.current.projects.map((project) => project.path)).toEqual(paths.slice(0, 2))
    expect(hook.result.current.noProjectHosts).toEqual([HOST_A])
  })
})

describe('HostHover', () => {
  it('loads the repositories of a project once its card opens (#8848)', () => {
    const repository = { git: true, missing: false, source: 'discovered' }
    const project = {
      path: '/multi',
      name: 'multi',
      archivedAt: null,
      repositories: ['/multi/a', '/multi/b'].map((path) => ({ ...repository, path, name: path })),
    }
    useProjectsStore.setState({ projects: [project as never] })
    vi.useFakeTimers()
    try {
      const { getByText } = render(
        <HostHover>
          <div data-row-host="host:this-computer">
            <div data-project-row="/multi">row</div>
          </div>
        </HostHover>,
      )
      fireEvent.pointerOver(getByText('row'))
      expect(useGitStore.getState().repositoriesLoading['/multi']).toBeUndefined()
      act(() => vi.advanceTimersByTime(600))
      expect(useGitStore.getState().repositoriesLoading['/multi']).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
