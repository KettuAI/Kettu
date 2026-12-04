import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoProject, Project } from '@shared/agent-host'
import { onHost } from '@renderer/lib/host-paths'

const hostMock = vi.fn()
const hostAtMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
}))

import {
  canReorderPinnedProjects,
  pinnedFolderKey,
  pinnedFolders,
  reorderPinnedProjectOrder,
  useProjectsStore,
} from './projects'

const HOST_A = '0123456789abcdef0123456789abcdef'

function makeProject(path: string, overrides: Partial<Project> = {}): Project {
  return {
    path,
    name: path.split('/').pop() ?? path,
    missing: false,
    lastOpenedAt: 1,
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  hostMock.mockReset()
  hostAtMock.mockReset()
  useProjectsStore.setState({ projects: [], noProjects: {}, loaded: false, error: null })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('pinned project ordering', () => {
  it('detects pinned reorder support from local NoProject metadata', () => {
    expect(canReorderPinnedProjects(undefined)).toBe(false)
    expect(canReorderPinnedProjects({ pinnedAt: null })).toBe(false)
    expect(canReorderPinnedProjects({ pinnedAt: null, pinnedProjectOrder: null })).toBe(true)
    expect(canReorderPinnedProjects({ pinnedAt: null, pinnedProjectOrder: ['/a'] })).toBe(true)
  })

  it('orders pinned folders by pin time until a custom pinnedProjectOrder is saved', () => {
    const a = makeProject('/a', { pinnedAt: 10 })
    const b = makeProject('/b', { pinnedAt: 20 })
    const c = makeProject('/c', { pinnedAt: 30 })
    const archived = makeProject('/archived', { pinnedAt: 5, archivedAt: 50 })

    expect(
      pinnedFolders([c, a, b, archived], { '': { pinnedAt: 15, pinnedProjectOrder: null } }).map(
        pinnedFolderKey,
      ),
    ).toEqual(['/a', 'no-project', '/b', '/c'])

    // Custom order takes precedence, and newly pinned / unlisted folders append at the end by pinnedAt.
    const d = makeProject('/d', { pinnedAt: 40 })
    const e = makeProject('/e', { pinnedAt: 35 })
    expect(
      pinnedFolders([a, b, c, d, e, archived], {
        '': { pinnedAt: 15, pinnedProjectOrder: ['/c', 'no-project', '/a'] },
      }).map(pinnedFolderKey),
    ).toEqual(['/c', 'no-project', '/a', '/b', '/e', '/d'])
  })

  it('supports ordering pinned folders across local and remote hosts', () => {
    const localA = makeProject('/local/a', { pinnedAt: 10 })
    const localB = makeProject('/local/b', { pinnedAt: 30 })
    const remotePath = onHost(HOST_A, '/srv/app')
    const remote = makeProject(remotePath, { pinnedAt: 20 })
    const noProjects: Record<string, NoProject> = {
      '': { pinnedAt: null, pinnedProjectOrder: [remotePath, '/local/b', `no-project:${HOST_A}`] },
      [HOST_A]: { pinnedAt: 5 },
    }

    expect(
      pinnedFolders([localA, localB, remote], noProjects, [null, HOST_A]).map(pinnedFolderKey),
    ).toEqual([remotePath, '/local/b', `no-project:${HOST_A}`, '/local/a'])
  })

  it('computes reordered pinnedProjectOrder while preserving hidden entries', () => {
    // First drag when no custom order exists yet.
    expect(reorderPinnedProjectOrder(null, ['/a', '/b', '/c'], 2, 0)).toEqual(['/c', '/a', '/b'])
    expect(reorderPinnedProjectOrder(null, ['/a', '/b', '/c'], 0, 2)).toEqual(['/b', '/c', '/a'])

    // Moving visible local projects preserves filtered remote entries in place.
    const remoteA = onHost(HOST_A, '/srv/a')
    const remoteB = onHost(HOST_A, '/srv/b')
    expect(reorderPinnedProjectOrder([remoteA, '/a', remoteB, '/b'], ['/a', '/b'], 1, 0)).toEqual([
      remoteA,
      '/b',
      '/a',
      remoteB,
    ])
    expect(reorderPinnedProjectOrder([remoteA, '/a', remoteB, '/b'], ['/a', '/b'], 0, 1)).toEqual([
      remoteA,
      remoteB,
      '/b',
      '/a',
    ])

    // Unlisted visible folders are included in the resulting order.
    expect(reorderPinnedProjectOrder(['/a', '/b'], ['/a', '/b', '/c', '/d'], 2, 1)).toEqual([
      '/a',
      '/c',
      '/b',
      '/d',
    ])

    // No-op or out-of-bounds indices return null.
    expect(reorderPinnedProjectOrder(['/a', '/b'], ['/a', '/b'], 0, 0)).toBeNull()
    expect(reorderPinnedProjectOrder(['/a', '/b'], ['/a', '/b'], -1, 1)).toBeNull()
    expect(reorderPinnedProjectOrder(['/a', '/b'], ['/a', '/b'], 0, 2)).toBeNull()
  })

  it('updates local pinnedProjectOrder optimistically and rolls back on failure', async () => {
    useProjectsStore.setState({
      noProjects: { '': { pinnedAt: null, pinnedProjectOrder: ['/a', '/b'] } },
    })

    let resolveRequest!: () => void
    hostAtMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRequest = resolve
      }),
    )

    const pending = useProjectsStore.getState().setPinnedProjectOrder(['/b', '/a'])
    expect(useProjectsStore.getState().noProjects['']?.pinnedProjectOrder).toEqual(['/b', '/a'])
    expect(hostAtMock).toHaveBeenCalledWith(null, 'projects.setPinnedOrder', {
      order: ['/b', '/a'],
    })
    resolveRequest()
    await pending

    hostAtMock.mockRejectedValueOnce(new Error('disk full'))
    await expect(useProjectsStore.getState().setPinnedProjectOrder(['/a', '/b'])).rejects.toThrow(
      'disk full',
    )
    expect(useProjectsStore.getState().noProjects['']?.pinnedProjectOrder).toEqual(['/b', '/a'])
  })

  it('prunes remote projects from local pinnedProjectOrder on archive and remove', async () => {
    const remotePath = onHost(HOST_A, '/srv/app')
    const remoteProject = makeProject(remotePath, { pinnedAt: 10 })
    useProjectsStore.setState({
      projects: [remoteProject],
      noProjects: { '': { pinnedAt: null, pinnedProjectOrder: [remotePath, '/local/a'] } },
    })
    hostMock.mockResolvedValueOnce({ ...remoteProject, pinnedAt: null, archivedAt: 20 })
    hostAtMock.mockResolvedValue(undefined)

    await useProjectsStore.getState().archive(remotePath)
    expect(hostAtMock).toHaveBeenCalledWith(null, 'projects.setPinnedOrder', {
      order: ['/local/a'],
    })

    const remotePath2 = onHost(HOST_A, '/srv/other')
    useProjectsStore.setState({
      projects: [makeProject(remotePath2, { pinnedAt: 12 })],
      noProjects: { '': { pinnedAt: null, pinnedProjectOrder: [remotePath2] } },
    })
    hostMock.mockResolvedValueOnce(undefined)

    await useProjectsStore.getState().remove(remotePath2)
    expect(hostAtMock).toHaveBeenCalledWith(null, 'projects.setPinnedOrder', {
      order: [],
    })
  })
})
