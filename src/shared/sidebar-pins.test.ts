import { describe, expect, it } from 'vitest'
import {
  hasMultiHostHeadings,
  isSidebarPinsMode,
  partitionSidebarPins,
  pinsUnderHostHeadings,
  readSidebarPinsMode,
  resolvePinnedProjectChip,
  resolveSidebarPinsPlacement,
  shouldAutoExpandPinnedGroup,
  type SidebarPinProjectItem,
  type SidebarPinSessionItem,
  type SidebarPinTaskItem,
} from './sidebar-pins'

interface TestProject extends SidebarPinProjectItem {
  hostId: string | null
}

interface TestSession extends SidebarPinSessionItem {
  hostId: string | null
}

interface TestTask extends SidebarPinTaskItem {
  hostId: string | null
}

function hostOfPath(path: string): string | null {
  const match = /^host:([^:]+):/.exec(path)
  return match ? match[1]! : null
}

describe('sidebar pins mode validation and placement', () => {
  it('validates and normalizes persisted sidebarPins values', () => {
    expect(isSidebarPinsMode('byHost')).toBe(true)
    expect(isSidebarPinsMode('global')).toBe(true)
    expect(isSidebarPinsMode('top')).toBe(false)
    expect(isSidebarPinsMode(null)).toBe(false)

    expect(readSidebarPinsMode('global')).toBe('global')
    expect(readSidebarPinsMode('byHost')).toBe('byHost')
    expect(readSidebarPinsMode('invalid')).toBe('byHost')
    expect(readSidebarPinsMode(undefined)).toBe('byHost')
  })

  it('resolves placement across single-host, filtered, and multi-host views', () => {
    expect(hasMultiHostHeadings(null)).toBe(false)
    expect(hasMultiHostHeadings(undefined)).toBe(false)
    expect(hasMultiHostHeadings([])).toBe(false)
    expect(hasMultiHostHeadings([null])).toBe(false)
    expect(hasMultiHostHeadings(['remote-1'])).toBe(false)
    expect(hasMultiHostHeadings([null, 'remote-1'])).toBe(true)

    // Single-host and single-filtered-host views always place pins in the top Pinned group.
    expect(resolveSidebarPinsPlacement({ hosts: null, sidebarPins: 'byHost' })).toBe('top')
    expect(resolveSidebarPinsPlacement({ hosts: [null], sidebarPins: 'byHost' })).toBe('top')
    expect(resolveSidebarPinsPlacement({ hosts: ['remote-1'], sidebarPins: 'byHost' })).toBe('top')

    // Multi-host views switch cleanly between per-host and global top placement.
    expect(resolveSidebarPinsPlacement({ hosts: [null, 'remote-1'], sidebarPins: 'byHost' })).toBe(
      'byHost',
    )
    expect(resolveSidebarPinsPlacement({ hosts: [null, 'remote-1'], sidebarPins: 'global' })).toBe(
      'top',
    )

    expect(pinsUnderHostHeadings([null, 'remote-1'], 'byHost')).toBe(true)
    expect(pinsUnderHostHeadings([null, 'remote-1'], 'global')).toBe(false)
    expect(pinsUnderHostHeadings([null, 'remote-1'], false)).toBe(true)
    expect(pinsUnderHostHeadings([null, 'remote-1'], true)).toBe(false)
    expect(pinsUnderHostHeadings([null], 'byHost')).toBe(false)
  })

  it('auto-expands the top-level Pinned group only when switching from byHost to global', () => {
    expect(shouldAutoExpandPinnedGroup('byHost', 'global')).toBe(true)
    expect(shouldAutoExpandPinnedGroup('global', 'global')).toBe(false)
    expect(shouldAutoExpandPinnedGroup('global', 'byHost')).toBe(false)
    expect(shouldAutoExpandPinnedGroup('byHost', 'byHost')).toBe(false)
  })
})

describe('resolvePinnedProjectChip', () => {
  it('returns the trimmed project chip data for pinned project rows and hides it for scratch or unshown rows', () => {
    expect(
      resolvePinnedProjectChip({
        showProject: true,
        scratch: false,
        projectName: '  Kettu  ',
      }),
    ).toEqual({ name: 'Kettu', away: false })

    expect(
      resolvePinnedProjectChip({
        showProject: true,
        scratch: false,
        projectName: 'RemoteRepo',
        away: true,
      }),
    ).toEqual({ name: 'RemoteRepo', away: true })

    // No-project (scratch) sessions never show a project chip.
    expect(
      resolvePinnedProjectChip({
        showProject: true,
        scratch: true,
        projectName: 'No project',
      }),
    ).toBeNull()

    // Non-pinned rows and missing/blank project names show no chip.
    expect(
      resolvePinnedProjectChip({
        showProject: false,
        scratch: false,
        projectName: 'Kettu',
      }),
    ).toBeNull()
    expect(
      resolvePinnedProjectChip({
        showProject: true,
        scratch: false,
        projectName: '   ',
      }),
    ).toBeNull()
    expect(
      resolvePinnedProjectChip({
        showProject: true,
        scratch: false,
        projectName: undefined,
      }),
    ).toBeNull()
  })
})

describe('partitionSidebarPins', () => {
  const projects: TestProject[] = [
    { path: '/local/alpha', pinnedAt: 10, archivedAt: null, hostId: null },
    { path: '/local/unpinned', pinnedAt: null, archivedAt: null, hostId: null },
    { path: '/local/archived', pinnedAt: 15, archivedAt: 99, hostId: null },
    { path: 'host:r1:/srv/beta', pinnedAt: 20, archivedAt: null, hostId: 'r1' },
    { path: 'host:r2:/srv/gamma', pinnedAt: 30, archivedAt: null, hostId: 'r2' },
  ]

  const archivedPaths = new Set(['/local/archived'])

  const sessions: TestSession[] = [
    {
      id: 's-local-global',
      pinnedAt: 100,
      scratch: false,
      projectPath: '/local/unpinned',
      hostId: null,
    },
    {
      id: 's-local-project-pin',
      pinnedAt: 110,
      pinScope: 'project',
      scratch: false,
      projectPath: '/local/unpinned',
      hostId: null,
    },
    {
      id: 's-local-archived',
      pinnedAt: 120,
      archivedAt: 200,
      scratch: false,
      projectPath: '/local/unpinned',
      hostId: null,
    },
    {
      id: 's-in-archived-project',
      pinnedAt: 130,
      scratch: false,
      projectPath: '/local/archived',
      hostId: null,
    },
    {
      id: 's-r1-global',
      pinnedAt: 140,
      scratch: false,
      projectPath: 'host:r1:/srv/other',
      hostId: 'r1',
    },
    {
      id: 's-r2-global',
      pinnedAt: 150,
      scratch: false,
      projectPath: 'host:r2:/srv/other',
      hostId: 'r2',
    },
  ]

  const tasks: TestTask[] = [
    { id: 't-local', pinnedAt: 50, archivedAt: null, projectPath: '/local/unpinned', hostId: null },
    {
      id: 't-local-archived-owner',
      pinnedAt: 60,
      archivedAt: null,
      projectPath: '/local/archived',
      hostId: null,
    },
    {
      id: 't-local-archived',
      pinnedAt: 70,
      archivedAt: 500,
      projectPath: '/local/unpinned',
      hostId: null,
    },
    { id: 't-r1', pinnedAt: 80, archivedAt: null, projectPath: 'host:r1:/srv/beta', hostId: 'r1' },
  ]

  const runPartition = (
    hosts: readonly (string | null)[] | null,
    sidebarPins: 'byHost' | 'global',
  ) =>
    partitionSidebarPins({
      hosts,
      sidebarPins,
      projects,
      sessions,
      tasks,
      pinnedNoProjectHosts: [null, 'r2'],
      hostOfPath,
      hostOfSession: (session) => session.hostId,
      isSessionInArchivedProject: (session) => archivedPaths.has(session.projectPath),
      isPathInArchivedProject: (path) => archivedPaths.has(path),
    })

  it('places visible pins under each host in byHost mode and excludes archived/project-scoped items', () => {
    const layout = runPartition([null, 'r1'], 'byHost')
    expect(layout.placement).toBe('byHost')
    expect(layout.top).toEqual({
      projects: [],
      noProjectHosts: [],
      sessions: [],
      tasks: [],
    })
    expect(layout.byHost).toHaveLength(2)

    const [localBucket, r1Bucket] = layout.byHost
    expect(localBucket!.hostId).toBe(null)
    expect(localBucket!.projects.map((p) => p.path)).toEqual(['/local/alpha'])
    expect(localBucket!.noProjectPinned).toBe(true)
    expect(localBucket!.sessions.map((s) => s.id)).toEqual(['s-local-global'])
    expect(localBucket!.tasks.map((t) => t.id)).toEqual(['t-local'])

    expect(r1Bucket!.hostId).toBe('r1')
    expect(r1Bucket!.projects.map((p) => p.path)).toEqual(['host:r1:/srv/beta'])
    expect(r1Bucket!.noProjectPinned).toBe(false)
    expect(r1Bucket!.sessions.map((s) => s.id)).toEqual(['s-r1-global'])
    expect(r1Bucket!.tasks.map((t) => t.id)).toEqual(['t-r1'])
  })

  it('collects all shown hosts pins into the top group when switched to global mode', () => {
    const layout = runPartition([null, 'r1'], 'global')
    expect(layout.placement).toBe('top')
    expect(layout.top.projects.map((p) => p.path)).toEqual(['/local/alpha', 'host:r1:/srv/beta'])
    expect(layout.top.noProjectHosts).toEqual([null])
    expect(layout.top.sessions.map((s) => s.id)).toEqual(['s-local-global', 's-r1-global'])
    expect(layout.top.tasks.map((t) => t.id)).toEqual(['t-local', 't-r1'])
    expect(layout.byHost).toEqual([
      { hostId: null, projects: [], noProjectPinned: false, sessions: [], tasks: [] },
      { hostId: 'r1', projects: [], noProjectPinned: false, sessions: [], tasks: [] },
    ])
  })

  it('uses top placement when filtered to a single host even if sidebarPins is byHost', () => {
    const layout = runPartition(['r1'], 'byHost')
    expect(layout.placement).toBe('top')
    expect(layout.top.projects.map((p) => p.path)).toEqual(['host:r1:/srv/beta'])
    expect(layout.top.noProjectHosts).toEqual([])
    expect(layout.top.sessions.map((s) => s.id)).toEqual(['s-r1-global'])
    expect(layout.top.tasks.map((t) => t.id)).toEqual(['t-r1'])
  })
})
