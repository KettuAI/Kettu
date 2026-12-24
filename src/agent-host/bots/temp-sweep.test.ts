// What the sweep of a Bot's temporary folder removes, and above all what it leaves alone.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_SPACE_TEMP_KEEP_MS } from '@shared/bots'
import { createExec, type Exec } from '../git/exec'
import { BotStorage } from './storage'
import { TempRounds } from './temp-rounds'

const BOT = 'bot-sweep01'
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
/** Many git commands each, on machines that may be busy. */
const SLOW = 60_000

const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
}
const { exec } = createExec(() => ENV)

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

let dir: string
let storage: BotStorage
let root: string
let temp: string

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-bot-temp-')))
  storage = new BotStorage(dir, () => {})
  root = await storage.ensureWorkspace(BOT)
  temp = path.join(root, 'tmp')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

type Options = NonNullable<Parameters<BotStorage['sweepTemp']>[4]>

/** Sweeps as if it were `later` from now: a file's change time cannot be set back. */
function sweep(later = 8 * DAY_MS, options: Options = {}) {
  const now = Date.now() + later
  return storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, process.platform as 'darwin', {
    git: exec,
    ...options,
  })
}

async function put(file: string, text = 'x'): Promise<string> {
  const target = path.join(temp, file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, text)
  return target
}

/** Has everything in `target` last modified `ago` before now, as an unpacked archive does. */
async function modifiedAgo(target: string, ago: number): Promise<void> {
  const at = (Date.now() - ago) / 1000
  await utimes(target, at, at)
}

/** A remote outside the temporary folder and a clone of it inside, with everything pushed. */
async function clone(name = 'repo'): Promise<{ remote: string; repo: string }> {
  const remote = path.join(dir, 'remotes', `${path.basename(name)}.git`)
  await mkdir(remote, { recursive: true })
  git(remote, 'init', '-q', '--bare', '-b', 'main')
  const repo = path.join(temp, name)
  await mkdir(path.dirname(repo), { recursive: true })
  git(temp, 'clone', '-q', remote, repo)
  git(repo, 'checkout', '-q', '-B', 'main')
  await writeFile(path.join(repo, 'a.txt'), 'one\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'one')
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  return { remote, repo }
}

describe('by age', () => {
  it('removes nothing for its size, however much there is', async () => {
    await truncate(await put('big.bin'), 300 * 1024 * 1024)
    await truncate(await put('clone/pack.bin'), 300 * 1024 * 1024)
    await sweep(6 * DAY_MS)
    expect((await readdir(temp)).sort()).toEqual(['big.bin', 'clone'])
  })

  it('removes what nothing changed in for 7 days, with its size', async () => {
    await put('old.log', '12345')
    await put('old-dir/deep/er/a.bin', '1234567')
    await writeFile(path.join(root, 'notes', 'old.md'), 'keep')
    const swept = await sweep()
    expect(await readdir(temp)).toEqual([])
    expect(await readdir(path.join(root, 'notes'))).toEqual(['old.md'])
    expect(swept).toEqual({
      removed: [
        { name: 'old-dir', bytes: 7 },
        { name: 'old.log', bytes: 5 },
      ],
      kept: [],
    })
  })

  it('goes by the latest change anywhere in a folder', async () => {
    const file = await put('build/out/deep/app.bin')
    const later = (Date.now() + 5 * DAY_MS) / 1000
    await utimes(file, later, later)
    await sweep()
    expect(await readdir(temp)).toEqual(['build'])
    await sweep(13 * DAY_MS)
    expect(await readdir(temp)).toEqual([])
  })

  it('takes what came lately with an old date for new', async () => {
    const file = await put('unpacked/src/a.txt')
    for (const at of [file, path.dirname(file), path.join(temp, 'unpacked')]) {
      await modifiedAgo(at, 900 * DAY_MS)
    }
    await sweep(DAY_MS)
    expect(await readdir(temp)).toEqual(['unpacked'])
  })

  it('leaves what it could not look through to the end', async () => {
    for (let i = 0; i < 12; i++) await put(`many/${i}.txt`)
    await put('deep/1/2/3/4/a.txt')
    await put('small/a.txt')
    const swept = await sweep(8 * DAY_MS, { limits: { entries: 10, depth: 3 } })
    expect((await readdir(temp)).sort()).toEqual(['deep', 'many'])
    expect(swept.kept.map(({ name }) => name).sort()).toEqual(['deep', 'many'])
  })

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'leaves a folder it may not read, and goes on past one it cannot remove',
    async () => {
      await put('a-closed/in/a.txt')
      await put('b-stuck/a.txt')
      await put('c-free/a.txt')
      await chmod(path.join(temp, 'a-closed/in'), 0o000)
      await chmod(path.join(temp, 'b-stuck'), 0o555)
      try {
        const swept = await sweep()
        expect((await readdir(temp)).sort()).toEqual(['a-closed', 'b-stuck'])
        expect(swept.removed.map(({ name }) => name)).toEqual(['c-free'])
        expect(swept.kept.map(({ name }) => name)).toEqual(['a-closed', 'b-stuck'])
      } finally {
        await chmod(path.join(temp, 'a-closed/in'), 0o700)
        await chmod(path.join(temp, 'b-stuck'), 0o700)
      }
    },
  )

  it('removes links, never what they lead to', async () => {
    const outside = path.join(dir, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'keep.txt'), 'keep')
    await symlink(outside, path.join(temp, 'link'))
    await symlink(path.join(dir, 'nowhere'), path.join(temp, 'dangling'))
    await put('dir/a.txt')
    await symlink(outside, path.join(temp, 'dir', 'inner'))
    await sweep()
    expect(await readdir(temp)).toEqual([])
    expect(await readdir(outside)).toEqual(['keep.txt'])

    await rm(temp, { recursive: true })
    await symlink(outside, temp)
    await sweep()
    expect(await readdir(outside)).toEqual(['keep.txt'])
  })
})

/** Commits and pushes a `.gitignore` with these lines. */
async function ignore(repo: string, ...lines: string[]): Promise<void> {
  await writeFile(path.join(repo, '.gitignore'), `${lines.join('\n')}\n`)
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-q', '-m', 'ignore')
  git(repo, 'push', '-q')
}

/** Writes files below `folder`, each with a line of text unless it comes with its own. */
async function fill(folder: string, ...files: (string | [string, string])[]): Promise<void> {
  for (const given of files) {
    const [file, text] = typeof given === 'string' ? [given, 'only here\n'] : given
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true })
    await writeFile(path.join(folder, file), text)
  }
}

describe('Git repositories', () => {
  it(
    'removes one that is clean and pushed',
    async () => {
      await clone('work/repo')
      expect((await sweep()).kept).toEqual([])
      expect(await readdir(temp)).toEqual([])
    },
    SLOW,
  )

  const holding: [string, (repo: string, remote: string) => Promise<void> | void][] = [
    ['a changed file', (repo) => appendFile(path.join(repo, 'a.txt'), 'two\n')],
    ['a new file', (repo) => writeFile(path.join(repo, 'new.txt'), 'new')],
    [
      'a new file its settings do not show',
      async (repo) => {
        git(repo, 'config', 'status.showUntrackedFiles', 'no')
        await writeFile(path.join(repo, 'new.txt'), 'new')
      },
    ],
    [
      'a staged file',
      async (repo) => {
        await writeFile(path.join(repo, 'new.txt'), 'new')
        git(repo, 'add', '.')
      },
    ],
    [
      'a change Git was told to overlook',
      async (repo) => {
        git(repo, 'update-index', '--assume-unchanged', 'a.txt')
        await appendFile(path.join(repo, 'a.txt'), 'two\n')
      },
    ],
    [
      'an ignored file',
      async (repo) => {
        await ignore(repo, '.env')
        await fill(repo, '.env')
      },
    ],
    [
      'an ignored file alone in a folder',
      async (repo) => {
        await ignore(repo, '*.local', 'node_modules/')
        await fill(repo, 'node_modules/a/index.js', 'config/app/settings.local')
      },
    ],
    [
      'an ignored file only this clone ignores',
      async (repo) => {
        await appendFile(path.join(repo, '.git/info/exclude'), 'notes.txt\n')
        await fill(repo, 'notes.txt')
      },
    ],
    [
      'an ignored file in a repository in an ignored folder',
      async (repo) => {
        await ignore(repo, 'vendor/')
        const { repo: inner } = await clone('work/deep/repo/vendor/inner')
        await ignore(inner, '.env')
        await fill(inner, '.env')
      },
    ],
    [
      'an ignored file in a submodule',
      async (repo) => {
        const { repo: part, remote } = await clone('part')
        await ignore(part, '.env')
        git(repo, 'submodule', '--quiet', 'add', remote, 'part')
        git(repo, 'commit', '-q', '-m', 'part')
        git(repo, 'push', '-q')
        await fill(path.join(repo, 'part'), '.env')
      },
    ],
    [
      'an ignored file next to one that is committed in a folder that ignores itself',
      async (repo) => {
        await fill(repo, ['local/.gitignore', '*\n'], 'local/shared.txt', 'local/mine.txt')
        git(repo, 'add', '-f', 'local/shared.txt')
        git(repo, 'commit', '-q', '-m', 'shared')
        git(repo, 'push', '-q')
      },
    ],
    ['a commit not pushed', (repo) => void git(repo, 'commit', '-q', '--allow-empty', '-m', 'two')],
    [
      'a commit not pushed on another branch',
      (repo) => {
        git(repo, 'checkout', '-q', '-b', 'other')
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'two')
        git(repo, 'checkout', '-q', 'main')
      },
    ],
    [
      'a branch that follows none',
      (repo) => {
        git(repo, 'checkout', '-q', '--no-track', '-b', 'alone')
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'two')
      },
    ],
    [
      'a commit on no branch',
      (repo) => {
        git(repo, 'checkout', '-q', '--detach')
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'two')
      },
    ],
    [
      'a stash',
      async (repo) => {
        await appendFile(path.join(repo, 'a.txt'), 'two\n')
        git(repo, 'stash', '-q')
      },
    ],
    ['no remote', (repo) => void git(repo, 'remote', 'remove', 'origin')],
    [
      'a remote that is gone',
      (repo, remote) => rm(remote, { recursive: true }).then(() => void repo),
    ],
    [
      'a remote in the temporary folder',
      async (repo, remote) => {
        await rename(remote, path.join(temp, 'origin.git'))
        git(repo, 'remote', 'set-url', 'origin', path.join(temp, 'origin.git'))
      },
    ],
    ['a damaged repository', (repo) => writeFile(path.join(repo, '.git', 'HEAD'), 'not a head\n')],
    [
      'a worktree elsewhere',
      (repo) => void git(repo, 'worktree', 'add', '-q', '--detach', path.join(root, 'elsewhere')),
    ],
  ]
  it.each(holding)(
    'leaves one with %s, deep in an entry too',
    async (_what, change) => {
      const { repo, remote } = await clone('work/deep/repo')
      await change(repo, remote)
      const swept = await sweep()
      expect(existsSync(path.join(repo, '.git'))).toBe(true)
      expect(swept.kept.map(({ name }) => name)).toContain('work')
      expect(swept.removed.map(({ name }) => name)).not.toContain('work')
    },
    SLOW,
  )

  it(
    'removes one whose ignored files are whole folders, links or made by the system',
    async () => {
      const { repo } = await clone('built')
      await ignore(repo, 'node_modules', 'out/', '.DS_Store', '[Tt]humbs.db', '[Dd]esktop.ini')
      await fill(repo, 'node_modules/a/index.js', 'out/app.js', 'src/out/.env')
      await fill(repo, '.DS_Store', 'src/.DS_Store', 'src/Thumbs.db', 'Desktop.ini')
      await fill(repo, ['.venv/.gitignore', '# Made by venv\n*\n'], '.venv/pyvenv.cfg')
      await fill(repo, '.venv/lib/a/b.py')
      await mkdir(path.join(repo, 'web'))
      await symlink(path.join(repo, 'node_modules'), path.join(repo, 'web/node_modules'))
      expect(git(repo, 'status', '--porcelain')).toBe('')
      expect((await sweep()).kept).toEqual([])
      expect(await readdir(temp)).toEqual([])
    },
    SLOW,
  )

  it(
    'removes one with commits that only its reflog still has',
    async () => {
      const { repo } = await clone()
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'given up')
      git(repo, 'reset', '-q', '--hard', 'HEAD~1')
      expect((await sweep()).kept).toEqual([])
      expect(await readdir(temp)).toEqual([])
    },
    SLOW,
  )

  it(
    'leaves a bare repository whose commits are nowhere else',
    async () => {
      const { remote } = await clone()
      await rename(remote, path.join(temp, 'bare'))
      await sweep()
      expect((await readdir(temp)).sort()).toEqual(['bare', 'repo'])
    },
    SLOW,
  )

  it(
    'leaves every worktree of a repository elsewhere, a clean one too',
    async () => {
      const { repo } = await clone()
      const main = path.join(root, 'main')
      await rename(repo, main)
      for (const name of ['clean', 'changed', 'lost']) {
        git(main, 'worktree', 'add', '-q', '--detach', path.join(temp, name, 'tree'))
      }
      await appendFile(path.join(temp, 'changed/tree/a.txt'), 'two\n')
      await writeFile(path.join(temp, 'lost/tree/.git'), 'gitdir: /nowhere/at/all\n')
      const listed = git(main, 'worktree', 'list', '--porcelain')
      expect((await sweep()).removed).toEqual([])
      expect((await readdir(temp)).sort()).toEqual(['changed', 'clean', 'lost'])
      expect(git(main, 'worktree', 'list', '--porcelain')).toBe(listed)
    },
    SLOW,
  )

  it(
    'removes a worktree together with its repository, and neither without the other',
    async () => {
      const { repo } = await clone('both/repo')
      git(repo, 'worktree', 'add', '-q', '--detach', path.join(temp, 'both/tree'))
      const { remote } = await clone('other/second')
      const bare = path.join(temp, 'bare')
      git(temp, 'clone', '-q', '--bare', remote, bare)
      git(bare, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
      git(bare, 'fetch', '-q')
      git(bare, 'worktree', 'add', '-q', '--detach', path.join(temp, 'apart/tree'))
      const swept = await sweep()
      expect(swept.removed.map(({ name }) => name)).toEqual(['both', 'other'])
      expect(swept.kept).toEqual([
        { name: 'apart', why: 'it is a worktree of a repository elsewhere' },
        { name: 'bare', why: 'a repository has a worktree elsewhere' },
      ])
    },
    SLOW,
  )

  it(
    'leaves every repository when Git is missing, too slow or fails',
    async () => {
      await clone()
      const failing: Exec[] = (['not-found', 'timeout', 'killed'] as const).map(
        (failure) => () =>
          Promise.resolve({ code: null, stdout: '', stderr: '', failure, message: failure }),
      )
      failing.push(() =>
        Promise.resolve({ code: 128, stdout: '', stderr: 'fatal', failure: null, message: '' }),
      )
      failing.push(() => Promise.reject(new Error('no answer')))
      // Every command but one works.
      for (const word of ['config', 'rev-parse', 'status', 'ls-files', 'worktree', 'rev-list']) {
        failing.push((file, args, options) =>
          args.includes(word)
            ? Promise.resolve({
                code: null,
                stdout: '',
                stderr: '',
                failure: 'timeout',
                message: 't',
              })
            : exec(file, args, options),
        )
      }
      for (const run of [undefined, ...failing]) {
        expect((await sweep(8 * DAY_MS, { git: run })).removed).toEqual([])
        expect(await readdir(temp)).toEqual(['repo'])
      }
    },
    SLOW,
  )

  it.skipIf(process.platform === 'win32')(
    'runs nothing a repository names in its settings',
    async () => {
      const ran = path.join(dir, 'ran')
      const script = path.join(dir, 'trap.sh')
      await writeFile(script, `#!/bin/sh\necho "$0" >> '${ran}'\ncat\n`)
      await chmod(script, 0o755)

      const { repo } = await clone('monitor')
      git(repo, 'config', 'core.fsmonitor', script)
      git(repo, 'config', 'core.pager', script)
      git(repo, 'config', 'core.sshCommand', script)
      await writeFile(path.join(repo, '.git/hooks/post-index-change'), `#!/bin/sh\n${script}\n`)
      await chmod(path.join(repo, '.git/hooks/post-index-change'), 0o755)

      const filtered = (await clone('filtered')).repo
      await writeFile(path.join(filtered, '.gitattributes'), '* filter=trap\n')
      git(filtered, 'add', '.')
      git(filtered, 'commit', '-q', '-m', 'filter')
      git(filtered, 'push', '-q')
      git(filtered, 'config', 'filter.trap.clean', script)
      await writeFile(path.join(filtered, 'a.txt'), 'two\n')
      await rm(ran, { force: true })

      await sweep()
      expect(existsSync(ran)).toBe(false)
      expect(await readdir(temp)).toEqual(['filtered'])
      // Git itself does run it.
      git(filtered, 'status')
      expect(await readFile(ran, 'utf8')).toContain('trap.sh')
    },
    SLOW,
  )
})

describe('while something changes', () => {
  it(
    'looks again right before it removes',
    async () => {
      const { repo } = await clone()
      const late = (Date.now() + 8 * DAY_MS) / 1000
      let touched = false
      const writing: Exec = async (file, args, options) => {
        const result = await exec(file, args, options)
        if (args.includes('rev-list')) {
          touched = true
          await utimes(path.join(repo, 'a.txt'), late, late)
        }
        return result
      }
      expect((await sweep(8 * DAY_MS, { git: writing })).removed).toEqual([])
      expect(touched).toBe(true)
      expect(await readdir(temp)).toEqual(['repo'])
    },
    SLOW,
  )

  it('stops as soon as work begins', async () => {
    await put('a.txt')
    await put('b.txt')
    const hold = vi.fn<() => string | null>(() => 'work goes on')
    hold.mockReturnValueOnce(null).mockReturnValueOnce(null)
    const swept = await sweep(8 * DAY_MS, { hold })
    expect(swept.held).toBe('work goes on')
    expect(await readdir(temp)).toEqual(['b.txt'])
  })
})

/** Every path in `target` with its kind, date and content. */
async function contents(target: string): Promise<string[]> {
  const lines: string[] = []
  for (const name of ['.', ...(await readdir(target, { recursive: true })).sort()]) {
    const at = path.join(target, name)
    const info = await lstat(at)
    const hash = info.isFile()
      ? createHash('sha256')
          .update(await readFile(at))
          .digest('hex')
      : ''
    lines.push(`${name} ${info.mode} ${info.mtimeMs} ${hash}`)
  }
  return lines
}

describe('a whole round over a full folder', () => {
  it(
    'keeps all work to the last byte, removes the rest and logs just that',
    async () => {
      const dirty = (await clone('dirty')).repo
      await appendFile(path.join(dirty, 'a.txt'), 'changed\n')
      await writeFile(path.join(dirty, 'staged.txt'), 'staged')
      git(dirty, 'add', 'staged.txt')
      await writeFile(path.join(dirty, 'untracked.txt'), 'untracked')

      const commit = (repo: string): void =>
        void git(repo, 'commit', '-q', '--allow-empty', '-m', 'mine')
      commit((await clone('ahead')).repo)
      const local = await put('local/a.txt')
      git(path.dirname(local), 'init', '-q', '-b', 'main')
      git(path.dirname(local), 'add', '.')
      commit(path.dirname(local))
      const alone = (await clone('alone')).repo
      git(alone, 'checkout', '-q', '--no-track', '-b', 'alone')
      commit(alone)
      const branch = (await clone('branch')).repo
      git(branch, 'checkout', '-q', '-b', 'other')
      commit(branch)
      git(branch, 'checkout', '-q', 'main')
      const stash = (await clone('stash')).repo
      await appendFile(path.join(stash, 'a.txt'), 'stashed\n')
      git(stash, 'stash', '-q')
      await appendFile(path.join((await clone('outer/in/ner')).repo, 'a.txt'), 'changed\n')

      const main = path.join(dir, 'main')
      await rename((await clone('main')).repo, main)
      for (const name of ['tree', 'tree-clean']) {
        git(main, 'worktree', 'add', '-q', '--detach', path.join(temp, name))
      }
      await appendFile(path.join(temp, 'tree/a.txt'), 'changed\n')

      const fresh = await put('fresh/one/two/three/a.txt', 'fresh')
      await put('fresh/old.txt')
      await put('old.log', '12345')
      await put('old/one/two/a.bin', '1234567')
      await put('old/b.bin', '123')

      const gone = ['old', 'old.log']
      const names = (await readdir(temp)).sort()
      for (const name of names) await modifiedAgo(path.join(temp, name), 30 * DAY_MS)
      const later = 8 * DAY_MS
      const lately = (Date.now() + later - HOUR_MS) / 1000
      await utimes(fresh, lately, lately)

      const kept = names.filter((name) => !gone.includes(name))
      const look = async (): Promise<string[][]> =>
        Promise.all(
          [main, ...kept.map((name) => path.join(temp, name))]
            .filter((at) => existsSync(at))
            .map(async (at) => [at, ...(await contents(at))]),
        )
      const before = await look()

      const lines: string[] = []
      await storage.requests.load()
      await new TempRounds({
        storage,
        platform: process.platform as 'darwin',
        git: exec,
        bots: new Map([[BOT, {}]]),
        requests: [],
        handoffs: new Map(),
        now: () => Date.now() + later,
        stopped: () => false,
        sessionHold: () => null,
        log: (_level, line) => void lines.push(line),
      }).sweep()

      expect((await readdir(temp)).sort()).toEqual(kept)
      expect(await look()).toEqual(before)
      expect(git(main, 'worktree', 'list', '--porcelain')).not.toContain('prunable')
      expect(lines.filter((line) => line.startsWith('Cleared'))).toEqual([
        `Cleared "old" (10 B) from ${BOT}/tmp`,
        `Cleared "old.log" (5 B) from ${BOT}/tmp`,
      ])
      const said = lines.flatMap((line) => /^Kept "(.+?)"/.exec(line)?.[1] ?? [])
      expect(said).toEqual(kept.filter((name) => name !== 'fresh'))
    },
    SLOW,
  )
})
