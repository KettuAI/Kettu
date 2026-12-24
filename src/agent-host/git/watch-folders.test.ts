import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { lstatSync, readdirSync, watch as watchDisk, type FSWatcher } from 'node:fs'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { devNull } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { tempFolder } from '../testing/temp'
import { RefPoll } from './ref-poll'
import {
  watchGitDir,
  type GitDirChange,
  type GitDirWatch,
  type GitDirWatchOptions,
  type WatchFn,
} from './watch'

const REFS: GitDirChange = { refs: true, worktree: false }

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused by the test`), { code })
}

/**
 * Watches of single folders as Linux has them, told by hand: `tell` gives each watched folder what
 * came, went or changed in it since, and nothing of what is below it or was there before. A folder
 * that was deleted tells nothing more, also when there is a new one of its name.
 */
class Folders {
  /** Says why a folder cannot be watched. */
  refuse: (folder: string) => NodeJS.ErrnoException | null = () => null
  private readonly open = new Map<
    FSWatcher,
    { folder: string; seen: Map<string, string>; listener: Parameters<WatchFn>[2] }
  >()

  readonly watch: WatchFn = (folder, { recursive }, listener) => {
    if (recursive) throw errno('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM')
    const refused = this.refuse(folder)
    if (refused) throw refused
    const watcher = new EventEmitter() as unknown as FSWatcher
    watcher.close = () => void this.open.delete(watcher)
    this.open.set(watcher, { folder, seen: list(folder), listener })
    return watcher
  }

  get watched(): string[] {
    return [...this.open.values()].map(({ folder }) => folder).sort()
  }

  tell(): void {
    for (const [watcher, item] of [...this.open]) {
      const before = item.seen
      const now = exists(item.folder) ? list(item.folder) : new Map<string, string>()
      if (now.get('.') !== before.get('.')) continue
      item.seen = now
      for (const name of new Set([...before.keys(), ...now.keys()])) {
        if (before.get(name) === now.get(name) || !this.open.has(watcher)) continue
        item.listener(before.has(name) && now.has(name) ? 'change' : 'rename', name)
        // One that went and came again is told as both.
        if (before.has(name) && now.has(name)) item.listener('rename', name)
      }
    }
  }
}

function exists(at: string): boolean {
  return lstatSync(at, { throwIfNoEntry: false }) !== undefined
}

/** What is in a folder, each file with its state and each folder with which one it is. */
function list(folder: string): Map<string, string> {
  const of = (at: string): string => {
    const info = lstatSync(at, { bigint: true })
    return `${info.ino}:${info.isDirectory() ? info.birthtimeNs : info.mtimeNs}`
  }
  return new Map([
    ['.', of(folder)],
    ...readdirSync(folder).map((name) => [name, of(path.join(folder, name))] as const),
  ])
}

async function repository(...init: string[]) {
  const root = await realpath(await tempFolder('kettu-watch-folders-'))
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: path.join(root, 'app'),
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  await mkdir(path.join(root, 'app'))
  git('init', '-q', '-b', 'main', ...init)
  await writeFile(path.join(root, 'app', 'a.txt'), 'one')
  git('add', '.')
  git('commit', '-qm', 'one')
  const gitDir = path.join(root, 'app', '.git')
  return { root, git, gitDir, refs: (...names: string[]) => path.join(gitDir, 'refs', ...names) }
}

async function watching(options: Partial<GitDirWatchOptions> & { gitDir: string }) {
  const dirty: GitDirChange[] = []
  const errors: Error[] = []
  const handle: GitDirWatch = await watchGitDir({
    commonDir: options.gitDir,
    debounceMs: 5,
    pollMs: 10,
    onDirty: (change) => dirty.push(change),
    onChange: () => {},
    onError: (error) => errors.push(error),
    ...options,
  })
  onTestFinished(() => handle.close())
  return { handle, dirty, errors }
}

describe('a git dir watched one folder at a time', () => {
  it('tells tags, branches with a slash, the stash and packed refs', async () => {
    const { root, git, gitDir } = await repository()
    git('branch', 'feature/deep/x')
    git('tag', 'v/1')
    git('update-ref', 'refs/remotes/origin/fix/y', 'HEAD')
    const next = git('commit-tree', '-m', 'two', 'HEAD^{tree}').trim()
    const folders = new Folders()
    const { handle, dirty } = await watching({ gitDir, watch: folders.watch })
    expect(handle).toMatchObject({ mode: 'fallback', alive: true })
    await writeFile(path.join(root, 'app', 'a.txt'), 'two')
    for (const args of [
      ['tag', 'v1'],
      ['tag', '-f', 'v/1', next],
      ['update-ref', 'refs/heads/feature/deep/x', next],
      ['update-ref', 'refs/remotes/origin/fix/y', next],
      ['stash'],
      ['pack-refs', '--all', '--no-prune'],
    ]) {
      folders.tell()
      dirty.length = 0
      git(...args)
      folders.tell()
      expect(dirty, args.join(' ')).toContainEqual(REFS)
    }
  })

  it('follows a folder that comes, with what is in it before it is watched', async () => {
    const { git, gitDir, refs } = await repository()
    const next = git('commit-tree', '-m', 'two', 'HEAD^{tree}').trim()
    const folders = new Folders()
    const { dirty } = await watching({ gitDir, watch: folders.watch })
    for (const [ref, folder] of [
      ['refs/heads/feature/deep/x', refs('heads', 'feature', 'deep')],
      ['refs/remotes/late/main', refs('remotes', 'late')],
    ] as const) {
      git('update-ref', ref, 'HEAD')
      dirty.length = 0
      folders.tell()
      // The folder above says that one came, before anything in it was read.
      const first = dirty.length
      expect(first).toBeGreaterThan(0)
      await vi.waitFor(() => expect(folders.watched).toContain(folder))
      await vi.waitFor(() => expect(dirty.length).toBeGreaterThan(first))
      dirty.length = 0
      git('update-ref', ref, next)
      folders.tell()
      expect(dirty, ref).toContainEqual(REFS)
    }
  })

  it('lets go of a folder that went, and takes a new one of its name', async () => {
    const { git, gitDir, refs } = await repository()
    const next = git('commit-tree', '-m', 'two', 'HEAD^{tree}').trim()
    git('branch', 'feature/x')
    git('branch', 'other/x')
    const folders = new Folders()
    const { handle, dirty } = await watching({ gitDir, watch: folders.watch })
    git('branch', '-D', 'other/x')
    await rm(refs('heads', 'other'), { recursive: true, force: true })
    // Gone and there again before it was told.
    git('branch', '-D', 'feature/x')
    await rm(refs('heads', 'feature'), { recursive: true, force: true })
    git('branch', 'feature/y')
    folders.tell()
    await vi.waitFor(() => expect(folders.watched).not.toContain(refs('heads', 'other')))
    await vi.waitFor(() => {
      dirty.length = 0
      git('update-ref', 'refs/heads/feature/y', next)
      git('update-ref', 'refs/heads/feature/y', 'HEAD')
      folders.tell()
      expect(folders.watched.filter((at) => at === refs('heads', 'feature'))).toHaveLength(1)
      expect(dirty).toContainEqual(REFS)
    })
    expect(handle.alive).toBe(true)
  })

  it('watches the shared refs and its own of a linked worktree', async () => {
    const { root, git, gitDir: commonDir, refs } = await repository()
    git('worktree', 'add', '-q', '-b', 'side/w', path.join(root, 'w'))
    const gitDir = path.join(commonDir, 'worktrees', 'w')
    const folders = new Folders()
    const { dirty } = await watching({ gitDir, commonDir, watch: folders.watch })
    expect(folders.watched).toEqual(expect.arrayContaining([refs('tags'), refs('heads', 'side')]))
    for (const args of [
      ['tag', 'v1'],
      ['pack-refs', '--all', '--no-prune'],
      ['-C', path.join(root, 'w'), 'update-ref', 'refs/worktree/own', 'HEAD'],
      ['-C', path.join(root, 'w'), 'checkout', '-q', '--detach'],
    ]) {
      folders.tell()
      dirty.length = 0
      git(...args)
      folders.tell()
      await vi.waitFor(() =>
        expect(
          dirty.some(({ refs }) => refs),
          args.join(' '),
        ).toBe(true),
      )
    }
  })

  it('hears of them from the system itself', async () => {
    const { git, gitDir } = await repository()
    const commits = ['two', 'three'].map((text) =>
      git('commit-tree', '-m', text, 'HEAD^{tree}').trim(),
    )
    const watch: WatchFn = (folder, options, listener) => {
      if (options.recursive) throw errno('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM')
      return watchDisk(folder, options, listener)
    }
    const { dirty } = await watching({ gitDir, watch })
    let turn = 0
    for (const ref of ['refs/tags/v1', 'refs/heads/feature/x', 'refs/remotes/late/main']) {
      git('update-ref', ref, 'HEAD')
      // A Mac starts a watch a little later, so the ref is moved until that is heard.
      for (let heard = 0; heard < 2; heard++) {
        dirty.length = 0
        await vi.waitFor(
          () => {
            git('update-ref', ref, commits[turn++ % 2]!)
            expect(dirty, ref).toContainEqual(REFS)
          },
          { timeout: 5_000, interval: 100 },
        )
      }
    }
  })
})

describe('a git dir that cannot be watched', () => {
  it('is looked at now and then when it has too many folders', async () => {
    const { git, gitDir } = await repository()
    git('branch', 'a/x')
    git('branch', 'b/x')
    const folders = new Folders()
    const { handle, dirty, errors } = await watching({
      gitDir,
      watch: folders.watch,
      maxRefFolders: 4,
    })
    expect(handle).toMatchObject({ mode: 'polling', alive: false, open: true })
    expect(errors).toHaveLength(1)
    expect(folders.watched).toEqual([])
    for (const args of [
      ['update-ref', 'refs/heads/a/x', git('commit-tree', '-m', 'two', 'HEAD^{tree}').trim()],
      ['tag', 'late/v1'],
      ['tag', 'late/v2'],
      ['pack-refs', '--all'],
      ['branch', '-m', 'main', 'trunk'],
    ]) {
      dirty.length = 0
      git(...args)
      await vi.waitFor(() => expect(dirty.some(({ refs }) => refs)).toBe(true))
    }
    // Packing left few enough of them.
    await vi.waitFor(async () => {
      await handle.retry()
      expect(handle).toMatchObject({ mode: 'fallback', alive: true })
    })
  })

  it('is looked at when the system has no watch left for a new folder', async () => {
    const { git, gitDir, refs } = await repository()
    const folders = new Folders()
    const { handle, dirty, errors } = await watching({ gitDir, watch: folders.watch })
    expect(handle.alive).toBe(true)
    folders.refuse = (at) => (at === refs('heads', 'feature') ? errno('ENOSPC') : null)
    git('branch', 'feature/x')
    folders.tell()
    await vi.waitFor(() => expect(handle.mode).toBe('polling'))
    expect(handle).toMatchObject({ alive: false, open: true })
    expect(folders.watched).toEqual([])
    expect(errors.map(({ message }) => message).join()).toContain('ENOSPC')
    await handle.retry()
    expect(handle.mode).toBe('polling')
    dirty.length = 0
    git('branch', 'feature/y')
    await vi.waitFor(() => expect(dirty.some(({ refs }) => refs)).toBe(true))

    folders.refuse = () => null
    await handle.retry()
    expect(handle).toMatchObject({ mode: 'fallback', alive: true })
    folders.tell()
    dirty.length = 0
    git('branch', 'feature/z')
    folders.tell()
    expect(dirty).toContainEqual(REFS)
    handle.close()
    expect(folders.watched).toEqual([])
    expect(handle.open).toBe(false)
    await handle.retry()
    expect(folders.watched).toEqual([])
  })

  it('tells what changed while it goes back to watching', async () => {
    const { git, gitDir, refs } = await repository()
    const folders = new Folders()
    folders.refuse = () => errno('EMFILE')
    // No look comes by itself in this test.
    const { handle, dirty } = await watching({ gitDir, watch: folders.watch, pollMs: 3_600_000 })
    expect(handle.mode).toBe('polling')
    dirty.length = 0
    let made = false
    folders.refuse = (at) => {
      // Before the folder it is in is watched, so no watch tells it.
      if (at === refs('tags') && !made) {
        made = true
        git('tag', 'v1')
      }
      return null
    }
    await handle.retry()
    expect(handle.alive).toBe(true)
    expect(made).toBe(true)
    expect(dirty.some(({ refs }) => refs)).toBe(true)
  })

  it('says nothing while nothing changes', async () => {
    const { git, gitDir, refs } = await repository()
    git('branch', 'feature/x')
    const onChange = vi.fn()
    const poll = new RefPoll({
      roots: [refs(), path.join(gitDir, 'reftable')],
      files: [path.join(gitDir, 'HEAD'), path.join(gitDir, 'MERGE_HEAD')],
      everyMs: 3_600_000,
      onChange,
    })
    onTestFinished(() => poll.close())
    await poll.start()
    expect(poll.size).toBe(4)
    // What was written just before the first look may be told once more.
    await poll.now()
    onChange.mockClear()
    for (let i = 0; i < 3; i++) await poll.now()
    expect(onChange).not.toHaveBeenCalled()
    await writeFile(path.join(gitDir, 'MERGE_HEAD'), 'x')
    await poll.now()
    expect(onChange).toHaveBeenCalledWith({
      refs: false,
      files: [path.join(gitDir, 'MERGE_HEAD')],
    })
  })
})

it('watches the tree as a whole where the system can', async () => {
  const { root, git, gitDir } = await repository()
  git('worktree', 'add', '-q', '-b', 'side/w', path.join(root, 'w'))
  const calls: [string, boolean | undefined][] = []
  const watch: WatchFn = (folder, { recursive }) => {
    calls.push([folder, recursive])
    return Object.assign(new EventEmitter(), { close: () => {} }) as unknown as FSWatcher
  }
  const own = path.join(gitDir, 'worktrees', 'w')
  const { handle } = await watching({ gitDir: own, commonDir: gitDir, watch })
  expect(handle.mode).toBe('recursive')
  expect(calls).toEqual([
    [own, true],
    [path.join(gitDir, 'refs'), true],
    [gitDir, false],
  ])
})
