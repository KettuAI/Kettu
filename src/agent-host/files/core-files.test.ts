import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { CoreProgram } from '../core/program'
import { FilesWatches } from '../files-watch'
import { answerFileList, FilesService } from '../files'
import { createExec } from '../git/exec'
import { answeringCore } from '../testing/core-script'
import { tempFolder } from '../testing/temp'
import { CoreFiles } from './core-files'

const platform = process.platform as Platform
const running: CoreFiles[] = []
afterEach(() => Promise.all(running.splice(0).map((files) => files.stop())))

function coreFiles(file: string, env: NodeJS.ProcessEnv = process.env): CoreFiles {
  const log = vi.fn()
  const files = new CoreFiles(new CoreProgram(file, log), { platform, env: () => env, log })
  running.push(files)
  return files
}

describe.skipIf(process.platform === 'win32')('CoreFiles without the program', () => {
  it('leaves lists and watches to the host once the program fails', async () => {
    const files = coreFiles(await answeringCore(`if (message.op === 'list') process.exit(5)`))
    const root = await tempFolder('kettu-core-files-')
    const changed = vi.fn()
    const watches = new FilesWatches({
      platform,
      changed,
      log: vi.fn(),
      core: files,
      debounceMs: 5,
      intervalMs: 5,
    })
    watches.add(root, 'port', root)
    expect(await files.list(root)).toBeNull()
    await expect.poll(() => changed.mock.calls).toEqual([['port', root, null]])
    expect(await files.list(root)).toBeNull()
    // Now this process watches.
    await expect
      .poll(() => {
        fs.writeFileSync(path.join(root, 'later.txt'), String(Math.random()))
        return changed.mock.calls.length
      })
      .toBeGreaterThan(1)
    watches.stop()
  })

  it('throws what git failed with, and leaves any other failure to the host', async () => {
    const files = coreFiles(
      await answeringCore(`
        if (message.op !== 'list') return
        const git = { label: 'git ls-files', failure: 'timeout', message: 'timed out', stderr: '' }
        say({ service: 'files', type: 'error', id: message.id, error: message.root === '/a' ? { git } : {} })`),
    )
    await expect(files.list('/a')).rejects.toMatchObject({ code: 'git_error' })
    expect(await files.list('/b')).toBeNull()
  })
})

// `pnpm test:core`, where the lists compared with come from a program that has just started.
describe.runIf(process.env.KETTU_TEST_CORE)('CoreFiles', () => {
  const file = path.join(
    process.env.KETTU_TEST_CORE ?? '',
    process.platform === 'win32' ? 'kettu-core.exe' : 'kettu-core',
  )

  async function project(): Promise<{
    root: string
    env: NodeJS.ProcessEnv
    git(folder: string, ...args: string[]): void
  }> {
    const base = fs.realpathSync.native(await tempFolder('kettu-core-files-'))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: base,
      USERPROFILE: base,
      XDG_CONFIG_HOME: path.join(base, 'config'),
      GIT_CONFIG_NOSYSTEM: '1',
    }
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
    const root = path.join(base, 'project')
    fs.mkdirSync(root)
    return {
      root,
      env,
      git: (folder, ...args) => {
        try {
          execFileSync('git', [...identity, ...args], { cwd: folder, env, stdio: 'ignore' })
        } catch {
          // Such as a commit without changes.
        }
      },
    }
  }

  it('keeps its lists right through changes of any kind', async () => {
    const { root, env, git } = await project()
    const files = coreFiles(file, env)
    const fresh = new FilesService({
      exec: createExec(() => env).exec,
      platform,
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    let state = 7
    const below = (limit: number): number => {
      state = (state * 48271) % 2147483647
      return state % limit
    }
    const pick = <T>(all: readonly T[]): T => all[below(all.length)]!
    const names = ['a', 'b.ts', 'dist', 'lib', 'é', 'x.log', 'sp ace', '日本', 'node_modules']
    const rules = ['dist/', '*.log', '!x.log', '/a', 'lib/*.ts', '*', '!*/', 'b.ts', 'sp\\ ace']
    const folders = (): string[] => {
      const all = [root]
      for (const folder of all) {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name !== '.git') all.push(path.join(folder, entry.name))
        }
      }
      return all
    }
    const place = (): string => path.join(pick(folders()), pick(names))
    const fill = (folder: string, depth: number): void => {
      fs.mkdirSync(folder, { recursive: true })
      for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(folder, `${i}${pick(names)}`), 'x')
      if (depth < 3) fill(path.join(folder, pick(names)), depth + 1)
    }
    const repository = (): string =>
      pick(folders().filter((folder) => fs.existsSync(path.join(folder, '.git'))))
    const changes: (() => void)[] = [
      () => fs.writeFileSync(place(), 'y'),
      () => fs.mkdirSync(place()),
      () => fill(place(), 0),
      () => fs.rmSync(place(), { recursive: true }),
      () => fs.renameSync(place(), place()),
      () => fs.writeFileSync(path.join(pick(folders()), '.gitignore'), `${pick(rules)}\n`),
      () => fs.rmSync(path.join(pick(folders()), '.gitignore')),
      () => fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), `${pick(rules)}\n`),
      () => git(repository(), 'add', '-A'),
      () => git(repository(), 'commit', '-qm', 'more'),
      () => git(repository(), 'rm', '-rq', '--cached', '.'),
      () => git(pick(folders()), 'init', '-q'),
      () => git(repository(), 'stash', '-uq'),
    ]
    fill(root, 0)
    git(root, 'init', '-q')
    let known: string | undefined
    let last: object | null = null
    for (let round = 0; round < 60; round++) {
      for (let i = below(3); i >= 0; i--) {
        try {
          pick(changes)()
        } catch {
          // A name that is taken, or not there.
        }
      }
      const list = (await files.list(root, known))!
      if (!list.unchanged) last = list
      known = list.digest
      expect(last, `round ${round}`).toEqual(answerFileList(await fresh.list(root), undefined))
    }
  })

  it('tells of changes in what the list shows, by name', async () => {
    const { root, env, git } = await project()
    git(root, 'init', '-q')
    fs.writeFileSync(path.join(root, '.gitignore'), 'out/\n')
    for (const folder of ['src', 'out/deep']) {
      fs.mkdirSync(path.join(root, folder), { recursive: true })
    }
    const files = coreFiles(file, env)
    const told: (readonly string[] | null)[] = []
    const watch = files.watch(root, { changed: (names) => told.push(names), failed: vi.fn() })!
    await files.list(root)
    // What was made before the watching can still be told.
    await delay(500)
    told.length = 0
    fs.writeFileSync(path.join(root, 'out', 'deep', 'a.js'), '')
    fs.writeFileSync(path.join(root, '.git', 'note'), '')
    await delay(500)
    expect(told).toEqual([])
    fs.writeFileSync(path.join(root, 'src', 'new.ts'), '')
    await expect.poll(() => told, { timeout: 5_000 }).toEqual([['src/new.ts']])
    watch.read('out/deep')
    await delay(200)
    fs.writeFileSync(path.join(root, 'out', 'deep', 'b.js'), '')
    await expect.poll(() => told.at(-1), { timeout: 5_000 }).toEqual(['out/deep/b.js'])
    watch.close()
    fs.writeFileSync(path.join(root, 'src', 'more.ts'), '')
    await delay(500)
    expect(told).toHaveLength(2)
  })
})
