import { describe, expect, it } from 'vitest'
import type { BranchGraphCommit, BranchGraphRef, GitStatus } from './git'
import {
  HISTORY_GRAPH_LANE_COLOR_COUNT,
  HISTORY_GRAPH_MAX_SIDE_LANES,
  HISTORY_WIP_OID,
  appendHistoryGraphLayout,
  applyStatusRemoteState,
  buildHistoryGraphGeometry,
  computeHeadAncestors,
  computeHistoryGraphLayout,
  createEmptyHistoryGraphLayout,
  matchHistoryCommits,
  selectVisibleHistoryRefs,
  type HistoryGraphInputCommit,
} from './git-history-graph'

function commit(
  oid: string,
  parents: string[] = [],
  extra: Partial<BranchGraphCommit> = {},
): BranchGraphCommit {
  return {
    oid,
    shortOid: oid.slice(0, 7),
    parents,
    subject: `commit ${oid}`,
    authorName: 'Lin Chen',
    authorEmail: 'lin@example.com',
    authoredAt: 1_735_000_000_000,
    refs: [],
    onRemote: true,
    ...extra,
  }
}

describe('computeHistoryGraphLayout', () => {
  it('returns an empty layout without creating a wip row when there are no commits', () => {
    const layout = computeHistoryGraphLayout([], {
      maxColumns: HISTORY_GRAPH_MAX_SIDE_LANES,
      wipParentOid: 'a'.repeat(40),
    })
    expect(layout.rows).toEqual([])
    expect(layout.maxLanes).toBe(0)
    expect(layout.openLanes).toEqual([])
  })

  it('draws a single straight line in linear mode while keeping merge double-rings', () => {
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'c4', parents: ['c3'] },
      { oid: 'c3', parents: ['c2', 'side1'] }, // merge commit whose 2nd parent is omitted by --first-parent
      { oid: 'c2', parents: ['c1'] },
      { oid: 'c1', parents: [] },
    ]
    const layout = computeHistoryGraphLayout(commits, {
      linear: true,
      wipParentOid: 'c4',
    })

    expect(layout.maxLanes).toBe(1)
    expect(layout.rows.map((r) => r.oid)).toEqual([HISTORY_WIP_OID, 'c4', 'c3', 'c2', 'c1'])
    expect(layout.rows.every((r) => r.col === 0 && r.color === 0)).toBe(true)
    expect(layout.rows[0]!.isWip).toBe(true)
    expect(layout.rows[0]!.outEdges).toEqual([{ fromCol: 0, toCol: 0, color: 0, dashed: true }])
    expect(layout.rows[1]!.inEdges).toEqual([{ fromCol: 0, toCol: 0, color: 0, dashed: true }])
    expect(layout.rows[2]!.isMerge).toBe(true)
    expect(layout.rows[2]!.outEdges).toEqual([{ fromCol: 0, toCol: 0, color: 0 }])
    expect(layout.rows[4]!.isRoot).toBe(true)
    expect(layout.rows[4]!.outEdges).toEqual([])
    expect(layout.openLanes).toEqual([])
  })

  it('caps simultaneous lanes at 4 and folds extra branches into column 3 with one stable color', () => {
    // 6 concurrent branches all rooted at `root`.
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'b0', parents: ['b0a'] },
      { oid: 'b1', parents: ['b1a'] },
      { oid: 'b2', parents: ['b2a'] },
      { oid: 'b3', parents: ['b3a'] },
      { oid: 'b4', parents: ['b4a'] },
      { oid: 'b5', parents: ['b5a'] },
      { oid: 'b4a', parents: ['root'] },
      { oid: 'b5a', parents: ['root'] },
      { oid: 'b3a', parents: ['root'] },
      { oid: 'b2a', parents: ['root'] },
      { oid: 'b1a', parents: ['root'] },
      { oid: 'b0a', parents: ['root'] },
      { oid: 'root', parents: [] },
    ]
    const layout = computeHistoryGraphLayout(commits, {
      maxColumns: HISTORY_GRAPH_MAX_SIDE_LANES,
    })

    expect(layout.maxLanes).toBe(4)
    for (const row of layout.rows) {
      expect(row.col).toBeLessThan(4)
      for (const rail of row.passThrough) expect(rail.col).toBeLessThan(4)
      for (const edge of row.inEdges) {
        expect(edge.fromCol).toBeLessThan(4)
        expect(edge.toCol).toBeLessThan(4)
      }
      for (const edge of row.outEdges) {
        expect(edge.fromCol).toBeLessThan(4)
        expect(edge.toCol).toBeLessThan(4)
      }
    }

    const byOid = new Map(layout.rows.map((r) => [r.oid, r]))
    // Branches 0, 1, 2 occupy dedicated columns 0, 1, 2; branches 3, 4, 5 all fold into col 3.
    expect(byOid.get('b0')!.col).toBe(0)
    expect(byOid.get('b1')!.col).toBe(1)
    expect(byOid.get('b2')!.col).toBe(2)
    expect(byOid.get('b3')!.col).toBe(3)
    expect(byOid.get('b4')!.col).toBe(3)
    expect(byOid.get('b5')!.col).toBe(3)
    expect(byOid.get('b4a')!.col).toBe(3)
    expect(byOid.get('b5a')!.col).toBe(3)
    expect(byOid.get('b3a')!.col).toBe(3)

    // Every commit sharing the active overflow column 3 keeps the exact same color from top to bottom.
    const col3Color = byOid.get('b3')!.color
    for (const oid of ['b3', 'b4', 'b5', 'b4a', 'b5a', 'b3a']) {
      expect(byOid.get(oid)!.color).toBe(col3Color)
    }

    // Dedicated lanes keep one color from tip to convergence.
    expect(byOid.get('b0')!.color).toBe(byOid.get('b0a')!.color)
    expect(byOid.get('b1')!.color).toBe(byOid.get('b1a')!.color)
    expect(byOid.get('b2')!.color).toBe(byOid.get('b2a')!.color)
    expect(layout.openLanes).toEqual([])
  })

  it('keeps a branch line one color from top to bottom across merges and forks', () => {
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'm2', parents: ['m1', 'f2'] },
      { oid: 'f2', parents: ['f1'] },
      { oid: 'm1', parents: ['base'] },
      { oid: 'f1', parents: ['base'] },
      { oid: 'base', parents: [] },
    ]
    const layout = computeHistoryGraphLayout(commits, { maxColumns: 4 })
    const byOid = new Map(layout.rows.map((r) => [r.oid, r]))

    const mainColor = byOid.get('m2')!.color
    expect(byOid.get('m1')!.color).toBe(mainColor)
    expect(byOid.get('base')!.color).toBe(mainColor)

    const featColor = byOid.get('f2')!.color
    expect(featColor).not.toBe(mainColor)
    expect(byOid.get('f1')!.color).toBe(featColor)
    // Fork edge from m2 -> f2 and merge-in edge from f1 -> base both carry featColor.
    expect(byOid.get('m2')!.outEdges).toContainEqual({
      fromCol: 0,
      toCol: 1,
      color: featColor,
    })
    expect(byOid.get('f1')!.outEdges).toContainEqual({
      fromCol: 1,
      toCol: 0,
      color: featColor,
    })
  })

  it('connects wip row with a dashed line down to HEAD even when another branch has newer commits', () => {
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'other', parents: ['head'] },
      { oid: 'head', parents: ['base'] },
      { oid: 'base', parents: [] },
    ]
    const layout = computeHistoryGraphLayout(commits, {
      maxColumns: 4,
      wipParentOid: 'head',
    })
    const byOid = new Map(layout.rows.map((r) => [r.oid, r]))

    expect(byOid.get(HISTORY_WIP_OID)!.col).toBe(0)
    expect(byOid.get(HISTORY_WIP_OID)!.outEdges).toEqual([
      { fromCol: 0, toCol: 0, color: 0, dashed: true },
    ])
    // `other` takes lane 1 so column 0 keeps a pure dashed rail from wip to HEAD.
    expect(byOid.get('other')!.col).toBe(1)
    expect(byOid.get('other')!.passThrough).toEqual([{ col: 0, color: 0, dashed: true }])
    // `head` sits on column 0 receiving both the dashed rail from wip and the solid branch from other.
    expect(byOid.get('head')!.col).toBe(0)
    expect(byOid.get('head')!.inEdges).toContainEqual({
      fromCol: 0,
      toCol: 0,
      color: 0,
      dashed: true,
    })
    expect(byOid.get('head')!.inEdges).toContainEqual({
      fromCol: 1,
      toCol: 0,
      color: byOid.get('other')!.color,
    })
    // Outgoing edge below HEAD is solid.
    expect(byOid.get('head')!.outEdges).toEqual([{ fromCol: 0, toCol: 0, color: 0 }])
  })

  it('pins the current branch to column 0 in control blue even when other branches have newer commits and no wip row', () => {
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'b1', parents: ['b1a'] },
      { oid: 'b2', parents: ['b2a'] },
      { oid: 'b3', parents: ['b3a'] },
      { oid: 'b4', parents: ['b4a'] },
      { oid: 'head2', parents: ['head1'] },
      { oid: 'b4a', parents: ['base'] },
      { oid: 'b3a', parents: ['base'] },
      { oid: 'b2a', parents: ['base'] },
      { oid: 'b1a', parents: ['base'] },
      { oid: 'head1', parents: ['base'] },
      { oid: 'base', parents: [] },
    ]
    const layout = computeHistoryGraphLayout(commits, {
      maxColumns: HISTORY_GRAPH_MAX_SIDE_LANES,
      headOid: 'head2',
    })
    const byOid = new Map(layout.rows.map((r) => [r.oid, r]))

    // Current branch and its first-parent spine stay pinned to column 0 with color 0 (control blue).
    expect(byOid.get('head2')!.col).toBe(0)
    expect(byOid.get('head2')!.color).toBe(0)
    expect(byOid.get('head1')!.col).toBe(0)
    expect(byOid.get('head1')!.color).toBe(0)
    expect(byOid.get('base')!.col).toBe(0)
    expect(byOid.get('base')!.color).toBe(0)

    // Every other branch sits to the right (cols 1..3) and never takes control blue (color 0).
    for (const oid of ['b1', 'b2', 'b3', 'b4', 'b1a', 'b2a', 'b3a', 'b4a']) {
      expect(byOid.get(oid)!.col).toBeGreaterThanOrEqual(1)
      expect(byOid.get(oid)!.col).toBeLessThan(HISTORY_GRAPH_MAX_SIDE_LANES)
      expect(byOid.get(oid)!.color).not.toBe(0)
    }
  })

  it('curves newer branches ahead of HEAD into column 0 and preserves pinning across pages', () => {
    const commits: HistoryGraphInputCommit[] = [
      { oid: 'ahead', parents: ['head'] },
      { oid: 'mergeOther', parents: ['side', 'head'] },
      { oid: 'side', parents: ['base'] },
      { oid: 'head', parents: ['base'] },
      { oid: 'base', parents: [] },
    ]

    let incremental = createEmptyHistoryGraphLayout({ maxColumns: 4, headOid: 'head' })
    incremental = appendHistoryGraphLayout(incremental, commits.slice(0, 2))
    incremental = appendHistoryGraphLayout(incremental, commits.slice(2))
    const byOid = new Map(incremental.rows.map((r) => [r.oid, r]))

    expect(byOid.get('ahead')!.col).toBeGreaterThanOrEqual(1)
    expect(byOid.get('ahead')!.color).not.toBe(0)
    expect(byOid.get('mergeOther')!.col).toBeGreaterThanOrEqual(1)
    expect(byOid.get('mergeOther')!.color).not.toBe(0)
    expect(byOid.get('head')!.col).toBe(0)
    expect(byOid.get('head')!.color).toBe(0)
    expect(byOid.get('head')!.inEdges).toEqual(
      expect.arrayContaining([
        { fromCol: byOid.get('ahead')!.col, toCol: 0, color: byOid.get('ahead')!.color },
      ]),
    )
    expect(byOid.get('base')!.col).toBe(0)
    expect(byOid.get('base')!.color).toBe(0)
  })

  it('appends pages incrementally with identical results to a full layout and handles 5,000 commits fast', () => {
    const total = 5_000
    const commits: HistoryGraphInputCommit[] = new Array(total)
    for (let i = 0; i < total; i++) {
      const oid = `c${i}`
      const parents = i + 1 < total ? [`c${i + 1}`] : []
      // Inject periodic merges every 25 commits.
      if (i % 25 === 0 && i + 3 < total) parents.push(`c${i + 3}`)
      commits[i] = { oid, parents }
    }

    const full = computeHistoryGraphLayout(commits, { maxColumns: 4 })
    let incremental = createEmptyHistoryGraphLayout({ maxColumns: 4 })
    for (let start = 0; start < total; start += 160) {
      incremental = appendHistoryGraphLayout(incremental, commits.slice(start, start + 160))
    }

    expect(incremental.rows.length).toBe(total)
    expect(incremental.maxLanes).toBeLessThanOrEqual(4)
    expect(incremental.maxLanes).toBe(full.maxLanes)
    expect(incremental.rows[0]).toEqual(full.rows[0])
    expect(incremental.rows[2500]).toEqual(full.rows[2500])
    expect(incremental.rows[total - 1]).toEqual(full.rows[total - 1])
  })

  it('builds viewport SVG geometry including expanded inline commit height and all dot states', () => {
    const commits = [
      commit('h1', ['h2'], { onRemote: false }),
      commit('h2', ['h3', 's1'], { onRemote: true }),
      commit('s1', ['h3'], { onRemote: true }),
      commit('h3', [], { onRemote: true }),
    ]
    const layout = computeHistoryGraphLayout(commits, { maxColumns: 4, wipParentOid: 'h1' })
    const remoteMap = new Map(commits.map((c) => [c.oid, c.onRemote !== false]))
    const geom = buildHistoryGraphGeometry({
      rows: layout.rows,
      isOnRemote: (oid) => remoteMap.get(oid) ?? true,
      startIndex: 0,
      endIndex: layout.rows.length,
      rowHeight: 26,
      laneSpacing: 14,
      padLeft: 18,
      headOid: 'h1',
      hasMore: false,
      expandedRowIndex: 1,
      expandedHeight: 120,
    })

    expect(geom.height).toBe(5 * 26 + 120)
    expect(geom.nodes.map((n) => ({ oid: n.oid, kind: n.kind, isHead: n.isHead }))).toEqual([
      { oid: HISTORY_WIP_OID, kind: 'wip', isHead: false },
      { oid: 'h1', kind: 'local', isHead: true },
      { oid: 'h2', kind: 'merge', isHead: false },
      { oid: 's1', kind: 'remote', isHead: false },
      { oid: 'h3', kind: 'remote', isHead: false },
    ])
    // Row 2 (`h2`) is shifted down by expandedHeight = 120 below row 1 (`h1`).
    expect(geom.nodes[1]!.cy).toBe(39)
    expect(geom.nodes[2]!.cy).toBe(65 + 120)
    // Dashed path exists for wip -> h1, and solid paths stay within palette bounds.
    expect(geom.paths.some((p) => p.dashed)).toBe(true)
    expect(
      geom.paths.every((p) => p.colorIndex >= 0 && p.colorIndex < HISTORY_GRAPH_LANE_COLOR_COUNT),
    ).toBe(true)
  })
})

describe('selectVisibleHistoryRefs', () => {
  it('hides the current branch in branch scope and shows it first in all scope', () => {
    const refs: BranchGraphRef[] = [
      { name: 'feat/refund', kind: 'local', current: true },
      { name: 'main', kind: 'local', current: false },
      { name: 'v1.1.0', kind: 'tag', current: false },
    ]

    const inBranch = selectVisibleHistoryRefs(refs, {
      scope: 'branch',
      shortOid: 'f479ce0',
      remotes: ['origin'],
    })
    expect(inBranch.visible.map((r) => r.label)).toEqual(['main', 'v1.1.0'])
    expect(inBranch.overflowCount).toBe(0)

    const inAll = selectVisibleHistoryRefs(refs, {
      scope: 'all',
      shortOid: 'f479ce0',
      remotes: ['origin'],
    })
    expect(inAll.visible.map((r) => ({ label: r.label, current: r.current }))).toEqual([
      { label: 'feat/refund', current: true },
    ])
    expect(inAll.overflowCount).toBe(2)
    expect(inAll.overflowTitle).toBe('main, v1.1.0')
  })

  it('formats remote-only branches without prefix for one remote and with prefix for several remotes', () => {
    const refs: BranchGraphRef[] = [
      { name: 'origin/feat/search', kind: 'remote', current: false, remote: 'origin' },
      {
        name: 'origin/main',
        kind: 'remote',
        current: false,
        remote: 'origin',
        coveredByLocal: true,
      },
    ]

    const single = selectVisibleHistoryRefs(refs, {
      scope: 'all',
      shortOid: 'e41c7aa',
      remotes: ['origin'],
    })
    expect(single.visible).toEqual([
      {
        key: 'remote:origin/feat/search',
        label: 'feat/search',
        title: 'origin/feat/search',
        kind: 'remote',
        current: false,
      },
    ])

    const multi = selectVisibleHistoryRefs(refs, {
      scope: 'all',
      shortOid: 'e41c7aa',
      remotes: ['origin', 'upstream'],
    })
    expect(multi.visible[0]!.label).toBe('origin/feat/search')
  })

  it('replaces detached HEAD label with short commit id in all scope and hides it in branch scope', () => {
    const refs: BranchGraphRef[] = [{ name: 'HEAD', kind: 'head', current: true }]

    expect(
      selectVisibleHistoryRefs(refs, { scope: 'branch', shortOid: 'abc1234' }).visible,
    ).toEqual([])

    expect(selectVisibleHistoryRefs(refs, { scope: 'all', shortOid: 'abc1234' }).visible).toEqual([
      {
        key: 'head:abc1234',
        label: 'abc1234',
        title: 'abc1234',
        kind: 'head',
        current: true,
      },
    ])
  })
})

describe('applyStatusRemoteState', () => {
  it('flips hollow dots to filled in place across ancestors after pushing without reloading', () => {
    const commits = [
      commit('c4', ['c3'], { onRemote: false }),
      commit('c3', ['c2', 'side1'], { onRemote: false }),
      commit('side1', ['c1'], { onRemote: false }),
      commit('c2', ['c1'], { onRemote: false }),
      commit('other-unpushed', ['c1'], { onRemote: false }),
      commit('c1', [], { onRemote: true }),
    ]

    const pushedStatus: Pick<GitStatus, 'head' | 'upstream' | 'commits'> = {
      head: { branch: 'feat/refund', oid: 'c4', detached: false },
      upstream: { name: 'origin/feat/refund', ahead: 0, behind: 0 },
      commits: [], // e.g. default branch push or >20 commits pushed
    }

    const updated = applyStatusRemoteState(commits, pushedStatus)
    expect(updated).not.toBe(commits)
    expect(updated.map((c) => ({ oid: c.oid, onRemote: c.onRemote }))).toEqual([
      { oid: 'c4', onRemote: true },
      { oid: 'c3', onRemote: true },
      { oid: 'side1', onRemote: true },
      { oid: 'c2', onRemote: true },
      // Unrelated local branch commit remains hollow.
      { oid: 'other-unpushed', onRemote: false },
      { oid: 'c1', onRemote: true },
    ])

    // Calling again with no new pushed commits keeps exact array reference.
    expect(applyStatusRemoteState(updated, pushedStatus)).toBe(updated)
  })

  it('promotes partially pushed commits reported in status.commits', () => {
    const commits = [
      commit('c3', ['c2'], { onRemote: false }),
      commit('c2', ['c1'], { onRemote: false }),
      commit('c1', [], { onRemote: true }),
    ]
    const updated = applyStatusRemoteState(commits, {
      head: { branch: 'feat/x', oid: 'c3', detached: false },
      upstream: { name: 'origin/feat/x', ahead: 1, behind: 0 },
      commits: [
        { oid: 'c3', subject: 'c3', authoredAt: 1, pushed: false },
        { oid: 'c2', subject: 'c2', authoredAt: 1, pushed: true },
      ],
    })
    expect(updated.map((c) => c.onRemote)).toEqual([false, true, true])
  })
})

describe('matchHistoryCommits', () => {
  it('matches by subject, author, co-author, short/full oid, or ref name case-insensitively', () => {
    const commits = [
      commit('f479ce0111', [], {
        subject: 'refactor(refund): guard checks',
        authorName: 'Lin Chen',
        coAuthors: [
          { name: 'Sam Park', email: 'sam.park@example.com' },
          { name: 'Yuki Kato', email: 'yuki@example.com' },
        ],
        refs: [{ name: 'feat/refund', kind: 'local', current: true }],
      }),
      commit('a236599222', [], {
        subject: 'fix(cart): remove last item',
        authorName: 'Mia Zhou',
        refs: [{ name: 'feat/cart', kind: 'local', current: false }],
      }),
    ]
    expect(matchHistoryCommits(commits, '  ')).toEqual([])
    expect(matchHistoryCommits(commits, 'CART')).toEqual([1])
    expect(matchHistoryCommits(commits, 'mia')).toEqual([1])
    expect(matchHistoryCommits(commits, 'sam park')).toEqual([0])
    expect(matchHistoryCommits(commits, 'YUKI@EXAMPLE.COM')).toEqual([0])
    expect(matchHistoryCommits(commits, 'f479ce0')).toEqual([0])
  })
})

describe('computeHeadAncestors', () => {
  it('returns null when headOid is null or not loaded', () => {
    const commits = [commit('a', [])]
    expect(computeHeadAncestors(commits, null)).toBeNull()
    expect(computeHeadAncestors(commits, 'missing')).toBeNull()
  })

  it('includes HEAD, direct parents, and merged-in commits while excluding unmerged branches', () => {
    const commits = [
      commit('head', ['m1']),
      commit('other', ['base']),
      commit('m1', ['base', 'side']),
      commit('side', ['base']),
      commit('base', []),
    ]
    const ancestors = computeHeadAncestors(commits, 'head')
    expect(ancestors).not.toBeNull()
    expect([...ancestors!].sort()).toEqual(['base', 'head', 'm1', 'side'])
    expect(ancestors!.has('other')).toBe(false)
  })
})
