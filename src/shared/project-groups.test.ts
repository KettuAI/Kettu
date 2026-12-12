import { describe, expect, it } from 'vitest'
import {
  aggregateProjectGroupStatus,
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
