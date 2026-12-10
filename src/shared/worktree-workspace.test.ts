import { describe, expect, it } from 'vitest'
import {
  DEFAULT_NEW_SESSION_WORKSPACE,
  DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  isNewSessionWorkspace,
  isProjectNewSessionWorkspace,
  isWorktreeEligible,
  normalizeNewSessionWorkspace,
  normalizeProjectNewSessionWorkspace,
  resolveDesiredNewSessionWorkspace,
  resolveNewSessionWorkspace,
  shouldRememberWorkspaceChoice,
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
