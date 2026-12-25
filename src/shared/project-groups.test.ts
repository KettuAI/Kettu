import { describe, expect, it, vi } from 'vitest'
import enSidebar from './locales/en/sidebar.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import { PortRequestError } from './port-rpc'
import {
  aggregateProjectGroupStatus,
  createProjectGroupFlow,
  dissolveProjectGroup,
  isValidProjectGroupId,
  MAX_PROJECT_GROUP_ID,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
  normalizeProjectGroupNameKey,
  normalizeReorderedGroups,
  parseProjectGroups,
  partitionProjectsByGroup,
  projectGroupCollapseKey,
  reorderProjectGroupIds,
  resolveProjectDropPlan,
  resolveProjectGroupEmptyState,
  restoreOrderByNeighbors,
  sanitizeProjectGroupId,
  validateProjectGroupName,
  type ProjectGroup,
  type ProjectGroupStatusCounts,
} from './project-groups'

const zeroCounts = (
  overrides: Partial<ProjectGroupStatusCounts> = {},
): ProjectGroupStatusCounts => ({
  waiting: 0,
  failed: 0,
  running: 0,
  interrupted: 0,
  starting: 0,
  unread: 0,
  ...overrides,
})

describe('project-groups validation & parsing', () => {
  it('trims and validates group names cleanly', () => {
    expect(validateProjectGroupName('  AI Tools  ')).toEqual({ ok: true, name: 'AI Tools' })
    expect(validateProjectGroupName('游戏项目')).toEqual({ ok: true, name: '游戏项目' })
    expect(validateProjectGroupName('')).toEqual({ ok: false, reason: 'empty' })
    expect(validateProjectGroupName('   \t\n  ')).toEqual({ ok: false, reason: 'empty' })
    expect(validateProjectGroupName('bad\0name')).toEqual({ ok: false, reason: 'invalid' })
    expect(validateProjectGroupName(42)).toEqual({ ok: false, reason: 'invalid' })
    expect(validateProjectGroupName('x'.repeat(MAX_PROJECT_GROUP_NAME))).toEqual({
      ok: true,
      name: 'x'.repeat(MAX_PROJECT_GROUP_NAME),
    })
    expect(validateProjectGroupName('x'.repeat(MAX_PROJECT_GROUP_NAME + 1))).toEqual({
      ok: false,
      reason: 'too_long',
    })
  })

  it('validates group ids and normalizes portable group name keys', () => {
    expect(isValidProjectGroupId('grp-1')).toBe(true)
    expect(isValidProjectGroupId('a'.repeat(MAX_PROJECT_GROUP_ID))).toBe(true)
    expect(isValidProjectGroupId('a'.repeat(MAX_PROJECT_GROUP_ID + 1))).toBe(false)
    expect(isValidProjectGroupId('')).toBe(false)
    expect(isValidProjectGroupId('has space')).toBe(false)
    expect(isValidProjectGroupId('bad\0id')).toBe(false)
    expect(isValidProjectGroupId(null)).toBe(false)

    expect(normalizeProjectGroupNameKey('  AI Tools ')).toBe('ai tools')
    expect(normalizeProjectGroupNameKey('cafe\u0301')).toBe('caf\u00e9')
  })

  it('parses persisted projectGroups leniently, deduplicates, sorts by order, and caps count', () => {
    const parsed = parseProjectGroups([
      { id: 'g2', name: '  Games ', order: 2 },
      { id: 'g1', name: 'AI Tools', order: 0 },
      { id: 'g2', name: 'Duplicate Games', order: 1 },
      { id: '', name: 'Missing id', order: 3 },
      { id: 'bad id', name: 'Whitespace id', order: 4 },
      { id: 'g3', name: '   ', order: 5 },
      { id: 'g4', name: 'No Order' },
      'not-an-object',
      null,
    ])
    expect(parsed).toEqual([
      { id: 'g1', name: 'AI Tools', order: 0 },
      { id: 'g2', name: 'Games', order: 1 },
      { id: 'g4', name: 'No Order', order: 2 },
    ])

    const oversized = Array.from({ length: MAX_PROJECT_GROUPS + 15 }, (_, index) => ({
      id: `g-${index}`,
      name: `Group ${index}`,
      order: index,
    }))
    expect(parseProjectGroups(oversized)).toHaveLength(MAX_PROJECT_GROUPS)
    expect(parseProjectGroups('invalid')).toEqual([])
  })

  it('sanitizes project groupIds against valid group sets and builds host-scoped collapse keys', () => {
    const valid = new Set(['g1', 'g2'])
    expect(sanitizeProjectGroupId('g1', valid)).toBe('g1')
    expect(sanitizeProjectGroupId('deleted', valid)).toBeUndefined()
    expect(sanitizeProjectGroupId('', valid)).toBeUndefined()
    expect(sanitizeProjectGroupId(123, valid)).toBeUndefined()

    expect(projectGroupCollapseKey(null, 'g1')).toBe('project-group:g1')
    expect(projectGroupCollapseKey('host-abc', 'g1')).toBe('project-group:host-abc:g1')
    expect(projectGroupCollapseKey(null, 'g1')).not.toBe(projectGroupCollapseKey('host-abc', 'g1'))
  })
})

describe('project-groups partitioning & dissolve', () => {
  const groups: ProjectGroup[] = [
    { id: 'g-seo', name: 'SEO', order: 1 },
    { id: 'g-ai', name: 'AI Tools', order: 0 },
    { id: 'g-empty', name: 'Templates', order: 2 },
  ]
  const projects = [
    { path: '/a', name: 'a', groupId: 'g-ai' },
    { path: '/b', name: 'b' },
    { path: '/c', name: 'c', groupId: 'g-seo' },
    { path: '/d', name: 'd', groupId: 'g-ai' },
    { path: '/e', name: 'e', groupId: 'orphaned-id' },
  ]

  it('keeps flat ungrouped projects untouched when zero groups exist', () => {
    const res = partitionProjectsByGroup(projects, [])
    expect(res.grouped).toEqual([])
    expect(res.ungrouped).toEqual(projects)
  })

  it('partitions projects by group display order and falls back orphaned groupIds to ungrouped', () => {
    const res = partitionProjectsByGroup(projects, groups)
    expect(res.grouped.map((section) => section.group.id)).toEqual(['g-ai', 'g-seo', 'g-empty'])
    expect(res.grouped[0]?.projects.map((p) => p.path)).toEqual(['/a', '/d'])
    expect(res.grouped[1]?.projects.map((p) => p.path)).toEqual(['/c'])
    expect(res.grouped[2]?.projects).toEqual([])
    expect(res.ungrouped.map((p) => p.path)).toEqual(['/b', '/e'])
  })

  it('dissolves a group without deleting any projects and clears only member groupIds', () => {
    const dissolved = dissolveProjectGroup(groups, projects, 'g-ai')
    expect(dissolved.groups).toEqual([
      { id: 'g-seo', name: 'SEO', order: 0 },
      { id: 'g-empty', name: 'Templates', order: 1 },
    ])
    // Every project stays present in the same order; only former g-ai members have groupId removed.
    expect(dissolved.projects).toEqual([
      { path: '/a', name: 'a' },
      { path: '/b', name: 'b' },
      { path: '/c', name: 'c', groupId: 'g-seo' },
      { path: '/d', name: 'd' },
      { path: '/e', name: 'e', groupId: 'orphaned-id' },
    ])
  })
})

describe('project-groups reordering & drag/drop planning', () => {
  const groups: ProjectGroup[] = [
    { id: 'g1', name: 'AI', order: 0 },
    { id: 'g2', name: 'Games', order: 1 },
    { id: 'g3', name: 'SEO', order: 2 },
  ]

  it('normalizes reordered groups and keeps omitted groups in prior relative order', () => {
    expect(normalizeReorderedGroups(groups, ['g3', 'unknown', 'g3', 'g1'])).toEqual([
      { id: 'g3', name: 'SEO', order: 0 },
      { id: 'g1', name: 'AI', order: 1 },
      { id: 'g2', name: 'Games', order: 2 },
    ])
  })

  it('computes group reorder IDs and rejects no-op drags', () => {
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'g3', 'g1', 'before')).toEqual([
      'g3',
      'g1',
      'g2',
    ])
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'g1', 'g2', 'after')).toEqual([
      'g2',
      'g1',
      'g3',
    ])
    // No-op moves return null.
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'g1', 'g2', 'before')).toBeNull()
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'g2', 'g1', 'after')).toBeNull()
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'g1', 'g1', 'before')).toBeNull()
    expect(reorderProjectGroupIds(['g1', 'g2', 'g3'], 'missing', 'g1', 'before')).toBeNull()
  })

  it('restores a dissolved group near its previous neighbors without disturbing other edits', () => {
    // Unchanged list: restores exact slot for first, middle, and last group.
    expect(
      restoreOrderByNeighbors(['g2', 'g3', 'g1-new'], 'g1-new', ['g1', 'g2', 'g3'], 'g1'),
    ).toEqual(['g1-new', 'g2', 'g3'])
    expect(
      restoreOrderByNeighbors(['g1', 'g3', 'g2-new'], 'g2-new', ['g1', 'g2', 'g3'], 'g2'),
    ).toEqual(['g1', 'g2-new', 'g3'])
    expect(
      restoreOrderByNeighbors(['g1', 'g2', 'g3-new'], 'g3-new', ['g1', 'g2', 'g3'], 'g3'),
    ).toEqual(['g1', 'g2', 'g3-new'])

    // Other groups reordered before undo: places next to surviving preceding neighbor, preserving user order.
    expect(
      restoreOrderByNeighbors(
        ['g1', 'g4', 'g3', 'g2-new'],
        'g2-new',
        ['g1', 'g2', 'g3', 'g4'],
        'g2',
      ),
    ).toEqual(['g1', 'g2-new', 'g4', 'g3'])

    // Preceding neighbor deleted before undo: falls back to closest surviving following neighbor.
    expect(
      restoreOrderByNeighbors(['g3', 'g4', 'g2-new'], 'g2-new', ['g1', 'g2', 'g3', 'g4'], 'g2'),
    ).toEqual(['g2-new', 'g3', 'g4'])

    // New group added before undo: restores next to neighbor without disturbing the new group.
    expect(
      restoreOrderByNeighbors(['g1', 'g3', 'g5', 'g2-new'], 'g2-new', ['g1', 'g2', 'g3'], 'g2'),
    ).toEqual(['g1', 'g2-new', 'g3', 'g5'])

    // Works when restoredId is not yet in currentIds (e.g. restoring into pinnedProjectOrder).
    expect(
      restoreOrderByNeighbors(['p-a', 'p-b'], 'pg-new', ['p-a', 'pg-old', 'p-b'], 'pg-old'),
    ).toEqual(['p-a', 'pg-new', 'p-b'])

    // All prior neighbors removed: first item returns to start; last item stays at end.
    expect(restoreOrderByNeighbors(['g5', 'g1-new'], 'g1-new', ['g1', 'g2'], 'g1')).toEqual([
      'g1-new',
      'g5',
    ])
    expect(restoreOrderByNeighbors(['g5', 'g2-new'], 'g2-new', ['g1', 'g2'], 'g2')).toEqual([
      'g5',
      'g2-new',
    ])
  })

  it('resolves project drag/drop plans into groups, across groups, out to ungrouped, and within sections', () => {
    const projects = [
      { path: '/p1', groupId: 'g1' },
      { path: '/p2', groupId: 'g1' },
      { path: '/p3', groupId: 'g2' },
      { path: '/u1' },
      { path: '/u2' },
    ]

    // Ungrouped -> onto group header moves into group at end.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/u1',
        target: { kind: 'into-group', groupId: 'g1' },
      }),
    ).toEqual({ before: null, groupId: 'g1' })

    // Dropping onto header of its OWN group is a no-op.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p1',
        target: { kind: 'into-group', groupId: 'g1' },
      }),
    ).toBeNull()

    // Grouped -> onto different group header (including empty group g3).
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p1',
        target: { kind: 'into-group', groupId: 'g3' },
      }),
    ).toEqual({ before: null, groupId: 'g3' })

    // Grouped -> out to ungrouped drop zone.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p2',
        target: { kind: 'to-ungrouped' },
      }),
    ).toEqual({ before: null, groupId: null })

    // Already ungrouped -> to-ungrouped is a no-op.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/u1',
        target: { kind: 'to-ungrouped' },
      }),
    ).toBeNull()

    // Reorder within same group: move /p2 before /p1.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p2',
        target: {
          kind: 'project-slot',
          targetPath: '/p1',
          targetGroupId: 'g1',
          position: 'before',
        },
      }),
    ).toEqual({ before: '/p1', groupId: 'g1' })

    // No-op within same group: /p1 before /p2 is already its position.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p1',
        target: {
          kind: 'project-slot',
          targetPath: '/p2',
          targetGroupId: 'g1',
          position: 'before',
        },
      }),
    ).toBeNull()

    // Move across groups at an explicit slot: /u2 before /p2 inside g1.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/u2',
        target: {
          kind: 'project-slot',
          targetPath: '/p2',
          targetGroupId: 'g1',
          position: 'before',
        },
      }),
    ).toEqual({ before: '/p2', groupId: 'g1' })

    // Move /p1 after /u1 in ungrouped -> inserts before /u2 with groupId: null.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p1',
        target: {
          kind: 'project-slot',
          targetPath: '/u1',
          targetGroupId: null,
          position: 'after',
        },
      }),
    ).toEqual({ before: '/u2', groupId: null })

    // Move /p1 after /u2 (last ungrouped) -> before: null, groupId: null.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/p1',
        target: {
          kind: 'project-slot',
          targetPath: '/u2',
          targetGroupId: null,
          position: 'after',
        },
      }),
    ).toEqual({ before: null, groupId: null })

    // Invalid group / unknown project returns null.
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/missing',
        target: { kind: 'into-group', groupId: 'g1' },
      }),
    ).toBeNull()
    expect(
      resolveProjectDropPlan({
        projects,
        groups,
        draggedPath: '/u1',
        target: { kind: 'into-group', groupId: 'no-such-group' },
      }),
    ).toBeNull()
  })
})

describe('project-groups collapsed status aggregation', () => {
  it('returns null when empty or all member projects are idle', () => {
    expect(aggregateProjectGroupStatus([])).toBeNull()
    expect(aggregateProjectGroupStatus([null, undefined, zeroCounts()])).toBeNull()
  })

  it('aggregates counts across projects and surfaces waiting + running simultaneously', () => {
    const summary = aggregateProjectGroupStatus([
      zeroCounts({ running: 2, unread: 1 }),
      zeroCounts({ waiting: 1, failed: 1 }),
      null,
    ])
    expect(summary).toEqual({
      kind: 'waiting',
      counts: {
        waiting: 1,
        failed: 1,
        running: 2,
        background: 0,
        interrupted: 0,
        starting: 0,
        unread: 1,
      },
      hasWaiting: true,
      hasRunning: true,
    })
  })

  it('prioritizes running, starting, and background activity ahead of historical failed, interrupted, and unread items', () => {
    expect(aggregateProjectGroupStatus([zeroCounts({ unread: 3 })])?.kind).toBe('unread')
    expect(aggregateProjectGroupStatus([zeroCounts({ interrupted: 1, unread: 2 })])?.kind).toBe(
      'interrupted',
    )
    expect(aggregateProjectGroupStatus([zeroCounts({ failed: 1, interrupted: 2 })])?.kind).toBe(
      'failed',
    )
    expect(
      aggregateProjectGroupStatus([zeroCounts({ background: 1, failed: 2, unread: 1 })]),
    ).toMatchObject({
      kind: 'background',
      hasWaiting: false,
      hasRunning: true,
    })
    expect(
      aggregateProjectGroupStatus([zeroCounts({ starting: 1, background: 2, failed: 2 })]),
    ).toMatchObject({
      kind: 'starting',
      hasWaiting: false,
      hasRunning: true,
    })
    expect(aggregateProjectGroupStatus([zeroCounts({ failed: 1, running: 2 })])?.kind).toBe(
      'running',
    )
    expect(aggregateProjectGroupStatus([zeroCounts({ waiting: 1, running: 2 })])?.kind).toBe(
      'waiting',
    )
    expect(aggregateProjectGroupStatus([zeroCounts({ waiting: 1, failed: 2 })])?.kind).toBe(
      'waiting',
    )
  })
})

describe('createProjectGroupFlow rollback & idempotent retry', () => {
  const portErr = (code: 'host_offline' | 'not_found' | 'internal', message: string) =>
    new PortRequestError({ code, message })

  function makeHarness() {
    let nextId = 1
    const groups = new Map<string, ProjectGroup>()
    const assigned: Array<{ groupId: string }> = []

    const createGroup = vi.fn(async (name: string): Promise<ProjectGroup> => {
      const group: ProjectGroup = {
        id: `grp-${nextId++}`,
        name: name.trim(),
        order: groups.size,
      }
      groups.set(group.id, group)
      return { ...group }
    })

    const renameGroup = vi.fn(async (id: string, name: string): Promise<ProjectGroup> => {
      const existing = groups.get(id)
      if (!existing) throw portErr('not_found', 'Project group not found')
      const updated: ProjectGroup = { ...existing, name: name.trim() }
      groups.set(id, updated)
      return { ...updated }
    })

    const deleteGroup = vi.fn(async (id: string): Promise<void> => {
      if (!groups.has(id)) throw portErr('not_found', 'Project group not found')
      groups.delete(id)
    })

    const assignProject = vi.fn(async (groupId: string): Promise<void> => {
      if (!groups.has(groupId)) throw portErr('not_found', 'Project group not found')
      assigned.push({ groupId })
    })

    return { groups, assigned, createGroup, renameGroup, deleteGroup, assignProject }
  }

  it('rolls back the newly created empty group immediately when move fails while host is reachable', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('internal', 'Failed to update project'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('AI Tools')).rejects.toThrow('Failed to update project')
    expect(h.createGroup).toHaveBeenCalledTimes(1)
    expect(h.deleteGroup).toHaveBeenCalledWith('grp-1')
    expect(h.groups.size).toBe(0)
    expect(flow.pendingGroup()).toBeNull()

    // Retrying creates cleanly and assigns without leaving duplicates.
    const created = await flow.submit('AI Tools')
    expect(created).toEqual({ id: 'grp-2', name: 'AI Tools', order: 0 })
    expect(h.groups.size).toBe(1)
    expect(h.assigned).toEqual([{ groupId: 'grp-2' }])
    expect(flow.pendingGroup()).toBeNull()
  })

  it('reuses the pending group ID on retry when both move and rollback fail (host disconnect)', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    // First attempt: create succeeds, then host disconnects before move & rollback.
    await expect(flow.submit('AI Tools')).rejects.toThrow('Host disconnected')
    expect(h.createGroup).toHaveBeenCalledTimes(1)
    expect(h.deleteGroup).toHaveBeenCalledTimes(1)
    expect(flow.pendingGroup()).toEqual({ id: 'grp-1', name: 'AI Tools', order: 0 })
    expect(h.groups.size).toBe(1)

    // Host reconnects; retrying with the same name reuses grp-1 without calling createGroup again.
    const result = await flow.submit('AI Tools')
    expect(result).toEqual({ id: 'grp-1', name: 'AI Tools', order: 0 })
    expect(h.createGroup).toHaveBeenCalledTimes(1)
    expect(h.renameGroup).not.toHaveBeenCalled()
    expect(h.groups.size).toBe(1)
    expect(h.assigned).toEqual([{ groupId: 'grp-1' }])
    expect(flow.pendingGroup()).toBeNull()
  })

  it('renames the pending group in place when the user edits the name before retrying', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('Draft Group')).rejects.toThrow('Host disconnected')
    expect(flow.pendingGroup()?.name).toBe('Draft Group')

    // User renames to "Final Group" and retries: renames grp-1 instead of creating a second group.
    const result = await flow.submit('Final Group')
    expect(result).toEqual({ id: 'grp-1', name: 'Final Group', order: 0 })
    expect(h.createGroup).toHaveBeenCalledTimes(1)
    expect(h.renameGroup).toHaveBeenCalledWith('grp-1', 'Final Group')
    expect([...h.groups.values()]).toEqual([{ id: 'grp-1', name: 'Final Group', order: 0 }])
    expect(h.assigned).toEqual([{ groupId: 'grp-1' }])
    expect(flow.pendingGroup()).toBeNull()
  })

  it('cleans up an unrolled-back empty pending group on cancel and is idempotent', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('Orphan')).rejects.toThrow('Host disconnected')
    expect(h.groups.size).toBe(1)

    // Host reconnects and user cancels the dialog -> pending empty group is removed.
    await flow.cancel()
    await flow.cancel()
    expect(h.deleteGroup).toHaveBeenCalledTimes(2)
    expect(h.groups.size).toBe(0)
    expect(flow.pendingGroup()).toBeNull()
  })

  it('does not delete the pending group on cancel if another project already entered it', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    let empty = true

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
      isGroupEmpty: () => empty,
    })

    await expect(flow.submit('Shared')).rejects.toThrow('Host disconnected')
    empty = false
    await flow.cancel()
    expect(h.deleteGroup).toHaveBeenCalledTimes(1)
    expect(h.groups.size).toBe(1)
    expect(flow.pendingGroup()).toBeNull()
  })

  it('recreates the group cleanly when the pending group was deleted externally before retry', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('AI Tools')).rejects.toThrow('Host disconnected')
    // Another client deleted grp-1 while the dialog stayed open.
    h.groups.delete('grp-1')

    const result = await flow.submit('AI Tools')
    expect(result).toEqual({ id: 'grp-2', name: 'AI Tools', order: 0 })
    expect(h.createGroup).toHaveBeenCalledTimes(2)
    expect(h.groups.size).toBe(1)
    expect(h.assigned).toEqual([{ groupId: 'grp-2' }])
    expect(flow.pendingGroup()).toBeNull()
  })

  it('rolls back instead of recreating when assignProject fails with not_found because the project is missing', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.assignProject.mockRejectedValueOnce(portErr('not_found', 'Project not found'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('AI Tools')).rejects.toThrow('Host disconnected')
    await expect(flow.submit('AI Tools')).rejects.toThrow('Project not found')
    // Probe saw grp-1 still exists, so it rolled back grp-1 and never created grp-2.
    expect(h.createGroup).toHaveBeenCalledTimes(1)
    expect(h.renameGroup).toHaveBeenCalledWith('grp-1', 'AI Tools')
    expect(h.groups.size).toBe(0)
    expect(flow.pendingGroup()).toBeNull()
  })

  it('recreates on rename when the pending group disappeared externally', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    await expect(flow.submit('Old Name')).rejects.toThrow('Host disconnected')
    h.groups.delete('grp-1')

    const result = await flow.submit('New Name')
    expect(result).toEqual({ id: 'grp-2', name: 'New Name', order: 0 })
    expect(h.createGroup).toHaveBeenCalledTimes(2)
    expect(h.groups.size).toBe(1)
    expect(h.assigned).toEqual([{ groupId: 'grp-2' }])
  })

  it('drops stale pending group immediately when local cache reports groupExists=false', async () => {
    const h = makeHarness()
    h.assignProject.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))
    h.deleteGroup.mockRejectedValueOnce(portErr('host_offline', 'Host disconnected'))

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
      groupExists: (id) => h.groups.has(id),
    })

    await expect(flow.submit('Cached')).rejects.toThrow('Host disconnected')
    h.groups.delete('grp-1')

    const result = await flow.submit('Cached')
    expect(result).toEqual({ id: 'grp-2', name: 'Cached', order: 0 })
    expect(h.renameGroup).not.toHaveBeenCalled()
    expect(h.createGroup).toHaveBeenCalledTimes(2)
  })

  it('rolls back without assigning if cancelled while createGroup is in flight', async () => {
    const h = makeHarness()
    let resolveCreate!: (group: ProjectGroup) => void
    h.createGroup.mockImplementationOnce(
      () =>
        new Promise<ProjectGroup>((resolve) => {
          resolveCreate = resolve
        }),
    )

    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
      assignProject: h.assignProject,
    })

    const submitPromise = flow.submit('In Flight')
    await flow.cancel()

    const created: ProjectGroup = { id: 'grp-1', name: 'In Flight', order: 0 }
    h.groups.set(created.id, created)
    resolveCreate(created)

    await expect(submitPromise).rejects.toThrow('Project group creation was cancelled')
    expect(h.assignProject).not.toHaveBeenCalled()
    expect(h.deleteGroup).toHaveBeenCalledWith('grp-1')
    expect(h.groups.size).toBe(0)
    expect(flow.pendingGroup()).toBeNull()
  })

  it('creates a group directly without assignment or rollback when assignProject is omitted', async () => {
    const h = makeHarness()
    const flow = createProjectGroupFlow({
      createGroup: h.createGroup,
      renameGroup: h.renameGroup,
      deleteGroup: h.deleteGroup,
    })

    const created = await flow.submit('Standalone')
    expect(created).toEqual({ id: 'grp-1', name: 'Standalone', order: 0 })
    expect(h.assignProject).not.toHaveBeenCalled()
    expect(h.deleteGroup).not.toHaveBeenCalled()
    expect(flow.pendingGroup()).toBeNull()
  })
})

describe('resolveProjectGroupEmptyState (#8075)', () => {
  it('keeps drop target attributes and drag hint when project dragging is enabled', () => {
    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: true,
        isDropInto: false,
      }),
    ).toEqual({
      dropTargetId: 'grp-1',
      dropState: undefined,
      hintKey: 'projectGroup.emptyHint',
    })

    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: true,
        isDropInto: true,
        away: false,
      }),
    ).toEqual({
      dropTargetId: 'grp-1',
      dropState: 'into',
      hintKey: 'projectGroup.emptyHint',
    })
  })

  it('omits drop target attributes and switches to non-drag hint when dragging is disabled', () => {
    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: false,
        isDropInto: false,
      }),
    ).toEqual({
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.emptyHintNoDrag',
    })

    // Defensive: stale isDropInto must never expose data-drop or data-pg-empty-id without drag.
    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: false,
        isDropInto: true,
        away: false,
      }),
    ).toEqual({
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.emptyHintNoDrag',
    })
  })

  it('omits drop target attributes and uses plain empty copy when the host is away', () => {
    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: false,
        isDropInto: false,
        away: true,
      }),
    ).toEqual({
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.empty',
    })

    // Defensive: away always disables dropping even if a caller passes canDragProjects=true.
    expect(
      resolveProjectGroupEmptyState({
        groupId: 'grp-1',
        canDragProjects: true,
        isDropInto: true,
        away: true,
      }),
    ).toEqual({
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.empty',
    })
  })

  it('keeps en and zh-CN sidebar projectGroup empty-state locales complete and consistent', () => {
    for (const locale of [enSidebar, zhSidebar]) {
      const pg = locale.projectGroup
      expect(pg.emptyHint.trim().length).toBeGreaterThan(0)
      expect(pg.emptyHintNoDrag.trim().length).toBeGreaterThan(0)
      expect(pg.empty.trim().length).toBeGreaterThan(0)
      expect(pg.emptyHintNoDrag).not.toBe(pg.emptyHint)
      expect(pg.empty).not.toBe(pg.emptyHint)
      expect(pg.empty).not.toBe(pg.emptyHintNoDrag)
      expect(pg.emptyHintNoDrag).toContain(locale.projectSort.manual)
    }

    // Key parity across en and zh-CN projectGroup namespaces (zh-CN omits CLDR `_one` plural).
    const enKeys = Object.keys(enSidebar.projectGroup)
      .filter((key) => !key.endsWith('_one'))
      .sort()
    const zhKeys = Object.keys(zhSidebar.projectGroup).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(Object.keys(zhSidebar.projectGroup.menu).sort()).toEqual(
      Object.keys(enSidebar.projectGroup.menu).sort(),
    )
  })
})
