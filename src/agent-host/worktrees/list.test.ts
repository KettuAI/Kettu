import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ExecResult } from '../git/exec'
import {
  createWorktreeLister,
  isUnknownWorktreeListZError,
  LEGACY_WORKTREE_LIST_TTL_MS,
  parseWorktreeListPorcelain,
  parseWorktreeListPorcelainZ,
  resolveGitBinary,
  type GitBinaryIdentity,
} from './list'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_ZERO = '0'.repeat(40)
const SHA256 = 'c'.repeat(64)

function okResult(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function failResult(
  code: number,
  stderr: string,
  failure: ExecResult['failure'] = null,
): ExecResult {
  return { code: failure === null ? code : null, stdout: '', stderr, failure, message: stderr }
}

describe('isUnknownWorktreeListZError', () => {
  it('matches Git unknown switch/option errors for -z only', () => {
    expect(
      isUnknownWorktreeListZError(
        failResult(129, "error: unknown switch `z'\nusage: git worktree list [<options>]\n"),
      ),
    ).toBe(true)
    expect(isUnknownWorktreeListZError(failResult(129, "error: unknown switch 'z'\n"))).toBe(true)
    expect(isUnknownWorktreeListZError(failResult(129, "error: unknown option `-z'\n"))).toBe(true)
  })

  it('rejects unrelated errors, other flags, and transport failures', () => {
    expect(isUnknownWorktreeListZError(okResult(''))).toBe(false)
    expect(
      isUnknownWorktreeListZError(
        failResult(128, 'fatal: not a git repository (or any of the parent directories): .git\n'),
      ),
    ).toBe(false)
    expect(
      isUnknownWorktreeListZError(
        failResult(
          128,
          'fatal: Unable to read current working directory: Operation not permitted\n',
        ),
      ),
    ).toBe(false)
    expect(isUnknownWorktreeListZError(failResult(129, "error: unknown switch `x'\n"))).toBe(false)
    expect(
      isUnknownWorktreeListZError(failResult(129, "error: unknown option `porcelain'\n")),
    ).toBe(false)
    expect(
      isUnknownWorktreeListZError(
        failResult(128, "fatal: cannot open '/tmp/error: unknown switch `z'/repo'\n"),
      ),
    ).toBe(false)
    expect(
      isUnknownWorktreeListZError(failResult(0, "error: unknown switch `z'\n", 'timeout')),
    ).toBe(false)
    expect(
      isUnknownWorktreeListZError(failResult(0, "error: unknown switch `z'\n", 'not-found')),
    ).toBe(false)
  })
})

describe('parseWorktreeListPorcelain', () => {
  it('parses LF and CRLF stanzas across normal, bare, detached, unborn, locked, and prunable entries', () => {
    const output = [
      'worktree C:/Users/dev/repo with spaces',
      `HEAD ${SHA_A}`,
      'branch refs/heads/main',
      '',
      'worktree C:/Users/dev/wt-detached',
      `HEAD ${SHA_B}`,
      'detached',
      'locked on external drive',
      '',
      'worktree C:/Users/dev/wt-unborn',
      `HEAD ${SHA_ZERO}`,
      'branch refs/heads/orphan',
      'locked',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree C:/Users/dev/bare.git',
      'bare',
      '',
      'worktree C:/Users/dev/sha256',
      `HEAD ${SHA256}`,
      'branch refs/heads/feature/x',
      'prunable',
      '',
    ].join('\r\n')

    expect(parseWorktreeListPorcelain(output)).toEqual([
      {
        path: 'C:/Users/dev/repo with spaces',
        head: SHA_A,
        branch: 'main',
        bare: false,
        detached: false,
        prunable: false,
      },
      {
        path: 'C:/Users/dev/wt-detached',
        head: SHA_B,
        branch: null,
        bare: false,
        detached: true,
        prunable: false,
      },
      {
        path: 'C:/Users/dev/wt-unborn',
        head: null,
        branch: 'orphan',
        bare: false,
        detached: false,
        prunable: true,
      },
      {
        path: 'C:/Users/dev/bare.git',
        head: null,
        branch: null,
        bare: true,
        detached: false,
        prunable: false,
      },
      {
        path: 'C:/Users/dev/sha256',
        head: SHA256,
        branch: 'feature/x',
        bare: false,
        detached: false,
        prunable: true,
      },
    ])
  })

  it('rejects newline-split paths and malformed stanzas instead of returning a wrong path', () => {
    const badOutputs = [
      // Path containing a newline followed by arbitrary text.
      `worktree /tmp/wt\nextra\nHEAD ${SHA_A}\nbranch refs/heads/main\n\n`,
      // Path containing a trailing newline before HEAD.
      `worktree /tmp/wt\n\nHEAD ${SHA_A}\nbranch refs/heads/main\n\n`,
      // Path containing a newline followed by a fake HEAD line.
      `worktree /tmp/wt\nHEAD ${SHA_B}\nHEAD ${SHA_A}\nbranch refs/heads/main\n\n`,
      // Path containing a newline followed by fake `bare`.
      `worktree /tmp/wt\nbare\nHEAD ${SHA_A}\nbranch refs/heads/main\n\n`,
      // Path containing a newline followed by fake `worktree ` without stanza separator.
      `worktree /tmp/wt\nworktree /tmp/other\nHEAD ${SHA_A}\n\n`,
      // Bare CR inside a path.
      `worktree /tmp/wt\rbad\nHEAD ${SHA_A}\n\n`,
      // Truncated stanza missing HEAD/bare.
      'worktree /tmp/wt\n',
      // Stray line before any worktree header.
      `HEAD ${SHA_A}\n`,
      // NUL byte inside plain porcelain output.
      `worktree /tmp/wt\0HEAD ${SHA_A}\0\0`,
    ]
    for (const sample of badOutputs) {
      expect(() => parseWorktreeListPorcelain(sample)).toThrow(/could not be parsed safely/i)
    }
  })

  it('parses NUL-delimited output including paths that contain newlines', () => {
    const zOutput = [
      'worktree /tmp/repo',
      `HEAD ${SHA_A}`,
      'branch refs/heads/main',
      '',
      'worktree /tmp/wt\nwith\nnewline',
      `HEAD ${SHA_B}`,
      'branch refs/heads/feat',
      '',
      '',
    ].join('\0')
    expect(parseWorktreeListPorcelainZ(zOutput)).toEqual([
      {
        path: '/tmp/repo',
        head: SHA_A,
        branch: 'main',
        bare: false,
        detached: false,
        prunable: false,
      },
      {
        path: '/tmp/wt\nwith\nnewline',
        head: SHA_B,
        branch: 'feat',
        bare: false,
        detached: false,
        prunable: false,
      },
    ])
  })
})

describe('createWorktreeLister', () => {
  const plainStdout = `worktree /repo\nHEAD ${SHA_A}\nbranch refs/heads/main\n\n`
  const zStdout = `worktree /repo\0HEAD ${SHA_A}\0branch refs/heads/main\0\0`

  it('only falls back on unknown switch -z and rethrows all other errors', async () => {
    const calls: string[][] = []
    const lister = createWorktreeLister({
      git: async (_cwd, args) => {
        calls.push([...args])
        return failResult(128, 'fatal: not a git repository\n')
      },
      canonical: async (v) => v,
      platform: 'linux',
      env: () => ({}),
      now: () => 1_000,
    })

    await expect(lister('/repo')).rejects.toThrow(/not a git repository/)
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']])
  })

  it('caches legacy mode per executable and returns to -z on binary upgrade, PATH switch, or TTL', async () => {
    let now = 10_000
    let currentBinary: GitBinaryIdentity = { key: '/usr/bin/git', fingerprint: 'old-v1' }
    let zSupportedByKey: Record<string, boolean> = {
      '/usr/bin/git': false,
      '/usr/local/bin/git': true,
    }
    const calls: string[][] = []

    const lister = createWorktreeLister({
      git: async (_cwd, args) => {
        calls.push([...args])
        if (args.includes('-z')) {
          if (!zSupportedByKey[currentBinary.key]) {
            return failResult(129, "error: unknown switch `z'\nusage: git worktree list\n")
          }
          return okResult(zStdout)
        }
        return okResult(plainStdout)
      },
      canonical: async (v) => v,
      platform: 'linux',
      env: () => ({}),
      now: () => now,
      resolveBinary: async () => currentBinary,
    })

    // 1. First call probes -z, falls back to --porcelain, and remembers /usr/bin/git.
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([
      ['worktree', 'list', '--porcelain', '-z'],
      ['worktree', 'list', '--porcelain'],
    ])

    // 2. Second call uses --porcelain directly without failing on -z again.
    calls.length = 0
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([['worktree', 'list', '--porcelain']])

    // 3. Switching to another executable (/usr/local/bin/git) immediately tries -z.
    calls.length = 0
    currentBinary = { key: '/usr/local/bin/git', fingerprint: 'new-v2' }
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']])

    // 4. Switching back to unchanged /usr/bin/git still remembers it lacks -z.
    calls.length = 0
    currentBinary = { key: '/usr/bin/git', fingerprint: 'old-v1' }
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([['worktree', 'list', '--porcelain']])

    // 5. Upgrading /usr/bin/git in place (new stat fingerprint) immediately switches back to -z.
    calls.length = 0
    currentBinary = { key: '/usr/bin/git', fingerprint: 'upgraded-v2' }
    zSupportedByKey = { ...zSupportedByKey, '/usr/bin/git': true }
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']])

    // 6. When a wrapper shim upgrades without changing its stat fingerprint, TTL re-probes -z.
    zSupportedByKey = { ...zSupportedByKey, '/usr/bin/git': false }
    calls.length = 0
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([
      ['worktree', 'list', '--porcelain', '-z'],
      ['worktree', 'list', '--porcelain'],
    ])

    zSupportedByKey = { ...zSupportedByKey, '/usr/bin/git': true }
    now += LEGACY_WORKTREE_LIST_TTL_MS
    calls.length = 0
    expect(await lister('/repo')).toHaveLength(1)
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']])
  })

  it('rejects project paths containing newlines in legacy mode', async () => {
    const lister = createWorktreeLister({
      git: async (_cwd, args) => {
        if (args.includes('-z')) return failResult(129, "error: unknown switch `z'\n")
        return okResult(plainStdout)
      },
      canonical: async (v) => v,
      platform: 'linux',
      env: () => ({}),
      now: () => 1_000,
      resolveBinary: async () => ({ key: '/usr/bin/git', fingerprint: 'old' }),
    })

    await expect(lister('/tmp/repo\nwith-newline')).rejects.toThrow(/could not be parsed safely/i)
  })
})

describe('resolveGitBinary', () => {
  let root: string

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kettu-git-bin-'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('tracks path, symlink target, and stat changes for executable git binaries on POSIX', async () => {
    if (process.platform === 'win32') return
    const binA = path.join(root, 'bin-a')
    const binB = path.join(root, 'bin-b')
    const target1 = path.join(root, 'git-2.34')
    const target2 = path.join(root, 'git-2.47')
    await mkdir(binA)
    await mkdir(binB)
    await writeFile(target1, '#!/bin/sh\necho old\n')
    await writeFile(target2, '#!/bin/sh\necho new-version\n')
    await chmod(target1, 0o755)
    await chmod(target2, 0o755)

    const linkA = path.join(binA, 'git')
    await symlink(target1, linkA)
    const directB = path.join(binB, 'git')
    await writeFile(directB, '#!/bin/sh\necho b\n')
    await chmod(directB, 0o755)

    const first = await resolveGitBinary({ PATH: `${binA}:${binB}` }, 'linux')
    expect(first.key).toBe(linkA)
    expect(first.fingerprint).toContain('git-2.34')

    // Updating the underlying binary changes its fingerprint.
    await writeFile(target1, '#!/bin/sh\necho upgraded-in-place\n')
    await utimes(target1, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000))
    const afterEdit = await resolveGitBinary({ PATH: `${binA}:${binB}` }, 'linux')
    expect(afterEdit.key).toBe(linkA)
    expect(afterEdit.fingerprint).not.toBe(first.fingerprint)

    // Retargeting a symlink (e.g. Homebrew upgrade) changes realpath in the fingerprint.
    await rm(linkA)
    await symlink(target2, linkA)
    const afterRelink = await resolveGitBinary({ PATH: `${binA}:${binB}` }, 'linux')
    expect(afterRelink.fingerprint).toContain('git-2.47')
    expect(afterRelink.fingerprint).not.toBe(afterEdit.fingerprint)

    // Switching PATH picks a separate executable key.
    const fromB = await resolveGitBinary({ PATH: binB }, 'linux')
    expect(fromB.key).toBe(directB)
  })
})
