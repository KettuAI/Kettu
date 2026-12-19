import { describe, expect, it, vi } from 'vitest'
import enSession from './locales/en/session.json'
import zhSession from './locales/zh-CN/session.json'
import {
  classifyEmptyMultiRepoWorktree,
  classifyWorktreeGitStatus,
  DEFAULT_NEW_SESSION_WORKSPACE,
  DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  isNewSessionWorkspace,
  isProjectNewSessionWorkspace,
  isWorktreeEligible,
  normalizeNewSessionWorkspace,
  normalizeProjectNewSessionWorkspace,
  resolveDesiredNewSessionWorkspace,
  resolveNewSessionWorkspace,
  resolveNewSessionWorkspaceForSend,
  shouldRememberWorkspaceChoice,
  type WorktreeGitStatusSnapshot,
} from './worktree-workspace'

describe('worktree-workspace policy and precedence', () => {
  it('validates and normalizes global and project workspace policies', () => {
    expect(DEFAULT_NEW_SESSION_WORKSPACE).toBe('local')
    expect(DEFAULT_PROJECT_NEW_SESSION_WORKSPACE).toBe('inherit')

    for (const valid of ['local', 'worktree', 'remember'] as const) {
      expect(isNewSessionWorkspace(valid)).toBe(true)
      expect(normalizeNewSessionWorkspace(valid)).toBe(valid)
    }
    for (const invalid of ['inherit', 'always', '', null, undefined, 42]) {
      expect(isNewSessionWorkspace(invalid)).toBe(false)
      expect(normalizeNewSessionWorkspace(invalid)).toBe('local')
    }

    for (const valid of ['inherit', 'local', 'worktree'] as const) {
      expect(isProjectNewSessionWorkspace(valid)).toBe(true)
      expect(normalizeProjectNewSessionWorkspace(valid)).toBe(valid)
    }
    for (const invalid of ['remember', 'auto', '', null, undefined, 7]) {
      expect(isProjectNewSessionWorkspace(invalid)).toBe(false)
      expect(normalizeProjectNewSessionWorkspace(invalid)).toBe('inherit')
    }
  })

  it('enforces precedence: manual selection > project override > global default / remembered', () => {
    // Global defaults when project inherits and no manual selection is active.
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        globalPolicy: 'local',
        rememberedChoice: 'worktree',
      }),
    ).toBe('local')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        globalPolicy: 'worktree',
        rememberedChoice: 'local',
      }),
    ).toBe('worktree')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        globalPolicy: 'remember',
        rememberedChoice: 'worktree',
      }),
    ).toBe('worktree')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        globalPolicy: 'remember',
        rememberedChoice: null,
      }),
    ).toBe('local')

    // Project override beats global policy and remembered choice.
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        projectOverride: 'local',
        globalPolicy: 'worktree',
        rememberedChoice: 'worktree',
      }),
    ).toBe('local')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        projectOverride: 'worktree',
        globalPolicy: 'local',
        rememberedChoice: 'local',
      }),
    ).toBe('worktree')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        projectOverride: 'worktree',
        globalPolicy: 'remember',
        rememberedChoice: 'local',
      }),
    ).toBe('worktree')

    // Manual composer selection beats both project override and global policy.
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        manualSelection: 'local',
        projectOverride: 'worktree',
        globalPolicy: 'worktree',
        rememberedChoice: 'worktree',
      }),
    ).toBe('local')
    expect(
      resolveNewSessionWorkspace({
        eligible: true,
        manualSelection: 'worktree',
        projectOverride: 'local',
        globalPolicy: 'local',
        rememberedChoice: 'local',
      }),
    ).toBe('worktree')
  })

  it('falls back safely to local when the session target is not eligible for worktrees', () => {
    expect(
      resolveNewSessionWorkspace({
        eligible: false,
        manualSelection: 'worktree',
        projectOverride: 'worktree',
        globalPolicy: 'worktree',
        rememberedChoice: 'worktree',
      }),
    ).toBe('local')

    // Desired workspace still reflects intent before git status arrives so it never locks into local.
    expect(
      resolveDesiredNewSessionWorkspace({
        projectOverride: 'inherit',
        globalPolicy: 'worktree',
      }),
    ).toBe('worktree')
  })

  it('gates eligibility cleanly across non-Git, unborn, multi-repo, scratch, sub-session, and workflow cases', () => {
    const base = {
      noProject: false,
      isSubSession: false,
      workflowMode: false,
      workingPath: '/repo',
      hasValidGitStatus: true,
      multiRepoWorktree: false,
      repoCandidateCount: 0,
    }

    // Valid single Git repository with commits.
    expect(isWorktreeEligible(base)).toBe(true)

    // Non-Git directory or empty Git repository without commits.
    expect(isWorktreeEligible({ ...base, hasValidGitStatus: false })).toBe(false)

    // Multi-repo project with at least one valid Git sub-repo vs zero valid Git sub-repos.
    expect(
      isWorktreeEligible({
        ...base,
        hasValidGitStatus: false,
        multiRepoWorktree: true,
        repoCandidateCount: 2,
      }),
    ).toBe(true)
    expect(
      isWorktreeEligible({
        ...base,
        hasValidGitStatus: false,
        multiRepoWorktree: true,
        repoCandidateCount: 0,
      }),
    ).toBe(false)

    // Scratch / no-project session, sub-session, workflow mode, or missing workingPath.
    expect(isWorktreeEligible({ ...base, noProject: true })).toBe(false)
    expect(isWorktreeEligible({ ...base, isSubSession: true })).toBe(false)
    expect(isWorktreeEligible({ ...base, workflowMode: true })).toBe(false)
    expect(isWorktreeEligible({ ...base, workingPath: null })).toBe(false)
  })

  it('persists manual composer switches only under global remember policy when project inherits', () => {
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: 'inherit', globalPolicy: 'remember' }),
    ).toBe(true)
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: undefined, globalPolicy: 'remember' }),
    ).toBe(true)
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: 'inherit', globalPolicy: 'worktree' }),
    ).toBe(false)
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: 'inherit', globalPolicy: 'local' }),
    ).toBe(false)
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: 'worktree', globalPolicy: 'remember' }),
    ).toBe(false)
    expect(
      shouldRememberWorkspaceChoice({ projectOverride: 'local', globalPolicy: 'remember' }),
    ).toBe(false)
  })
})

function makeSnapshot(
  overrides: Partial<WorktreeGitStatusSnapshot> = {},
): WorktreeGitStatusSnapshot {
  return {
    repo: { root: '/repo', gitDir: '/repo/.git' },
    head: { oid: 'a'.repeat(40) },
    stale: false,
    ...overrides,
  }
}

describe('worktree git probe classification and send resolution (#6913)', () => {
  it('distinguishes eligible, confirmed non-Git, unborn, failed, and unknown status snapshots', () => {
    expect(classifyWorktreeGitStatus(undefined)).toBe('unknown')
    expect(classifyWorktreeGitStatus(null)).toBe('unknown')
    expect(classifyWorktreeGitStatus(makeSnapshot())).toBe('eligible')
    expect(classifyWorktreeGitStatus(makeSnapshot({ stale: true }))).toBe('eligible')
    expect(classifyWorktreeGitStatus(makeSnapshot({ repo: null, head: { oid: null } }))).toBe(
      'not-repo',
    )
    expect(classifyWorktreeGitStatus(makeSnapshot({ head: { oid: null } }))).toBe('unborn')
    expect(
      classifyWorktreeGitStatus(
        makeSnapshot({
          repo: null,
          head: { oid: null },
          stale: true,
          error: 'git status: timed out',
        }),
      ),
    ).toBe('probe-failed')
    expect(classifyWorktreeGitStatus(makeSnapshot({ head: { oid: null }, stale: true }))).toBe(
      'probe-failed',
    )
  })

  it('refuses silent local fallback when live git.status RPC rejects, and succeeds on retry', async () => {
    const onLiveStatus = vi.fn()
    const probeStatus = vi
      .fn<() => Promise<WorktreeGitStatusSnapshot>>()
      .mockRejectedValueOnce(new Error('Host disconnected'))
      .mockResolvedValueOnce(makeSnapshot())

    const first = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: undefined,
      probeStatus,
      onLiveStatus,
    })
    expect(first).toEqual({ kind: 'probe-failed', error: 'Host disconnected' })
    expect(onLiveStatus).not.toHaveBeenCalled()

    const retry = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: undefined,
      probeStatus,
      onLiveStatus,
    })
    expect(retry).toEqual({
      kind: 'start',
      where: 'worktree',
      status: makeSnapshot(),
      fallbackReason: null,
    })
    expect(onLiveStatus).toHaveBeenCalledTimes(1)
  })

  it('refuses silent local fallback when host returns a stale failed git.status snapshot', async () => {
    const staleWithError = makeSnapshot({
      repo: null,
      head: { oid: null },
      stale: true,
      error: 'git rev-parse: Permission denied',
    })
    const onLiveStatus = vi.fn()
    const result = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: undefined,
      probeStatus: vi.fn().mockResolvedValue(staleWithError),
      onLiveStatus,
    })
    expect(result).toEqual({
      kind: 'probe-failed',
      error: 'git rev-parse: Permission denied',
    })
    expect(onLiveStatus).toHaveBeenCalledWith(staleWithError)

    // Older hosts without GitStatus.error still report stale: true and must not fall back silently.
    const staleWithoutError = makeSnapshot({ repo: null, head: { oid: null }, stale: true })
    const legacy = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: undefined,
      probeStatus: vi.fn().mockResolvedValue(staleWithoutError),
    })
    expect(legacy).toEqual({ kind: 'probe-failed', error: null })
  })

  it('re-probes when cached status is a stale failure instead of treating it as non-Git', async () => {
    const cachedFailure = makeSnapshot({ repo: null, head: { oid: null }, stale: true })
    const recovered = makeSnapshot()
    const probeStatus = vi.fn().mockResolvedValue(recovered)

    const result = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: cachedFailure,
      probeStatus,
    })
    expect(probeStatus).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      kind: 'start',
      where: 'worktree',
      status: recovered,
      fallbackReason: null,
    })
  })

  it('adopts a valid cached status that arrived after render without an extra probe', async () => {
    const probeStatus = vi.fn()
    const cachedValid = makeSnapshot()

    const result = await resolveNewSessionWorkspaceForSend({
      structurallyIneligible: false,
      desiredWhere: 'worktree',
      alreadyEligible: false,
      knownNonGit: false,
      cachedStatus: cachedValid,
      probeStatus,
    })
    expect(probeStatus).not.toHaveBeenCalled()
    expect(result).toEqual({
      kind: 'start',
      where: 'worktree',
      status: cachedValid,
      fallbackReason: null,
    })
  })

  it('falls back to local with an explicit reason only for host-confirmed non-Git or unborn repos', async () => {
    const nonGit = makeSnapshot({ repo: null, head: { oid: null }, stale: false })
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: undefined,
        probeStatus: vi.fn().mockResolvedValue(nonGit),
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' })

    const unborn = makeSnapshot({ head: { oid: null }, stale: false })
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: undefined,
        probeStatus: vi.fn().mockResolvedValue(unborn),
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: 'unborn' })

    // Cached confirmed non-Git, unborn, or knownNonGit skip probing and report the reason.
    const probeStatus = vi.fn()
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: nonGit,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' })
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: unborn,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: 'unborn' })
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: true,
        cachedStatus: undefined,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' })
    expect(probeStatus).not.toHaveBeenCalled()
  })

  it('skips probing for local intent, structurally ineligible sessions, and already-eligible targets', async () => {
    const probeStatus = vi.fn()
    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'local',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: undefined,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: null })

    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: true,
        desiredWhere: 'worktree',
        alreadyEligible: false,
        knownNonGit: false,
        cachedStatus: undefined,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'local', status: null, fallbackReason: null })

    expect(
      await resolveNewSessionWorkspaceForSend({
        structurallyIneligible: false,
        desiredWhere: 'worktree',
        alreadyEligible: true,
        knownNonGit: false,
        cachedStatus: undefined,
        probeStatus,
      }),
    ).toEqual({ kind: 'start', where: 'worktree', status: null, fallbackReason: null })
    expect(probeStatus).not.toHaveBeenCalled()
  })

  it('classifies empty multi-repo worktree candidates fail-closed on probe failure', () => {
    expect(classifyEmptyMultiRepoWorktree([])).toBe('not-repo')
    expect(
      classifyEmptyMultiRepoWorktree([
        { live: makeSnapshot({ repo: null, head: { oid: null }, stale: false }) },
      ]),
    ).toBe('not-repo')
    expect(classifyEmptyMultiRepoWorktree([{ summary: { unborn: true, failed: false } }])).toBe(
      'unborn',
    )
    expect(classifyEmptyMultiRepoWorktree([{ summary: { failed: true } }])).toBe('probe-failed')
    expect(
      classifyEmptyMultiRepoWorktree([
        { live: makeSnapshot({ repo: null, head: { oid: null }, stale: true }) },
      ]),
    ).toBe('probe-failed')
    expect(
      classifyEmptyMultiRepoWorktree([
        { summary: { unborn: true, failed: false } },
        { summary: { failed: true } },
      ]),
    ).toBe('probe-failed')
    expect(
      classifyEmptyMultiRepoWorktree([
        {
          live: makeSnapshot({ repo: null, head: { oid: null }, stale: true }),
          summary: { unborn: true, failed: false },
        },
      ]),
    ).toBe('unborn')
    expect(classifyEmptyMultiRepoWorktree([{}])).toBe('probe-failed')
  })

  it('defines probe failure and confirmed fallback copy in both en and zh-CN session locales', () => {
    for (const locale of [enSession, zhSession]) {
      expect(locale.worktree.probeFailed.trim().length).toBeGreaterThan(0)
      expect(locale.worktree.probeFailedWithReason).toContain('{{message}}')
      expect(locale.worktree.fallbackNotRepo.trim().length).toBeGreaterThan(0)
      expect(locale.worktree.fallbackUnborn.trim().length).toBeGreaterThan(0)
    }
  })
})
