import { describe, expect, it } from 'vitest'
import { MAX_BRANCH_LENGTH } from './branch-name'
import { isValidBranchName, MAX_BRANCH_NAME_LENGTH } from './git'
import { isSwitchBranchFailure, switchBranchNameProblem, validateNewBranchName } from './git-switch'

describe('switchBranchNameProblem', () => {
  it('accepts valid branch names matching isValidBranchName', () => {
    const valid = [
      'main',
      'feat/refund-notes',
      'fix/issue-11087',
      'release/v1.2.3',
      'chore/node_24',
      'user@domain/topic',
      'a'.repeat(MAX_BRANCH_NAME_LENGTH),
    ]
    for (const name of valid) {
      expect(switchBranchNameProblem(name)).toBeNull()
      expect(isValidBranchName(name)).toBe(true)
    }
  })

  it('reports the specific reason for every Git-refused branch name rule', () => {
    expect(switchBranchNameProblem('')).toBe('empty')
    expect(switchBranchNameProblem('-flag')).toBe('dash')
    expect(switchBranchNameProblem('--create')).toBe('dash')
    expect(switchBranchNameProblem('@')).toBe('reserved')
    expect(switchBranchNameProblem('HEAD')).toBe('reserved')
    expect(switchBranchNameProblem('my branch')).toBe('space')
    expect(switchBranchNameProblem('feat/\ttab')).toBe('space')
    expect(switchBranchNameProblem('feat/line\nbreak')).toBe('space')
    expect(switchBranchNameProblem('bad~name')).toBe('special')
    expect(switchBranchNameProblem('bad^name')).toBe('special')
    expect(switchBranchNameProblem('bad:name')).toBe('special')
    expect(switchBranchNameProblem('bad?name')).toBe('special')
    expect(switchBranchNameProblem('bad*name')).toBe('special')
    expect(switchBranchNameProblem('bad[name')).toBe('special')
    expect(switchBranchNameProblem('bad\\name')).toBe('special')
    expect(switchBranchNameProblem('bad\x00nul')).toBe('special')
    expect(switchBranchNameProblem('bad\x7fdel')).toBe('special')
    expect(switchBranchNameProblem('a..b')).toBe('dots')
    expect(switchBranchNameProblem('a@{0}')).toBe('atBrace')
    expect(switchBranchNameProblem('/leading')).toBe('emptyComponent')
    expect(switchBranchNameProblem('trailing/')).toBe('emptyComponent')
    expect(switchBranchNameProblem('a//b')).toBe('emptyComponent')
    expect(switchBranchNameProblem('trailing.')).toBe('endsDot')
    expect(switchBranchNameProblem('.hidden')).toBe('componentDot')
    expect(switchBranchNameProblem('feat/.hidden')).toBe('componentDot')
    expect(switchBranchNameProblem('branch.lock')).toBe('componentLock')
    expect(switchBranchNameProblem('feat/branch.lock')).toBe('componentLock')
    expect(switchBranchNameProblem('a'.repeat(MAX_BRANCH_NAME_LENGTH + 1))).toBe('tooLong')
  })
})

describe('validateNewBranchName', () => {
  const existing = ['main', 'feat/refund', 'release']

  it('trims surrounding whitespace and rejects empty input', () => {
    expect(validateNewBranchName('   ', existing)).toEqual({ ok: false, problem: 'empty' })
    expect(validateNewBranchName('  feat/new  ', existing)).toEqual({ ok: true })
  })

  it('rejects duplicate local branch names', () => {
    expect(validateNewBranchName('main', existing)).toEqual({ ok: false, problem: 'exists' })
    expect(validateNewBranchName('feat/refund', existing)).toEqual({
      ok: false,
      problem: 'exists',
    })
  })

  it('rejects Git ref-hierarchy directory/file conflicts in both directions', () => {
    expect(validateNewBranchName('release/v1', existing)).toEqual({
      ok: false,
      problem: 'refConflict',
      conflictBranch: 'release',
    })
    expect(validateNewBranchName('feat', existing)).toEqual({
      ok: false,
      problem: 'refConflict',
      conflictBranch: 'feat/refund',
    })
  })

  it('applies the 100-character worktree limit when newWorktree is true', () => {
    const name120 = `feat/${'a'.repeat(115)}`
    expect(validateNewBranchName(name120, existing)).toEqual({ ok: true })
    expect(validateNewBranchName(name120, existing, { newWorktree: true })).toEqual({
      ok: false,
      problem: 'tooLong',
    })
    const name100 = `feat/${'a'.repeat(MAX_BRANCH_LENGTH - 5)}`
    expect(validateNewBranchName(name100, existing, { newWorktree: true })).toEqual({ ok: true })
  })
})

describe('isSwitchBranchFailure', () => {
  it('recognizes all four structured failure shapes and rejects malformed payloads', () => {
    expect(
      isSwitchBranchFailure({
        reason: 'localChanges',
        branch: 'main',
        files: [
          { path: 'src/a.ts', status: 'modified', insertions: 3, deletions: 1, untracked: false },
        ],
        hasUntracked: false,
      }),
    ).toBe(true)
    expect(
      isSwitchBranchFailure({
        reason: 'stashedThenFailed',
        branch: 'main',
        stashRef: 'stash@{0}',
        stashOid: 'a'.repeat(40),
        detail: 'fatal: cannot switch',
      }),
    ).toBe(true)
    expect(
      isSwitchBranchFailure({
        reason: 'usedByWorktree',
        branch: 'fix/money',
        worktree: '/worktrees/atlas-money',
      }),
    ).toBe(true)
    expect(
      isSwitchBranchFailure({
        reason: 'invalidBranchName',
        branch: 'a..b',
        problem: 'dots',
      }),
    ).toBe(true)

    expect(isSwitchBranchFailure(null)).toBe(false)
    expect(isSwitchBranchFailure({ reason: 'unknown', branch: 'main' })).toBe(false)
    expect(isSwitchBranchFailure({ reason: 'localChanges', branch: 'main', files: 'bad' })).toBe(
      false,
    )
    expect(
      isSwitchBranchFailure({ reason: 'invalidBranchName', branch: 'a', problem: 'madeUp' }),
    ).toBe(false)
  })
})
