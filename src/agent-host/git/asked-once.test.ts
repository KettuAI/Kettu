// What one status read leaves behind answers the next questions, so git is not asked twice.

import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitStatus } from '@shared/git'
import type { GitServiceApi } from './api'
import { readChanges, readFileDiff } from './details'
import { createExec, type Exec } from './exec'
import { headFileOf } from './parse'
import { createGitServiceApi } from './service'
import { classifySharedChange, watchGitDir, type GitDirChange, type WatchFn } from './watch'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

type Heard = (event: string, filename: string | null) => void

/** A watch that never hears anything by itself. */
function silentWatch(heard: Map<string, Heard> = new Map()): WatchFn {
  return (folder, _options, listener) => {
    heard.set(folder, listener)
    return Object.assign(new EventEmitter(), { close() {} }) as unknown as FSWatcher
  }
}

describe('a status read and what is asked after it', () => {
  let root: string
  let repo: string
  let asked: string[]
  let service: GitServiceApi
  let time: number
  const runner = createExec(() => ENV)
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim()
  const exec: Exec = (file, args, options) => {
    asked.push(args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c') ?? '')
    return runner.exec(file, args, options)
  }
  const readAgain = (): Promise<GitStatus> => {
    time += 60_000
    return service.status(repo)
  }
  const put = async (name: string, text: string): Promise<void> => {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true })
    await writeFile(path.join(repo, name), text)
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-asked-')))
    repo = path.join(root, 'repo')
    await mkdir(repo)
    git('init', '-q', '-b', 'main')
    git('config', 'core.autocrlf', 'false')
    await put('.gitattributes', '*.crlf text eol=crlf\n')
    await put('a b.crlf', 'one\ntwo\n')
    await put('old.txt', 'a file to rename\nwith two lines\n')
    git('add', '-A')
    git('commit', '-qm', 'one')
    asked = []
    // The clock only moves when a test says so, so what was read stays new.
    time = 1_000_000
    service = createGitService(
      { env: ENV, log: () => {} },
      { exec, watch: silentWatch(), now: () => time },
    )
    service.retain(repo, 'test')
  })

  afterEach(async () => {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  })

  it('lists the changes and shows a diff from the status just read', async () => {
    await put('a b.crlf', 'one\r\nthree\r\nfour\r\n')
    await put('new/deep/file.txt', 'x\ny\n')
    git('mv', 'old.txt', 'renamed.txt')
    await put('old.txt', 'untracked now\n')
    await service.status(repo)
    await readAgain()
    const plain = (await readChanges(runner.exec, repo, false)).files
    expect(plain.map((file) => file.path)).toContain('new/deep/file.txt')

    asked = []
    expect(await service.changes(repo)).toEqual(plain)
    expect(asked).toEqual([])

    for (const name of ['a b.crlf', 'new/deep/file.txt', 'old.txt']) {
      expect(await service.fileDiff(repo, name, null, null)).toEqual(
        await readFileDiff(runner.exec, repo, name, null, null, false),
      )
    }
    // One for the changed file, none for the new one, and two for the name that a rename left.
    expect(asked).toEqual(['cat-file', 'cat-file', 'cat-file'])
  })

  it('reads the branch and its commits once after a commit made elsewhere', async () => {
    await service.status(repo)
    await put('a b.crlf', 'one\r\n')
    git('commit', '-qam', 'two')
    asked = []
    const after = await readAgain()
    expect(after.commits[0]?.subject).toBe('two')
    expect(asked.filter((name) => name === 'log')).toHaveLength(1)
    await readAgain()
    expect(asked.filter((name) => name === 'log')).toHaveLength(1)
  })
})

describe('headFileOf', () => {
  const oid = 'a'.repeat(40)
  const entry = (modes: string, name: string): string => `1 .M N... ${modes} ${oid} ${oid} ${name}`

  it('tells what HEAD has at a path, and when it cannot tell', () => {
    const output = [
      '# branch.head main',
      entry('100755 100755 100755', 'a b'),
      entry('000000 100644 100644', 'added'),
      entry('160000 160000 160000', 'module'),
      `2 R. N... 100644 100644 100644 ${oid} ${oid} R100 to`,
      'from',
      '? from',
      '? new',
      '',
    ].join('\0')
    expect(headFileOf(output, 'a b')).toEqual({ oid, mode: '100755' })
    expect(headFileOf(output, 'added')).toBeNull()
    expect(headFileOf(output, 'module')).toBeNull()
    expect(headFileOf(output, 'new')).toBeNull()
    expect(headFileOf(output, 'from')).toBeUndefined()
    expect(headFileOf(output, 'unchanged')).toBeUndefined()
  })
})

describe('a linked worktree and the main checkout', () => {
  it('does not hear of what the main checkout stages', async () => {
    const heard = new Map<string, Heard>()
    const changes: GitDirChange[] = []
    const watch = await watchGitDir({
      gitDir: '/mock/.git/worktrees/one',
      commonDir: '/mock/.git',
      watch: silentWatch(heard),
      onDirty: (change) => changes.push(change),
      onChange: () => {},
      onError: () => {},
    })
    const shared = heard.get('/mock/.git')!
    for (const name of ['index', 'index.lock', 'ORIG_HEAD', 'COMMIT_EDITMSG']) {
      shared('rename', name)
    }
    expect(changes).toEqual([])
    shared('rename', 'packed-refs')
    heard.get('/mock/.git/worktrees/one')!('rename', 'index')
    expect(changes).toEqual([
      { refs: true, worktree: false },
      { refs: false, worktree: true },
    ])
    watch.close()
  })

  it('hears of a branch switched there, and of a change without a name', () => {
    expect(classifySharedChange('HEAD')).toEqual({ refs: true, worktree: false })
    expect(classifySharedChange('config')).toEqual({ refs: true, worktree: true })
    expect(classifySharedChange(null)).toEqual({ refs: true, worktree: true })
  })
})
