import { describe, expect, it } from 'vitest'
import type { GitRemote, RemoteBranchInfo } from './git'
import type { DetailedBranchInfo } from './git-switch'
import {
  buildBranchSwitcherModel,
  formatWorktreeDisplayPath,
  initialSwitcherActiveId,
  matchBranchLabel,
  resolveSwitcherWorktreeActions,
  splitRemoteBranchName,
  stepSwitcherActiveId,
} from './branch-switcher-model'

const ORIGIN: GitRemote = {
  name: 'origin',
  url: 'https://github.com/acme/atlas.git',
  github: { owner: 'acme', repo: 'atlas' },
}

const UPSTREAM: GitRemote = {
  name: 'upstream',
  url: 'https://github.com/org/atlas.git',
  github: { owner: 'org', repo: 'atlas' },
}

function local(name: string, overrides: Partial<DetailedBranchInfo> = {}): DetailedBranchInfo {
  return {
    name,
    oid: '1111111111111111111111111111111111111111',
    committedAt: 1_000,
    current: false,
    worktree: null,
    ...overrides,
  }
}

function remote(name: string, committedAt: number | null = 1_000): RemoteBranchInfo {
  return { name, oid: '2222222222222222222222222222222222222222', committedAt }
}

describe('buildBranchSwitcherModel', () => {
  it('orders current first, recently used local branches next, then remote-only, then Create', () => {
    const model = buildBranchSwitcherModel({
      branches: [
        local('feat/older', { committedAt: 5_000 }),
        local('main', { committedAt: 4_000, lastUsedAt: 9_000 }),
        local('feat/refund', { current: true, committedAt: 6_000, lastUsedAt: 10_000 }),
        local('feat/cart', { committedAt: 3_000, lastUsedAt: 8_000, merged: true }),
        local('fix/money', {
          committedAt: 2_000,
          worktree: '/worktrees/atlas-money',
          merged: true,
        }),
      ],
      remoteBranches: [
        remote('origin/main', 9_000),
        remote('origin/feat/refund', 8_000),
        remote('origin/chore/node-24', 2_000),
        remote('origin/feat/search', 7_000),
      ],
      remotes: [ORIGIN],
      currentBranch: 'feat/refund',
      defaultBranch: 'main',
      query: '',
    })

    expect(model.filtering).toBe(false)
    expect(model.rows.map((r) => (r.kind === 'section' ? '[remote]' : r.displayName))).toEqual([
      'feat/refund',
      'main',
      'feat/cart',
      'feat/older',
      'fix/money',
      '[remote]',
      'feat/search',
      'chore/node-24',
    ])
    expect(model.createRow).toEqual({ kind: 'create', id: 'action:create', name: null })
    expect(model.selectableIds.at(-1)).toBe('action:create')
    expect(model.selectableIds).not.toContain('section:remote')

    // Merged badge shows for merged plain branches, not for current or another-worktree branches.
    const cart = model.byId.get('local:feat/cart')
    const money = model.byId.get('local:fix/money')
    expect(cart?.kind === 'local' && cart.merged).toBe(true)
    expect(money?.kind === 'local' && money.merged).toBe(false)
    expect(money?.kind === 'local' && money.worktree).toBe('/worktrees/atlas-money')

    // Initial active row skips the current branch and selects the first switchable branch.
    expect(initialSwitcherActiveId(model)).toBe('local:main')
  })

  it('omits the remote section when every remote branch already exists locally', () => {
    const model = buildBranchSwitcherModel({
      branches: [local('main', { current: true })],
      remoteBranches: [remote('origin/main')],
      remotes: [ORIGIN],
      currentBranch: 'main',
      defaultBranch: 'main',
      query: '',
    })

    expect(model.rows.map((r) => r.id)).toEqual(['local:main'])
    expect(model.selectableIds).toEqual(['local:main', 'action:create'])
  })

  it('disambiguates remote-only branches across multiple remotes', () => {
    const model = buildBranchSwitcherModel({
      branches: [local('main', { current: true })],
      remoteBranches: [
        remote('origin/feat/shared', 5_000),
        remote('upstream/feat/shared', 4_000),
        remote('origin/feat/only-origin', 3_000),
        remote('upstream/feat/only-upstream', 2_000),
      ],
      remotes: [ORIGIN, UPSTREAM],
      currentBranch: 'main',
      defaultBranch: 'main',
      query: '',
    })

    const remoteLabels = model.rows.filter((r) => r.kind === 'remote').map((r) => r.displayName)
    expect(remoteLabels).toEqual([
      'origin/feat/shared',
      'upstream/feat/shared',
      'feat/only-origin',
      'upstream/feat/only-upstream',
    ])
  })

  it('highlights matches and always keeps Create branch "<query>" last while typing', () => {
    const model = buildBranchSwitcherModel({
      branches: [
        local('feat/refund', { current: true }),
        local('main'),
        local('docs/search-api'),
        local('search'),
      ],
      remoteBranches: [remote('origin/feat/search', 9_000)],
      remotes: [ORIGIN],
      currentBranch: 'feat/refund',
      defaultBranch: 'main',
      query: '  search ',
    })

    expect(model.filtering).toBe(true)
    expect(model.rows.some((r) => r.kind === 'section')).toBe(false)
    // Exact match > segment prefix (local before remote) > substring.
    expect(model.rows.map((r) => (r.kind === 'section' ? '' : r.displayName))).toEqual([
      'search',
      'docs/search-api',
      'feat/search',
    ])
    const remoteMatch = model.rows[2]!
    expect(remoteMatch.kind === 'remote' && remoteMatch.highlights).toEqual([{ start: 5, end: 11 }])
    expect(model.createRow).toEqual({ kind: 'create', id: 'action:create', name: 'search' })
    expect(model.selectableIds.at(-1)).toBe('action:create')
    expect(initialSwitcherActiveId(model)).toBe('local:search')
  })

  it('focuses the Create branch row immediately when no branches match the query', () => {
    const model = buildBranchSwitcherModel({
      branches: [local('main', { current: true })],
      remoteBranches: [],
      remotes: [ORIGIN],
      currentBranch: 'main',
      defaultBranch: 'main',
      query: 'feat/brand-new',
    })

    expect(model.rows).toEqual([])
    expect(model.selectableIds).toEqual(['action:create'])
    expect(model.createRow).toEqual({
      kind: 'create',
      id: 'action:create',
      name: 'feat/brand-new',
    })
    expect(initialSwitcherActiveId(model)).toBe('action:create')
  })

  it('stays fast and deterministic with 600 branches', () => {
    const branches = Array.from({ length: 400 }, (_, i) =>
      local(`feat/branch-${String(i).padStart(3, '0')}`, {
        current: i === 0,
        committedAt: 100_000 + i,
        lastUsedAt: i < 10 ? 200_000 + i : null,
      }),
    )
    const remoteBranches = Array.from({ length: 200 }, (_, i) =>
      remote(`origin/remote/topic-${String(i).padStart(3, '0')}`, 50_000 + i),
    )

    const all = buildBranchSwitcherModel({
      branches,
      remoteBranches,
      remotes: [ORIGIN],
      currentBranch: 'feat/branch-000',
      defaultBranch: null,
      query: '',
    })
    expect(all.branchCount).toBe(600)
    expect(all.rows[0]?.kind === 'local' && all.rows[0].name).toBe('feat/branch-000')
    expect(all.rows[1]?.kind === 'local' && all.rows[1].name).toBe('feat/branch-009')

    const filtered = buildBranchSwitcherModel({
      branches,
      remoteBranches,
      remotes: [ORIGIN],
      currentBranch: 'feat/branch-000',
      defaultBranch: null,
      query: 'topic-199',
    })
    expect(filtered.branchCount).toBe(1)
    expect(filtered.rows[0]?.kind === 'remote' && filtered.rows[0].displayName).toBe(
      'remote/topic-199',
    )
  })
})

describe('helpers', () => {
  it('prefers segment-boundary highlight spans over mid-word matches', () => {
    expect(matchBranchLabel('research/search-index', 'search')).toEqual({
      tier: 2,
      spans: [{ start: 9, end: 15 }],
    })
  })

  it('splits remote names including remotes containing slashes', () => {
    expect(
      splitRemoteBranchName('team/origin/feat/a', [{ name: 'team/origin' }, { name: 'team' }]),
    ).toEqual({ remote: 'team/origin', branch: 'feat/a' })
  })

  it('steps active selection within bounds', () => {
    const ids = ['a', 'b', 'c']
    expect(stepSwitcherActiveId(ids, 'a', -1)).toBe('a')
    expect(stepSwitcherActiveId(ids, 'a', 1)).toBe('b')
    expect(stepSwitcherActiveId(ids, 'c', 1)).toBe('c')
    expect(stepSwitcherActiveId(ids, null, 1)).toBe('a')
    expect(stepSwitcherActiveId(ids, null, -1)).toBe('c')
  })

  it('shortens home directory prefixes to ~/', () => {
    expect(formatWorktreeDisplayPath('/Users/alice/worktrees/atlas-money', '/Users/alice')).toBe(
      '~/worktrees/atlas-money',
    )
    expect(formatWorktreeDisplayPath('/Users/alice', '/Users/alice')).toBe('~')
    expect(formatWorktreeDisplayPath('/Users/alice-other/repo', '/Users/alice')).toBe(
      '/Users/alice-other/repo',
    )
    expect(formatWorktreeDisplayPath('C:\\Users\\Alice\\wt\\money', 'C:\\Users\\alice')).toBe(
      '~/wt/money',
    )
  })

  it('resolves worktree actions for Kettu worktrees, external worktrees, and the main checkout', () => {
    const mainSession = {
      id: 's-main',
      projectPath: '/repo/atlas',
      title: 'Main session',
      parentId: null,
      origin: 'user' as const,
      scratch: false,
      archivedAt: null,
      updatedAt: 100,
      prepared: undefined,
      worktree: undefined,
    }

    // Main checkout when viewing from a linked worktree -> opens main session or starts local session.
    expect(
      resolveSwitcherWorktreeActions({
        branchName: 'main',
        qualifiedWorktreeFolder: '/repo/atlas',
        ownerProjectPath: '/repo/atlas',
        sessions: [mainSession],
        hostSupportsExistingWorktree: true,
      }),
    ).toEqual({
      openSession: mainSession,
      newSession: { kind: 'local', projectPath: '/repo/atlas' },
    })

    // External linked worktree with no Kettu session yet -> openSession null, newSession enabled.
    expect(
      resolveSwitcherWorktreeActions({
        branchName: 'fix/money',
        qualifiedWorktreeFolder: '/worktrees/atlas-money',
        ownerProjectPath: '/repo/atlas',
        sessions: [mainSession],
        hostSupportsExistingWorktree: true,
      }),
    ).toEqual({
      openSession: null,
      newSession: {
        kind: 'worktree',
        target: {
          projectPath: '/repo/atlas',
          worktreePath: '/worktrees/atlas-money',
          branch: 'fix/money',
        },
      },
    })
  })
})
