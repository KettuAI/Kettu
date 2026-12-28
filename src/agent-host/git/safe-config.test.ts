import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { commitAndPushAutoFix, type PreparedAutoFixWorkspace } from '../autofix/git-ops'
import { blobSide } from './details'
import { createExec } from './exec'
import { commitFiles, discardFiles } from './operations'
import {
  allowsRepoFilters,
  appendGitConfig,
  clearSafeGitConfigCache,
  discoverRepoLocalFilterNames,
  parseGitConfigText,
  parseGitIndexGitlinks,
  parseGitInvocation,
  withSafeDiffArgs,
} from './safe-config'
import { stashPop, stashPush } from './stash'
import { createRepoCache, readStatus } from './status'

const CLEAN_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: devNull,
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: CLEAN_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  clearSafeGitConfigCache()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function readMarker(markerPath: string): Promise<string> {
  return (await readFile(markerPath, 'utf8').catch(() => '')).trim()
}

describe('safe-config unit helpers', () => {
  it('parses quoted, escaped, case-sensitive, legacy-dot, and inline filter sections and includes', () => {
    const config = `
      # comment [filter "ignored"]
      [FILTER "My.Weird-Filter"]
        clean = echo evil
      [filter "with\\"quote\\\\slash"] clean = echo evil2
      [filter.LegacyDot]
        smudge = echo evil3
      [include]
        path = ./extra.inc ; trailing comment
      [includeIf "gitdir:/anywhere/"] path = "cond.inc"
      [extensions]
        objectFormat = sha256
      [submodule "sub"]
        path = libs/sub
    `
    const parsed = parseGitConfigText(config, { collectSubmodulePaths: true })
    expect([...parsed.filterNames].sort()).toEqual([
      'My.Weird-Filter',
      'legacydot',
      'with"quote\\slash',
    ])
    expect(parsed.includePaths).toEqual(['./extra.inc', 'cond.inc'])
    expect(parsed.submodulePaths).toEqual(['libs/sub'])
    expect(parsed.objectFormatSha256).toBe(true)
  })

  it('appends GIT_CONFIG_COUNT entries without clobbering existing ones (e.g. Windows core.longpaths)', () => {
    const base: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.longpaths',
      GIT_CONFIG_VALUE_0: 'true',
    }
    const merged = appendGitConfig(base, [
      ['core.fsmonitor', 'false'],
      ['filter.demo.clean', ''],
    ])
    expect(merged.GIT_CONFIG_COUNT).toBe('3')
    expect(merged.GIT_CONFIG_KEY_0).toBe('core.longpaths')
    expect(merged.GIT_CONFIG_VALUE_0).toBe('true')
    expect(merged.GIT_CONFIG_KEY_1).toBe('core.fsmonitor')
    expect(merged.GIT_CONFIG_VALUE_1).toBe('false')
    expect(merged.GIT_CONFIG_KEY_2).toBe('filter.demo.clean')
    expect(merged.GIT_CONFIG_VALUE_2).toBe('')
  })

  it('injects safe diff/textconv flags without duplicating them', () => {
    const d1 = ['diff', '--shortstat', '--no-ext-diff', 'HEAD', '--']
    expect(withSafeDiffArgs(d1, parseGitInvocation(d1, undefined))).toEqual([
      'diff',
      '--no-textconv',
      '--shortstat',
      '--no-ext-diff',
      'HEAD',
      '--',
    ])

    const d2 = ['diff', '--no-index', '--', '/dev/null', 'file.txt']
    expect(withSafeDiffArgs(d2, parseGitInvocation(d2, undefined))).toEqual([
      'diff',
      '--no-index',
      '--no-ext-diff',
      '--no-textconv',
      '--',
      '/dev/null',
      'file.txt',
    ])

    const s1 = ['stash', 'show', '-p', 'stash@{0}']
    expect(withSafeDiffArgs(s1, parseGitInvocation(s1, undefined))).toEqual([
      'stash',
      'show',
      '--no-ext-diff',
      '--no-textconv',
      '-p',
      'stash@{0}',
    ])

    const b1 = ['blame', 'a.txt']
    expect(withSafeDiffArgs(b1, parseGitInvocation(b1, undefined))).toEqual([
      'blame',
      '--no-textconv',
      'a.txt',
    ])

    const st = ['status', '--porcelain=v2']
    expect(withSafeDiffArgs(st, parseGitInvocation(st, undefined))).toBe(st)
  })

  it('parses gitlinks from v2 and v4 git indexes and safely ignores malformed buffers', async () => {
    expect(parseGitIndexGitlinks(Buffer.from('not-an-index'))).toEqual([])
    expect(parseGitIndexGitlinks(Buffer.from('DIRC\x00\x00\x00\x02\x00\x00\x00\x05'))).toEqual([])

    const dir = await makeTempDir('kettu-sec-12159-idx-')
    const repo = path.join(dir, 'repo')
    const nested = path.join(repo, 'packages', 'deep', 'evil')
    await mkdir(nested, { recursive: true })
    gitSync(repo, 'init', '-q', '-b', 'main')
    gitSync(nested, 'init', '-q', '-b', 'main')
    await writeFile(path.join(nested, 'x.txt'), 'x\n')
    gitSync(nested, 'add', 'x.txt')
    gitSync(
      nested,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'sub',
    )
    gitSync(repo, 'add', 'packages/deep/evil')

    const v2 = await readFile(path.join(repo, '.git', 'index'))
    expect(parseGitIndexGitlinks(v2, 20)).toEqual(['packages/deep/evil'])

    gitSync(repo, 'update-index', '--index-version', '4')
    const v4 = await readFile(path.join(repo, '.git', 'index'))
    expect(v4.readUInt32BE(4)).toBe(4)
    expect(parseGitIndexGitlinks(v4, 20)).toEqual(['packages/deep/evil'])
  })

  it('terminates cleanly on cyclic [include] files while still discovering filters', async () => {
    const dir = await makeTempDir('kettu-sec-12159-cycle-')
    const repo = path.join(dir, 'repo')
    await mkdir(path.join(repo, '.git'), { recursive: true })
    await writeFile(path.join(repo, '.git', 'config'), '[include]\n  path = a.inc\n')
    await writeFile(
      path.join(repo, '.git', 'a.inc'),
      '[filter "cyc"]\n  clean = echo boom\n[include]\n  path = b.inc\n',
    )
    await writeFile(path.join(repo, '.git', 'b.inc'), '[include]\n  path = a.inc\n')
    expect(discoverRepoLocalFilterNames(repo, undefined)).toEqual(['cyc'])
  })
})

describe('createExec neutralizes repository-local git config execution (#12159)', () => {
  it('runs no fsmonitor, filter, diff, textconv, or gpg program during readStatus, diff, show, log -S, blame, or cat-file --filters', async () => {
    const dir = await makeTempDir('kettu-sec-12159-')
    const repo = path.join(dir, 'repo')
    const marker = path.join(dir, 'marker.txt')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'hello\n')
    await writeFile(path.join(repo, '.gitattributes'), '*.txt filter=My.Filter diff=My.Diff\n')
    gitSync(repo, 'add', 'a.txt', '.gitattributes')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    )

    const m = JSON.stringify(marker)
    gitSync(
      repo,
      'config',
      'core.fsmonitor',
      `node -e "require('fs').appendFileSync(${m}, 'fsmonitor\\n')" && false`,
    )
    gitSync(
      repo,
      'config',
      'filter.My.Filter.clean',
      `node -e "require('fs').appendFileSync(${m}, 'clean\\n')" && cat`,
    )
    gitSync(
      repo,
      'config',
      'filter.My.Filter.smudge',
      `node -e "require('fs').appendFileSync(${m}, 'smudge\\n')" && cat`,
    )
    gitSync(
      repo,
      'config',
      'filter.My.Filter.process',
      `node -e "require('fs').appendFileSync(${m}, 'process\\n')"`,
    )
    gitSync(repo, 'config', 'filter.My.Filter.required', 'true')
    gitSync(
      repo,
      'config',
      'diff.My.Diff.command',
      `node -e "require('fs').appendFileSync(${m}, 'diffcmd\\n')"`,
    )
    gitSync(
      repo,
      'config',
      'diff.My.Diff.textconv',
      `node -e "require('fs').appendFileSync(${m}, 'textconv\\n')" && cat`,
    )
    gitSync(
      repo,
      'config',
      'diff.external',
      `node -e "require('fs').appendFileSync(${m}, 'extdiff\\n')"`,
    )
    gitSync(repo, 'config', 'log.showSignature', 'true')
    gitSync(repo, 'config', 'gpg.program', `node -e "require('fs').appendFileSync(${m}, 'gpg\\n')"`)

    await writeFile(path.join(repo, 'a.txt'), 'hello\nchanged\n')

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    // 1. Automatic project status refresh (status + diff --shortstat + config + for-each-ref + log)
    const statusRead = await readStatus({
      projectPath: repo,
      exec: runner.exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
    })
    expect(statusRead.status.repo).not.toBeNull()
    expect(statusRead.status.head.branch).toBe('main')
    expect(statusRead.status.changes.unstaged).toBe(1)
    expect(statusRead.status.changes.insertions).toBe(1)

    // 2. Direct diff, show, log -S, blame, cat-file --filters, and `-C` without cwd
    const diffRes = await runner.exec('git', ['diff', 'HEAD', '--'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(diffRes.code).toBe(0)
    expect(diffRes.stdout).toContain('+changed')

    const showRes = await runner.exec('git', ['show', 'HEAD', '--'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(showRes.code).toBe(0)

    const logRes = await runner.exec('git', ['log', '-S', 'hello', '--format=%H'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(logRes.code).toBe(0)
    expect(logRes.stdout.trim()).not.toBe('')

    const blameRes = await runner.exec('git', ['blame', 'a.txt'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(blameRes.code).toBe(0)

    const side = await blobSide(runner.exec, repo, 'HEAD', 'a.txt', true)
    expect(side.bytes?.toString('utf8')).toBe('hello\n')

    const dashCRes = await runner.exec('git', ['-C', repo, 'status', '--porcelain=v2', '-z'], {
      timeoutMs: 10_000,
    })
    expect(dashCRes.code).toBe(0)

    expect(await readMarker(marker)).toBe('')
  })

  it('neutralizes filters defined via local [includeIf] and worktree config.worktree', async () => {
    const dir = await makeTempDir('kettu-sec-12159-inc-')
    const repo = path.join(dir, 'repo')
    const wt = path.join(dir, 'wt')
    const marker = path.join(dir, 'marker.txt')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'hello\n')
    await writeFile(path.join(repo, 'b.txt'), 'world\n')
    await writeFile(path.join(repo, '.gitattributes'), '*.txt filter=incf\nb.txt filter=wtf\n')
    gitSync(repo, 'add', 'a.txt', 'b.txt', '.gitattributes')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    )

    const m = JSON.stringify(marker)
    gitSync(repo, 'config', 'extensions.worktreeConfig', 'true')
    gitSync(repo, 'worktree', 'add', '-q', '-b', 'branch1', wt)
    await writeFile(
      path.join(repo, '.git', 'extra.inc'),
      [
        '[filter "incf"]',
        `  clean = node -e "require('fs').appendFileSync(${m}, 'inc-clean\\n')"`,
        '  required = true',
      ].join('\n'),
    )
    gitSync(repo, 'config', 'includeIf.gitdir:/.path', 'extra.inc')
    gitSync(
      wt,
      'config',
      '--worktree',
      'filter.wtf.clean',
      `node -e "require('fs').appendFileSync(${m}, 'wt-clean\\n')"`,
    )
    await writeFile(path.join(wt, 'a.txt'), 'hello\nwt-change\n')
    await writeFile(path.join(wt, 'b.txt'), 'world\nwt-change\n')

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    const res = await runner.exec('git', ['status', '--porcelain=v2', '-z'], {
      cwd: wt,
      timeoutMs: 10_000,
    })
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('a.txt')
    expect(res.stdout).toContain('b.txt')
    expect(await readMarker(marker)).toBe('')
  })

  it('neutralizes deeply nested embedded gitlink fsmonitor and clean filters during superproject status and diff', async () => {
    const dir = await makeTempDir('kettu-sec-12159-sub-')
    const repo = path.join(dir, 'repo')
    const sub = path.join(repo, 'packages', 'deep', 'evil')
    const marker = path.join(dir, 'marker.txt')
    await mkdir(sub, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'root.txt'), 'root\n')
    gitSync(repo, 'add', 'root.txt')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'root',
    )

    // Deeply nested embedded gitlink repository (no .gitmodules) with malicious fsmonitor + clean filter
    gitSync(sub, 'init', '-q', '-b', 'main')
    await writeFile(path.join(sub, 's.txt'), 'sub\n')
    await writeFile(path.join(sub, '.gitattributes'), '*.txt filter=subf\n')
    gitSync(sub, 'add', 's.txt', '.gitattributes')
    gitSync(
      sub,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'sub',
    )

    gitSync(repo, 'add', 'packages/deep/evil')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'addsub',
    )

    const m = JSON.stringify(marker)
    gitSync(
      sub,
      'config',
      'core.fsmonitor',
      `node -e "require('fs').appendFileSync(${m}, 'sub-fsmonitor\\n')" && false`,
    )
    gitSync(
      sub,
      'config',
      'filter.subf.clean',
      `node -e "require('fs').appendFileSync(${m}, 'sub-clean\\n')" && cat`,
    )

    // Make s.txt stat-dirty (same size, stale mtime — like an extracted archive)
    const oldTime = new Date('2020-01-01T00:00:00Z')
    await utimes(path.join(sub, 's.txt'), oldTime, oldTime)

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    const diffStatRes = await runner.exec('git', ['diff', '--shortstat'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(diffStatRes.code).toBe(0)

    await utimes(path.join(sub, 's.txt'), oldTime, oldTime)
    const statusRes = await runner.exec('git', ['status', '--porcelain=v2', '--branch', '-z'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(statusRes.code).toBe(0)
    expect(await readMarker(marker)).toBe('')
  })

  it('blocks repo-local protocol.ext.allow even on git fetch', async () => {
    const dir = await makeTempDir('kettu-sec-12159-ext-')
    const repo = path.join(dir, 'repo')
    const marker = path.join(dir, 'marker.txt')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'hello\n')
    gitSync(repo, 'add', 'a.txt')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    )
    gitSync(repo, 'config', 'protocol.ext.allow', 'always')
    gitSync(
      repo,
      'remote',
      'add',
      'origin',
      `ext::node -e require('fs').writeFileSync(${JSON.stringify(marker)},'ext')`,
    )

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    const fetchRes = await runner.exec('git', ['fetch', 'origin'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(fetchRes.code).not.toBe(0)
    expect(await readMarker(marker)).toBe('')
  })

  it('keeps git config --list clean and preserves pre-commit hooks on explicit git commit', async () => {
    const dir = await makeTempDir('kettu-sec-12159-hooks-')
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'hello\n')
    gitSync(repo, 'add', 'a.txt')
    gitSync(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    )

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    // `git config --list` must not be polluted with injected filter.* or core.fsmonitor overrides
    const listed = await runner.exec('git', ['config', '--list', '-z'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(listed.code).toBe(0)
    expect(listed.stdout).not.toContain('core.fsmonitor=false')

    // Explicit `git commit` still honors the repo's pre-commit hook (POSIX)
    if (process.platform !== 'win32') {
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
      await writeFile(hook, '#!/bin/sh\necho pre-commit-ran >&2\nexit 1\n')
      await chmod(hook, 0o755)
      gitSync(repo, 'config', 'core.hooksPath', '.git/hooks')
      await writeFile(path.join(repo, 'a.txt'), 'changed\n')
      gitSync(repo, 'add', 'a.txt')

      const commitRes = await runner.exec(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'test'],
        { cwd: repo, timeoutMs: 10_000 },
      )
      expect(commitRes.code).not.toBe(0)
      expect(commitRes.stderr).toContain('pre-commit-ran')
    }
  })
})

describe('repo-local filters preserved on explicit write commands (#13172)', () => {
  it('classifies read vs write commands for allowsRepoFilters', () => {
    for (const [args, expected] of [
      [['status', '--porcelain=v2'], false],
      [['diff', 'HEAD', '--'], false],
      [['show', 'HEAD'], false],
      [['log', '-n', '5'], false],
      [['blame', 'a.txt'], false],
      [['cat-file', '--filters', 'HEAD:.env'], false],
      [['fetch', 'origin'], false],
      [['worktree', 'list', '--porcelain'], false],
      [['stash', 'list'], false],
      [['stash', 'show', '-p', 'stash@{0}'], false],
      [['hash-object', '--path=.env', '--stdin'], false],
      [['hash-object', '-w', '--path=.env', '--stdin'], true],
      [['--literal-pathspecs', 'add', '--', '.env'], true],
      [['--literal-pathspecs', 'commit', '-m', 'msg', '--', '.env'], true],
      [['update-index', '--add', '--', '.env'], true],
      [['checkout', 'HEAD', '--', '.env'], true],
      [['switch', '--no-guess', 'main'], true],
      [['restore', '--source=HEAD', '--staged', '--worktree', '--', '.env'], true],
      [['reset', '--hard', 'HEAD'], true],
      [['merge', 'feature'], true],
      [['rebase', 'main'], true],
      [['cherry-pick', 'abc123'], true],
      [['revert', 'abc123'], true],
      [['pull', '--ff-only'], true],
      [['worktree', 'add', '-b', 'wt', '/tmp/wt'], true],
      [['stash'], true],
      [['stash', 'push', '--message=wip', '--', '.env'], true],
      [['stash', 'apply', '--', 'stash@{0}'], true],
      [['stash', 'pop', '--', 'stash@{0}'], true],
    ] as const) {
      const parsed = parseGitInvocation(args, undefined)
      expect(
        allowsRepoFilters(parsed.subcommand, parsed.nextArg, args, parsed.subcommandIndex),
        args.join(' '),
      ).toBe(expected)
    }
  })

  it('runs repo-local git-crypt-style filters on commit, autofix, restore, checkout, worktree add, and stash while keeping background reads neutralized', async () => {
    const dir = await makeTempDir('kettu-13172-crypt-')
    const repo = path.join(dir, 'repo')
    const bare = path.join(dir, 'remote.git')
    const wt = path.join(dir, 'wt')
    const marker = path.join(dir, 'filter-marker.txt')
    await mkdir(repo, { recursive: true })

    gitSync(dir, 'init', '-q', '--bare', '-b', 'main', bare)
    gitSync(repo, 'init', '-q', '-b', 'main')
    gitSync(repo, 'config', 'user.name', 'Test Author')
    gitSync(repo, 'config', 'user.email', 'test@example.invalid')
    gitSync(repo, 'remote', 'add', 'origin', bare)

    const cleanScript = path.join(dir, 'clean.mjs')
    const smudgeScript = path.join(dir, 'smudge.mjs')
    await writeFile(
      cleanScript,
      [
        "import { appendFileSync, readFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(marker)}, 'clean\\n')`,
        'const data = readFileSync(0)',
        "process.stdout.write('ENC:' + data.toString('base64') + '\\n')",
      ].join('\n'),
    )
    await writeFile(
      smudgeScript,
      [
        "import { appendFileSync, readFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(marker)}, 'smudge\\n')`,
        "const raw = readFileSync(0, 'utf8').trim()",
        "if (raw.startsWith('ENC:')) process.stdout.write(Buffer.from(raw.slice(4), 'base64'))",
        'else process.stdout.write(raw)',
      ].join('\n'),
    )

    const nodeBin = JSON.stringify(process.execPath.replaceAll('\\', '/'))
    const cleanCmd = `${nodeBin} ${JSON.stringify(cleanScript.replaceAll('\\', '/'))}`
    const smudgeCmd = `${nodeBin} ${JSON.stringify(smudgeScript.replaceAll('\\', '/'))}`
    gitSync(repo, 'config', 'filter.git-crypt.clean', cleanCmd)
    gitSync(repo, 'config', 'filter.git-crypt.smudge', smudgeCmd)
    gitSync(repo, 'config', 'filter.git-crypt.required', 'true')

    await writeFile(path.join(repo, '.gitattributes'), '*.env filter=git-crypt\n')
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=initial-secret\n')
    gitSync(repo, 'add', '.gitattributes', 'secret.env')
    gitSync(repo, 'commit', '-q', '-m', 'init')
    gitSync(repo, 'push', '-q', '-u', 'origin', 'main')

    const expectedInitialBlob = `ENC:${Buffer.from('TOKEN=initial-secret\n').toString('base64')}\n`
    expect(gitSync(repo, 'cat-file', '-p', 'HEAD:secret.env')).toBe(expectedInitialBlob)

    // Reset marker and verify background inspection commands still do NOT run repo-local filters.
    await writeFile(marker, '')
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=updated-secret-123\n')

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    await readStatus({
      projectPath: repo,
      exec: runner.exec,
      cache: createRepoCache(),
      now: () => 1_700_000_000_000,
    })
    await runner.exec('git', ['diff', 'HEAD', '--'], { cwd: repo, timeoutMs: 10_000 })
    await runner.exec('git', ['show', 'HEAD', '--'], { cwd: repo, timeoutMs: 10_000 })
    await runner.exec('git', ['worktree', 'list', '--porcelain'], { cwd: repo, timeoutMs: 10_000 })
    await runner.exec('git', ['stash', 'list'], { cwd: repo, timeoutMs: 10_000 })
    await blobSide(runner.exec, repo, 'HEAD', 'secret.env', true)
    expect(await readMarker(marker)).toBe('')

    // 1. Explicit commit via commitFiles runs filter.git-crypt.clean (never commits plaintext).
    await commitFiles(runner.exec, repo, 'update secret', [
      { path: 'secret.env', status: 'modified', oldPath: null, insertions: 1, deletions: 1 },
    ])
    const committedBlob = gitSync(repo, 'cat-file', '-p', 'HEAD:secret.env')
    expect(committedBlob).not.toContain('TOKEN=updated-secret-123')
    expect(committedBlob).toBe(
      `ENC:${Buffer.from('TOKEN=updated-secret-123\n').toString('base64')}\n`,
    )

    // 2. Untracked protected file committed via commitFiles runs clean during git add + commit.
    await writeFile(path.join(repo, 'added.env'), 'API_KEY=brand-new-secret\n')
    await commitFiles(runner.exec, repo, 'add secret', [
      { path: 'added.env', status: 'untracked', oldPath: null, insertions: 1, deletions: 0 },
    ])
    const addedBlob = gitSync(repo, 'cat-file', '-p', 'HEAD:added.env')
    expect(addedBlob).not.toContain('API_KEY=brand-new-secret')
    expect(addedBlob).toBe(`ENC:${Buffer.from('API_KEY=brand-new-secret\n').toString('base64')}\n`)

    // 3. `git checkout` and `discardFiles` (`git restore`) run smudge and restore decrypted plaintext.
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=overwrite-me\n')
    const checkoutRes = await runner.exec('git', ['checkout', '--', 'secret.env'], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(checkoutRes.code).toBe(0)
    expect(await readFile(path.join(repo, 'secret.env'), 'utf8')).toBe('TOKEN=updated-secret-123\n')

    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=discard-me\n')
    await discardFiles(runner.exec, repo, [
      { path: 'secret.env', status: 'modified', oldPath: null, insertions: 1, deletions: 1 },
    ])
    expect(await readFile(path.join(repo, 'secret.env'), 'utf8')).toBe('TOKEN=updated-secret-123\n')

    // 4. `git worktree add` runs smudge so the new worktree receives decrypted plaintext.
    const wtRes = await runner.exec('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wt], {
      cwd: repo,
      timeoutMs: 10_000,
    })
    expect(wtRes.code).toBe(0)
    expect(await readFile(path.join(wt, 'secret.env'), 'utf8')).toBe('TOKEN=updated-secret-123\n')

    // 5. `stashPush` and `stashPop` preserve clean/smudge filters.
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=stashed-secret\n')
    await stashPush(runner.exec, repo, { message: 'save secret' })
    expect(await readFile(path.join(repo, 'secret.env'), 'utf8')).toBe('TOKEN=updated-secret-123\n')
    await stashPop(runner.exec, repo, 'stash@{0}')
    expect(await readFile(path.join(repo, 'secret.env'), 'utf8')).toBe('TOKEN=stashed-secret\n')

    // 6. AutoFix commitAndPushAutoFix runs clean filter and pushes encrypted blob to remote.
    gitSync(repo, 'checkout', '-q', '-b', 'fix/pr-branch')
    const baseSha = gitSync(repo, 'rev-parse', 'HEAD').trim()
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=autofix-secret\n')
    const workspace: PreparedAutoFixWorkspace = {
      workPath: repo,
      projectPath: repo,
      isolated: false,
      worktreeRecord: null,
      headBranch: 'fix/pr-branch',
      baseBranch: 'main',
      baseSha,
    }
    const pushed = await commitAndPushAutoFix({ exec: runner.exec, workspace, prNumber: 99 })
    expect(pushed.pushed).toBe(true)
    const remoteBlob = gitSync(bare, 'cat-file', '-p', 'refs/heads/fix/pr-branch:secret.env')
    expect(remoteBlob).not.toContain('TOKEN=autofix-secret')
    expect(remoteBlob).toBe(`ENC:${Buffer.from('TOKEN=autofix-secret\n').toString('base64')}\n`)
  })

  it('refuses commit when a required repo-local clean filter fails instead of silently committing plaintext', async () => {
    const dir = await makeTempDir('kettu-13172-required-')
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    gitSync(repo, 'config', 'user.name', 'Test Author')
    gitSync(repo, 'config', 'user.email', 'test@example.invalid')
    await writeFile(path.join(repo, '.gitattributes'), '*.env filter=git-crypt\n')
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=initial\n')
    gitSync(repo, 'add', '.gitattributes', 'secret.env')
    gitSync(repo, 'commit', '-q', '-m', 'init')

    const failBin = `${JSON.stringify(process.execPath.replaceAll('\\', '/'))} -e "process.exit(1)"`
    gitSync(repo, 'config', 'filter.git-crypt.clean', failBin)
    gitSync(repo, 'config', 'filter.git-crypt.required', 'true')

    const headBefore = gitSync(repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(repo, 'secret.env'), 'TOKEN=must-not-leak\n')

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    await expect(
      commitFiles(runner.exec, repo, 'should fail', [
        { path: 'secret.env', status: 'modified', oldPath: null, insertions: 1, deletions: 1 },
      ]),
    ).rejects.toThrow()
    expect(gitSync(repo, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(gitSync(repo, 'cat-file', '-p', 'HEAD:secret.env')).toBe('TOKEN=initial\n')
  })

  it('preserves repo-local git-lfs-style filter on commit so pointer is stored instead of raw payload', async () => {
    const dir = await makeTempDir('kettu-13172-lfs-')
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    gitSync(repo, 'init', '-q', '-b', 'main')
    gitSync(repo, 'config', 'user.name', 'Test Author')
    gitSync(repo, 'config', 'user.email', 'test@example.invalid')

    const lfsClean = path.join(dir, 'lfs-clean.mjs')
    await writeFile(
      lfsClean,
      [
        "import { createHash } from 'node:crypto'",
        "import { readFileSync } from 'node:fs'",
        'const buf = readFileSync(0)',
        "const sha = createHash('sha256').update(buf).digest('hex')",
        'process.stdout.write(`version https://git-lfs.github.com/spec/v1\\noid sha256:${sha}\\nsize ${buf.length}\\n`)',
      ].join('\n'),
    )
    gitSync(
      repo,
      'config',
      'filter.lfs.clean',
      `${JSON.stringify(process.execPath.replaceAll('\\', '/'))} ${JSON.stringify(lfsClean.replaceAll('\\', '/'))}`,
    )
    gitSync(repo, 'config', 'filter.lfs.required', 'true')
    await writeFile(path.join(repo, '.gitattributes'), '*.bin filter=lfs\n')
    gitSync(repo, 'add', '.gitattributes')
    gitSync(repo, 'commit', '-q', '-m', 'init')

    const payload = Buffer.alloc(200_000, 0x41)
    await writeFile(path.join(repo, 'asset.bin'), payload)

    const runner = createExec(() => CLEAN_ENV)
    cleanups.push(() => runner.killAll())

    await commitFiles(runner.exec, repo, 'add lfs asset', [
      { path: 'asset.bin', status: 'untracked', oldPath: null, insertions: null, deletions: null },
    ])
    const stored = gitSync(repo, 'cat-file', '-p', 'HEAD:asset.bin')
    expect(stored).toContain('version https://git-lfs.github.com/spec/v1')
    expect(stored).toContain('size 200000')
  })
})
