import { describe, expect, it } from 'vitest'
import type { Exec, ExecResult } from '../git/exec'
import { createTaskGit } from './git'

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function mockExec(stdout: string): Exec {
  return async () => ok(stdout)
}

describe('createTaskGit uncommitted() porcelain=v1 -z parsing (#8310)', () => {
  it('consumes paired orig-path fields for staged renames and copies without slicing them', async () => {
    const porcelain = [
      'R  src/new.ts',
      'src/old.ts',
      'R  docs/guide.md',
      'README.md',
      'RM src/edited-after-rename.ts',
      'src/before-edit.ts',
      'RD src/deleted-after-rename.ts',
      'src/before-delete.ts',
      'C  src/copy.ts',
      'src/original.ts',
      'CM src/copy-edited.ts',
      'src/original-edited.ts',
      'R  b',
      'a',
      'C  d',
      'c',
      '',
    ].join('\0')

    const git = createTaskGit(mockExec(porcelain))
    expect(await git.uncommitted('/wt/task')).toEqual([
      'src/new.ts',
      'docs/guide.md',
      'src/edited-after-rename.ts',
      'src/deleted-after-rename.ts',
      'src/copy.ts',
      'src/copy-edited.ts',
      'b',
      'd',
    ])
  })

  it('preserves ordinary, untracked, and leading-space paths alongside renames and copies', async () => {
    const porcelain = [
      'M  src/staged.ts',
      ' M src/unstaged.ts',
      'R  src/moved.ts',
      'src/prev.ts',
      'A  src/added.ts',
      'C  src/cloned.ts',
      'src/template.ts',
      'D  src/removed.ts',
      '?? untracked.txt',
      '??  leading-space.txt',
      '',
    ].join('\0')

    const git = createTaskGit(mockExec(porcelain))
    expect(await git.uncommitted('/wt/task')).toEqual([
      'src/staged.ts',
      'src/unstaged.ts',
      'src/moved.ts',
      'src/added.ts',
      'src/cloned.ts',
      'src/removed.ts',
      'untracked.txt',
      ' leading-space.txt',
    ])
  })

  it('caps at 50 real entries without spending slots on skipped rename source paths', async () => {
    const fields: string[] = []
    for (let i = 1; i <= 55; i++) {
      fields.push(`R  dir/new-${i}.ts`, `dir/old-${i}.ts`)
    }
    fields.push('')

    const git = createTaskGit(mockExec(fields.join('\0')))
    const paths = await git.uncommitted('/wt/task')
    expect(paths).toHaveLength(50)
    expect(paths[0]).toBe('dir/new-1.ts')
    expect(paths[49]).toBe('dir/new-50.ts')
    expect(paths.some((p) => p.includes('old-'))).toBe(false)
  })

  it('throws when git status fails', async () => {
    const git = createTaskGit(async () => ({
      code: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
      failure: null,
      message: '',
    }))
    await expect(git.uncommitted('/not-a-repo')).rejects.toThrow('git status')
  })
})
