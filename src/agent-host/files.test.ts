import { execFile, type ChildProcess } from 'node:child_process'
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  FILE_LIST_LIMIT,
  FILE_MATCH_CHARS,
  FILE_READ_LIMIT,
  HTML_PREVIEW_LIMIT,
  isDirectoryReadError,
} from '@shared/files'
import {
  answerFileList,
  atomicWriteTempPathFor,
  copyName,
  createMacosExtendedAttributesOps,
  FilesService,
  isDirectoryRenameIntoItself,
  parsePreservableMacosXattrs,
  preserveFileMode,
  writeAll,
  type FilesLimits,
  type InPlaceHandle,
  type RunSystemCommand,
} from './files'
import { createExec, type Exec, type ExecLane } from './git/exec'
import { encodeAs } from './testing/encode'
import { tempFolder } from './testing/temp'
import { NO_CHOICE } from './text-encoding/decode'

const noGit: Exec = async () => ({
  code: null,
  stdout: '',
  stderr: '',
  failure: 'not-found',
  message: 'git is not installed',
})

async function setup(exec: Exec = noGit) {
  const base = await realpath(await tempFolder('kettu-files-'))
  const root = path.join(base, 'project')
  const outside = path.join(base, 'outside')
  await mkdir(root)
  await mkdir(outside)
  const trashed: string[][] = []
  const files = new FilesService({
    exec,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    media: async () => null,
    describeMedia: async () => null,
    trash: async (paths) => {
      trashed.push(paths)
    },
  })
  return { root, outside, files, trashed }
}

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  )

const rejectsWith = (run: Promise<unknown>, code: string) =>
  expect(run).rejects.toMatchObject({ code })

describe('queued git file lists', () => {
  it.each([5900, 10100])('allows 10 seconds after slot grant for a %i ms scan', async (runtime) => {
    const wait = 4300
    const kills = new Map<number, () => void>()
    let pid = 1000
    const { exec } = createExec(() => ({}), {
      platform: 'darwin',
      maxConcurrency: 5,
      control: {
        platform: 'darwin',
        async list() {
          return []
        },
        kill(id) {
          kills.get(id)?.()
        },
        async taskkill() {},
        async delay() {},
      },
      runFile(_file, args, _options, done) {
        const id = ++pid
        const stdout = args.includes('--stage') ? '100644 abc 0\ta.ts\0' : ''
        const timer = setTimeout(
          () => {
            kills.delete(id)
            done(null, stdout, '')
          },
          args.includes('ls-files') ? runtime : wait,
        )
        kills.set(id, () => {
          kills.delete(id)
          clearTimeout(timer)
          done(Object.assign(new Error('killed'), { killed: true }), '', '')
        })
        return { pid: id } as ChildProcess
      },
    })
    const { root, files } = await setup(exec)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const start = Date.now()
      const blockers = Array.from({ length: 5 }, () =>
        exec('git', ['log'], { cwd: root, timeoutMs: 10000 }),
      )
      const listing = Promise.allSettled([files.list(root)])
      // Let list's deferred scan enter the pool before advancing the clock.
      await new Promise<void>((resolve) => setImmediate(resolve))
      await vi.runAllTimersAsync()
      await Promise.all(blockers)
      const [result] = await listing
      if (runtime < 10000) {
        expect(result).toMatchObject({ status: 'fulfilled', value: { paths: ['a.ts'] } })
      } else {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'git_error' } })
      }
      expect(Date.now() - start).toBe(wait + Math.min(runtime, 10000))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('copyName', () => {
  it('puts the copy before the extension, and not in a dot file or a folder', () => {
    expect(copyName('a.ts', 1, false)).toBe('a copy.ts')
    expect(copyName('a.test.ts', 2, false)).toBe('a.test copy 2.ts')
    expect(copyName('.env', 1, false)).toBe('.env copy')
    expect(copyName('v1.2', 1, true)).toBe('v1.2 copy')
  })

  it('clamps long stems to stay within 255-unit filename limits while keeping extensions (#7269)', () => {
    const len250 = `${'a'.repeat(246)}.txt`
    expect(copyName(len250, 1, false, 'win32')).toBe(`${'a'.repeat(246)} copy.txt`)
    expect(copyName(len250, 1, false, 'win32')).toHaveLength(255)
    expect(copyName(len250, 2, false, 'win32')).toBe(`${'a'.repeat(244)} copy 2.txt`)
    expect(copyName(len250, 2, false, 'win32')).toHaveLength(255)

    const len251 = `${'a'.repeat(247)}.txt`
    expect(copyName(len251, 1, false, 'win32')).toBe(`${'a'.repeat(246)} copy.txt`)
    expect(copyName(len251, 2, false, 'win32')).toBe(`${'a'.repeat(244)} copy 2.txt`)
    expect(copyName(len251, 1, false, 'linux')).toBe(`${'a'.repeat(246)} copy.txt`)

    // Folders and dotfiles keep their full limit without treating a leading dot as an extension.
    expect(copyName('d'.repeat(251), 1, true, 'win32')).toBe(`${'d'.repeat(250)} copy`)
    expect(copyName(`.${'h'.repeat(250)}`, 1, false, 'win32')).toBe(`.${'h'.repeat(249)} copy`)

    // POSIX counts UTF-8 bytes and never splits a multi-byte character; win32 counts UTF-16 units.
    const cjk253Bytes = `${'\u4f60'.repeat(83)}.txt`
    expect(Buffer.byteLength(cjk253Bytes, 'utf8')).toBe(253)
    const posixCjk = copyName(cjk253Bytes, 1, false, 'linux')
    expect(posixCjk).toBe(`${'\u4f60'.repeat(82)} copy.txt`)
    expect(Buffer.byteLength(posixCjk!, 'utf8')).toBe(255)
    expect(copyName(cjk253Bytes, 1, false, 'win32')).toBe(`${'\u4f60'.repeat(83)} copy.txt`)

    // Windows UTF-16 clamping never splits surrogate pairs.
    const emoji253Units = `a${'\ud83d\ude00'.repeat(124)}.txt`
    expect(emoji253Units.length).toBe(253)
    const winEmoji = copyName(emoji253Units, 1, false, 'win32')!
    expect(winEmoji.length).toBe(254)
    expect(winEmoji.endsWith(' copy.txt')).toBe(true)
    expect(winEmoji.isWellFormed()).toBe(true)

    // Returns null when the extension + suffix leaves no room for even one stem character.
    expect(copyName(`a.${'x'.repeat(253)}`, 1, false, 'win32')).toBeNull()
    expect(copyName(`a.${'x'.repeat(253)}`, 1, false, 'linux')).toBeNull()
  })
})

describe('answerFileList', () => {
  it('leaves the list out only for a caller that holds that very list', () => {
    const list = { paths: ['a.ts', 'b.ts'], folders: ['empty'], truncated: false }
    const first = answerFileList(list, undefined)
    expect(first).toEqual({ ...list, digest: expect.any(String) })
    expect(answerFileList({ ...list }, first.digest)).toEqual({
      paths: [],
      folders: [],
      truncated: false,
      digest: first.digest,
      unchanged: true,
    })
    const changed = answerFileList({ ...list, folders: [] }, first.digest)
    expect(changed).toEqual({ ...list, folders: [], digest: expect.any(String) })
    expect(changed.digest).not.toBe(first.digest)
  })
})

describe('FilesService list requests', () => {
  it('shares one pending scan per root and never reuses a finished list', async () => {
    const probes: (string | undefined)[] = []
    const { root, outside, files } = await setup((cmd, args, options) => {
      if (args.includes('--stage')) probes.push(options.cwd)
      return noGit(cmd, args, options)
    })
    await writeFile(path.join(root, 'a.ts'), '')
    const [a, b, other] = await Promise.all([
      files.list(root),
      files.list(root),
      files.list(outside),
    ])
    expect(a.paths).toEqual(['a.ts'])
    expect(b).toEqual(a)
    expect(other.paths).toEqual([])
    expect(probes.sort()).toEqual([root, outside].sort())

    await writeFile(path.join(root, 'b.ts'), '')
    expect((await files.list(root)).paths).toEqual(['a.ts', 'b.ts'])
  })

  it('starts a new scan once I/O has begun, even if the first scan fails', async () => {
    const scanning = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let first = true
    const { root, files } = await setup(async (cmd, args, options) => {
      if (first) {
        first = false
        scanning.resolve()
        await gate.promise
        throw new Error('scan failed')
      }
      return noGit(cmd, args, options)
    })
    const failed = Promise.allSettled([files.list(root), files.list(root)])
    await scanning.promise
    const next = files.list(root)
    gate.resolve()
    expect((await failed).map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect((await next).paths).toEqual([])
  })

  it('shares a background scan until a command of it starts, and raises it for who waits', async () => {
    const queued = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const lanes: ExecLane[] = []
    const { root, files } = await setup(async (cmd, args, options) => {
      if (args.includes('--stage') && options.lane) {
        lanes.push(options.lane)
        queued.resolve()
        await started.promise
      }
      return noGit(cmd, args, options)
    })
    const background = files.list(root, true)
    await queued.promise
    expect(lanes.map(({ priority }) => priority)).toEqual(['low'])
    const waited = files.list(root)
    expect(lanes.map(({ priority }) => priority)).toEqual(['normal'])

    lanes[0]!.begun = true
    await writeFile(path.join(root, 'later.ts'), '')
    const after = files.list(root, true)
    started.resolve()
    expect(await waited).toBe(await background)
    expect((await after).paths).toEqual(['later.ts'])
    expect(lanes).toHaveLength(2)
  })
})

describe('FilesService file operations', () => {
  it('creates a file or folder with the folders above it, and never replaces one', async () => {
    const { root, files } = await setup()
    await files.create(root, 'a/b/c.ts', 'file')
    expect(await readFile(path.join(root, 'a/b/c.ts'), 'utf8')).toBe('')
    await files.create(root, 'a/d', 'folder')
    expect((await lstat(path.join(root, 'a/d'))).isDirectory()).toBe(true)
    await writeFile(path.join(root, 'a/b/c.ts'), 'kept')
    await rejectsWith(files.create(root, 'a/b/c.ts', 'file'), 'conflict')
    await rejectsWith(files.create(root, 'a/d', 'folder'), 'conflict')
    expect(await readFile(path.join(root, 'a/b/c.ts'), 'utf8')).toBe('kept')
  })

  it('refuses paths out of the project, the project itself and .git', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, '.git'))
    await symlink(outside, path.join(root, 'away'))
    for (const bad of ['../x', '/x', 'a/../../x', '', '.', '.git/config', 'a/.git']) {
      await rejectsWith(files.create(root, bad, 'file'), 'invalid_params')
    }
    await rejectsWith(files.create(root, 'away/x', 'file'), 'invalid_params')
    await rejectsWith(files.create(root, 'away/deeper/x', 'folder'), 'invalid_params')
    expect(await exists(path.join(outside, 'x'))).toBe(false)
    expect(await exists(path.join(outside, 'deeper'))).toBe(false)
  })

  it('renames and moves without replacing what is there', async () => {
    const { root, files } = await setup()
    await writeFile(path.join(root, 'a.ts'), 'a')
    await writeFile(path.join(root, 'b.ts'), 'b')
    await rejectsWith(files.rename(root, 'a.ts', 'b.ts'), 'conflict')
    expect(await readFile(path.join(root, 'b.ts'), 'utf8')).toBe('b')
    await files.rename(root, 'a.ts', 'src/lib/a2.ts')
    expect(await readFile(path.join(root, 'src/lib/a2.ts'), 'utf8')).toBe('a')
    expect(await exists(path.join(root, 'a.ts'))).toBe(false)
    await files.rename(root, 'b.ts', 'B.ts')
    expect(await readFile(path.join(root, 'B.ts'), 'utf8')).toBe('b')
    await rejectsWith(files.rename(root, 'missing.ts', 'm.ts'), 'not_found')
  })

  it('never moves a folder into itself, out of the project or into .git', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, 'src/inner'), { recursive: true })
    await mkdir(path.join(root, '.git'))
    await writeFile(path.join(root, 'f.ts'), 'f')
    await symlink(outside, path.join(root, 'away'))
    await rejectsWith(files.rename(root, 'src', 'src/inner/src'), 'invalid_params')
    await rejectsWith(files.rename(root, 'f.ts', 'away/f.ts'), 'invalid_params')
    await rejectsWith(files.rename(root, 'f.ts', '../f.ts'), 'invalid_params')
    await rejectsWith(files.rename(root, 'f.ts', '.git/f.ts'), 'invalid_params')
    await rejectsWith(files.rename(root, '.git', 'git'), 'invalid_params')
    expect(await exists(path.join(outside, 'f.ts'))).toBe(false)
    expect(await exists(path.join(root, 'f.ts'))).toBe(true)
  })

  it('moves a link itself, never what it points to', async () => {
    const { root, outside, files } = await setup()
    await writeFile(path.join(outside, 'secret'), 's')
    await symlink(path.join(outside, 'secret'), path.join(root, 'link'))
    await files.rename(root, 'link', 'moved')
    expect(await readlink(path.join(root, 'moved'))).toBe(path.join(outside, 'secret'))
    expect(await readFile(path.join(outside, 'secret'), 'utf8')).toBe('s')
  })

  it('copies under a free name, links as links, and never a folder into itself', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, 'dir'))
    await writeFile(path.join(root, 'dir/a.ts'), 'a')
    await symlink(outside, path.join(root, 'dir/away'))
    expect(await files.copy(root, ['dir/a.ts'], 'dir')).toEqual(['dir/a copy.ts'])
    expect(await files.copy(root, ['dir/a.ts'], 'dir')).toEqual(['dir/a copy 2.ts'])
    expect(await files.copy(root, ['dir/a.ts', 'dir'], '')).toEqual(['a.ts', 'dir copy'])
    expect(await readFile(path.join(root, 'dir copy/a.ts'), 'utf8')).toBe('a')
    expect((await lstat(path.join(root, 'dir copy/away'))).isSymbolicLink()).toBe(true)
    await rejectsWith(files.copy(root, ['dir'], 'dir'), 'invalid_params')
    await rejectsWith(files.copy(root, ['dir/a.ts'], 'dir/away'), 'invalid_params')
    await rejectsWith(files.copy(root, ['dir/a.ts'], '..'), 'invalid_params')
  })

  it('trashes absolute paths, deletes for good only when asked, and skips what is gone', async () => {
    const { root, outside, files, trashed } = await setup()
    await mkdir(path.join(root, 'dir'))
    await writeFile(path.join(root, 'dir/a.ts'), 'a')
    await writeFile(path.join(outside, 'kept'), 'k')
    await symlink(path.join(outside, 'kept'), path.join(root, 'link'))
    await files.delete(root, ['dir/a.ts', 'gone.ts', 'nowhere/gone.ts'], false)
    expect(trashed).toEqual([[path.join(root, 'dir', 'a.ts')]])
    expect(await exists(path.join(root, 'dir/a.ts'))).toBe(true)
    await files.delete(root, ['dir', 'link'], true)
    expect(await exists(path.join(root, 'dir'))).toBe(false)
    expect(await exists(path.join(root, 'link'))).toBe(false)
    expect(await readFile(path.join(outside, 'kept'), 'utf8')).toBe('k')
    await mkdir(path.join(root, '.git'))
    await rejectsWith(files.delete(root, ['.git'], true), 'invalid_params')
    await rejectsWith(files.delete(root, ['..'], true), 'invalid_params')
    await rejectsWith(files.delete(root, ['link/../..'], true), 'invalid_params')
    expect(await exists(path.join(root, '.git'))).toBe(true)
  })
})

describe('FilesService uploads', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

  it('puts bytes or a granted file in a folder, over what is there only when replacing', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, 'dir'))
    await files.upload(root, 'dir/a.txt', { bytes: bytes('one') }, false)
    expect(await readFile(path.join(root, 'dir/a.txt'), 'utf8')).toBe('one')
    await files.upload(root, 'empty', { bytes: new ArrayBuffer(0) }, false)
    expect(await readFile(path.join(root, 'empty'), 'utf8')).toBe('')
    await rejectsWith(files.upload(root, 'dir/a.txt', { bytes: bytes('two') }, false), 'conflict')
    expect(await readFile(path.join(root, 'dir/a.txt'), 'utf8')).toBe('one')
    await files.upload(root, 'dir/a.txt', { bytes: bytes('two') }, true)
    expect(await readFile(path.join(root, 'dir/a.txt'), 'utf8')).toBe('two')
    await writeFile(path.join(outside, 'picked.txt'), 'picked')
    await files.upload(root, 'picked.txt', { path: path.join(outside, 'picked.txt') }, false)
    expect(await readFile(path.join(root, 'picked.txt'), 'utf8')).toBe('picked')
    await rejectsWith(files.upload(root, 'dir', { bytes: bytes('x') }, true), 'invalid_params')
    expect((await lstat(path.join(root, 'dir'))).isDirectory()).toBe(true)
    await rejectsWith(
      files.upload(root, 'nowhere/a.txt', { bytes: bytes('x') }, false),
      'not_found',
    )
    expect(await exists(path.join(root, 'nowhere'))).toBe(false)
  })

  it('replaces a link itself, and never writes through one', async () => {
    const { root, outside, files } = await setup()
    await writeFile(path.join(outside, 'secret'), 's')
    await symlink(path.join(outside, 'secret'), path.join(root, 'link'))
    await symlink(path.join(outside, 'missing'), path.join(root, 'dangling'))
    await rejectsWith(files.upload(root, 'link', { bytes: bytes('x') }, false), 'conflict')
    await rejectsWith(files.upload(root, 'dangling', { bytes: bytes('x') }, false), 'conflict')
    const picked = { path: path.join(outside, 'secret') }
    await rejectsWith(files.upload(root, 'dangling', picked, false), 'conflict')
    expect(await exists(path.join(outside, 'missing'))).toBe(false)
    await files.upload(root, 'link', { bytes: bytes('x') }, true)
    expect((await lstat(path.join(root, 'link'))).isSymbolicLink()).toBe(false)
    expect(await readFile(path.join(root, 'link'), 'utf8')).toBe('x')
    expect(await readFile(path.join(outside, 'secret'), 'utf8')).toBe('s')
  })

  it('refuses paths out of the project, into .git or through a link that leaves', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, '.git'))
    await symlink(outside, path.join(root, 'away'))
    for (const bad of ['../x', '/x', '', '.', '.git/x', 'a/.git', 'away/x', 'a/../../x']) {
      await rejectsWith(files.upload(root, bad, { bytes: bytes('x') }, true), 'invalid_params')
    }
    expect(await exists(path.join(outside, 'x'))).toBe(false)
    expect(await exists(path.join(root, '.git/x'))).toBe(false)
  })

  it('copies a granted folder with links as links and no .git, merging only when replacing', async () => {
    const { root, outside, files } = await setup()
    const drop = path.join(outside, 'drop')
    await mkdir(path.join(drop, 'sub'), { recursive: true })
    await mkdir(path.join(drop, '.git'))
    await writeFile(path.join(drop, 'a.txt'), 'a')
    await writeFile(path.join(drop, 'sub/b.txt'), 'b')
    await writeFile(path.join(drop, '.git/HEAD'), 'ref')
    await symlink('a.txt', path.join(drop, 'link'))
    await files.upload(root, 'drop', { path: drop }, false)
    expect(await readFile(path.join(root, 'drop/a.txt'), 'utf8')).toBe('a')
    expect(await readFile(path.join(root, 'drop/sub/b.txt'), 'utf8')).toBe('b')
    expect(await readlink(path.join(root, 'drop/link'))).toBe('a.txt')
    expect(await exists(path.join(root, 'drop/.git'))).toBe(false)
    await rejectsWith(files.upload(root, 'drop', { path: drop }, false), 'conflict')
    await writeFile(path.join(drop, 'a.txt'), 'new')
    await writeFile(path.join(root, 'drop/kept.txt'), 'kept')
    await files.upload(root, 'drop', { path: drop }, true)
    expect(await readFile(path.join(root, 'drop/a.txt'), 'utf8')).toBe('new')
    expect(await readFile(path.join(root, 'drop/kept.txt'), 'utf8')).toBe('kept')
    await writeFile(path.join(root, 'file'), 'f')
    await rejectsWith(files.upload(root, 'file', { path: drop }, true), 'invalid_params')
    expect(await readFile(path.join(root, 'file'), 'utf8')).toBe('f')
  })

  it('never merges a folder through a link, nor copies one into itself', async () => {
    const { root, outside, files } = await setup()
    const drop = path.join(outside, 'drop')
    await mkdir(path.join(drop, 'sub'), { recursive: true })
    await writeFile(path.join(drop, 'sub/b.txt'), 'b')
    const elsewhere = path.join(outside, 'elsewhere')
    await mkdir(elsewhere)
    await symlink(elsewhere, path.join(root, 'drop'))
    await rejectsWith(files.upload(root, 'drop', { path: drop }, true), 'invalid_params')
    await rm(path.join(root, 'drop'))
    await mkdir(path.join(root, 'drop'))
    await symlink(elsewhere, path.join(root, 'drop/sub'))
    await rejectsWith(files.upload(root, 'drop', { path: drop }, true), 'invalid_params')
    expect(await exists(path.join(elsewhere, 'b.txt'))).toBe(false)
    await mkdir(path.join(root, 'in'))
    await rejectsWith(files.upload(root, 'in/copy', { path: root }, false), 'invalid_params')
    await rejectsWith(
      files.upload(root, 'copy', { path: path.dirname(root) }, false),
      'invalid_params',
    )
    expect(await exists(path.join(root, 'in/copy'))).toBe(false)
  })
})

describe('FilesService empty folders', () => {
  it('lists the empty folders of a folder outside git', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'a/empty'), { recursive: true })
    await mkdir(path.join(root, 'b'))
    await writeFile(path.join(root, 'b/file.ts'), '')
    expect(await files.list(root)).toEqual({
      paths: ['b/file.ts'],
      folders: ['a/empty'],
      truncated: false,
    })
  })

  it('lists empty untracked folders of a repository, not ones holding ignored files', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeoutMs: 10_000 })
    expect((await git('init', '-q')).code).toBe(0)
    await writeFile(path.join(root, '.gitignore'), '*.log\ntmp/\n')
    await mkdir(path.join(root, 'src/new'), { recursive: true })
    await mkdir(path.join(root, 'src/tmp'), { recursive: true })
    await writeFile(path.join(root, 'src/main.ts'), '')
    await mkdir(path.join(root, 'logs'))
    await writeFile(path.join(root, 'logs/a.log'), '')
    await mkdir(path.join(root, 'outer/inner'), { recursive: true })
    expect(await files.list(root)).toEqual({
      paths: ['.gitignore', 'src/main.ts'],
      folders: ['outer/inner', 'src/new'],
      ignored: ['logs/a.log'],
      ignoredFolders: ['src/tmp'],
      truncated: false,
    })
  })

  it('lists a folder emptied of its tracked files', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeoutMs: 10_000 })
    await git('init', '-q')
    await mkdir(path.join(root, 'docs/deep'), { recursive: true })
    await writeFile(path.join(root, 'docs/deep/a.md'), '')
    await writeFile(path.join(root, 'kept.md'), '')
    await git('add', '-A')
    await rm(path.join(root, 'docs/deep/a.md'))
    expect(await files.list(root)).toEqual({
      paths: ['kept.md'],
      folders: ['docs/deep'],
      ignored: [],
      ignoredFolders: [],
      truncated: false,
    })
  })

  it('scans empty untracked folders in deterministic code-unit order when hitting folderScan budget (#7011)', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const { root } = base
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeoutMs: 10_000 })
    expect((await git('init', '-q')).code).toBe(0)
    await writeFile(path.join(root, 'kept.md'), '')
    // Create nested directories under multiple roots in reverse order so raw readdir order would differ.
    for (const name of ['z-root', 'm-root', 'a-root']) {
      for (const child of ['d-z', 'd-m', 'd-a']) {
        await mkdir(path.join(root, name, child), { recursive: true })
      }
    }
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      // Budget 7 lets a-root (3 entries) and m-root (3 entries) descend into their empty children
      // while leaving z-root unscanned after reaching the cap.
      limits: { folderScan: 7 },
    })

    const first = await files.list(root)
    const second = await files.list(root)
    expect(first.folders).toEqual([
      'a-root/d-a',
      'a-root/d-m',
      'a-root/d-z',
      'm-root/d-a',
      'm-root/d-m',
      'm-root/d-z',
    ])
    expect(second.folders).toEqual(first.folders)
  })
})

describe('FilesService ignored entries', () => {
  async function repository() {
    const exec = createExec(() => process.env).exec
    const project = await setup(exec)
    const git = (...args: string[]) => exec('git', args, { cwd: project.root, timeoutMs: 10_000 })
    expect((await git('init', '-q')).code).toBe(0)
    return { ...project, git }
  }

  const write = async (root: string, relative: string) => {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true })
    await writeFile(path.join(root, relative), '')
  }

  it('names ignored folders once, without going into them, and ignored files apart', async () => {
    const { root, files, git } = await repository()
    await writeFile(path.join(root, '.gitignore'), 'dist/\nnode_modules\n*.log\n')
    for (const file of [
      'src/main.ts',
      'src/debug.log',
      'dist/a.js',
      'dist/deep/b.js',
      'node_modules/pkg/index.js',
      'logs/only.log',
      'deep/er/x.log',
    ]) {
      await write(root, file)
    }
    await git('add', '.gitignore', 'src/main.ts')
    expect(await files.list(root)).toEqual({
      paths: ['.gitignore', 'src/main.ts'],
      folders: [],
      ignored: ['deep/er/x.log', 'logs/only.log', 'src/debug.log'],
      ignoredFolders: ['dist', 'node_modules'],
      truncated: false,
    })
  })

  it('goes into an ignored folder that holds a tracked file', async () => {
    const { root, files, git } = await repository()
    await writeFile(path.join(root, '.gitignore'), 'dist/\n')
    await write(root, 'dist/kept.js')
    await write(root, 'dist/built.js')
    await write(root, 'dist/sub/c.js')
    await git('add', '-f', 'dist/kept.js')
    expect(await files.list(root)).toMatchObject({
      paths: ['.gitignore', 'dist/kept.js'],
      ignored: ['dist/built.js'],
      ignoredFolders: ['dist/sub'],
    })
  })

  it('counts ignored entries against the list limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 3 },
    })
    const { root } = base
    await exec('git', ['init', '-q'], { cwd: root, timeoutMs: 10_000 })
    await writeFile(path.join(root, '.gitignore'), '*.log\n')
    for (const file of ['a.ts', 'a.log', 'b.log', 'c.log']) await write(root, file)
    expect(await files.list(root)).toMatchObject({
      paths: ['.gitignore', 'a.ts'],
      ignored: ['a.log'],
      ignoredFolders: [],
      truncated: true,
    })
  })

  it('lists the top of a project whose own folder git ignores', async () => {
    const { root, files } = await repository()
    await writeFile(path.join(root, '.gitignore'), 'build/\n')
    await write(root, 'build/a.js')
    await write(root, 'build/out/b.js')
    expect(await files.list(path.join(root, 'build'))).toEqual({
      paths: [],
      folders: [],
      ignored: ['a.js'],
      ignoredFolders: ['out'],
      truncated: false,
    })
  })

  it('lists a folder by its direct children, reporting external directory symlinks separately', async () => {
    const { root, outside, files } = await setup()
    await write(root, 'dist/a.js')
    await write(root, 'dist/sub/b.js')
    await write(root, 'dist/.git/HEAD')
    await write(root, 'src/x.ts')
    await writeFile(path.join(outside, 'far.js'), '')
    await symlink(path.join(root, 'src'), path.join(root, 'dist/inside'))
    await symlink(outside, path.join(root, 'dist/away'))
    await symlink(path.join(outside, 'far.js'), path.join(root, 'dist/far.js'))
    expect(await files.listFolder(root, 'dist')).toEqual({
      files: ['dist/a.js', 'dist/far.js'],
      folders: ['dist/inside', 'dist/sub'],
      externalSymlinks: ['dist/away'],
      truncated: false,
    })
    expect(await files.listFolder(root, 'dist/sub')).toEqual({
      files: ['dist/sub/b.js'],
      folders: [],
      truncated: false,
    })
  })

  it('keeps resolveInside boundary strict for chained and prefix-colliding external directory symlinks', async () => {
    const { root, outside, files } = await setup()
    const sibling = `${root}-outside`
    await mkdir(sibling, { recursive: true })
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await writeFile(path.join(sibling, 'neighbor.txt'), 'neighbor')
    await mkdir(path.join(root, 'dist'), { recursive: true })
    await symlink(outside, path.join(root, 'dist/away'))
    await symlink(path.join(root, 'dist/away'), path.join(root, 'dist/chain'))
    await symlink(sibling, path.join(root, 'dist/neighbor'))

    expect(await files.listFolder(root, 'dist')).toEqual({
      files: [],
      folders: [],
      externalSymlinks: ['dist/away', 'dist/chain', 'dist/neighbor'],
      truncated: false,
    })

    for (const target of ['dist/away', 'dist/chain', 'dist/neighbor']) {
      await rejectsWith(files.listFolder(root, target), 'invalid_params')
      await rejectsWith(files.locate(root, target), 'invalid_params')
      await rejectsWith(files.create(root, `${target}/new.txt`, 'file'), 'invalid_params')
    }
    await rejectsWith(files.read(root, 'dist/away/secret.txt'), 'invalid_params')
    await rejectsWith(files.read(root, 'dist/chain/secret.txt'), 'invalid_params')
    await rejectsWith(files.read(root, 'dist/neighbor/neighbor.txt'), 'invalid_params')
    await rejectsWith(files.write(root, 'dist/away/secret.txt', 'x', null), 'invalid_params')
    await rejectsWith(files.write(root, 'dist/neighbor/neighbor.txt', 'x', null), 'invalid_params')
  })

  it('respects listFolder truncation limits with external symlinks and skips dangling links', async () => {
    const base = await setup()
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 2 },
    })
    const { root, outside } = base
    await mkdir(path.join(root, 'exact'), { recursive: true })
    await writeFile(path.join(root, 'exact/a.txt'), '')
    await symlink(outside, path.join(root, 'exact/ext'))
    await symlink(path.join(outside, 'missing-target'), path.join(root, 'exact/dangling'))

    // Exactly 2 valid entries (1 file + 1 external symlink); dangling link must not trip truncated.
    expect(await files.listFolder(root, 'exact')).toEqual({
      files: ['exact/a.txt'],
      folders: [],
      externalSymlinks: ['exact/ext'],
      truncated: false,
    })

    // Adding a 3rd valid entry triggers truncation at limit = 2.
    await mkdir(path.join(root, 'over'), { recursive: true })
    await symlink(outside, path.join(root, 'over/a-ext'))
    await writeFile(path.join(root, 'over/b.txt'), '')
    await writeFile(path.join(root, 'over/c.txt'), '')
    expect(await files.listFolder(root, 'over')).toEqual({
      files: ['over/b.txt'],
      folders: [],
      externalSymlinks: ['over/a-ext'],
      truncated: true,
    })

    // External symlink sitting past the limit also sets truncated without overflowing the budget.
    await mkdir(path.join(root, 'tail'), { recursive: true })
    await writeFile(path.join(root, 'tail/a.txt'), '')
    await writeFile(path.join(root, 'tail/b.txt'), '')
    await symlink(outside, path.join(root, 'tail/z-ext'))
    expect(await files.listFolder(root, 'tail')).toEqual({
      files: ['tail/a.txt', 'tail/b.txt'],
      folders: [],
      truncated: true,
    })
  })

  it('reports external directory symlinks in non-git walk and git-ignored roots without recursing', async () => {
    const { root, outside, files } = await setup()
    await writeFile(path.join(outside, 'dataset.csv'), 'a,b\n')
    await mkdir(path.join(root, 'local'), { recursive: true })
    await writeFile(path.join(root, 'local/app.ts'), '')
    await mkdir(path.join(root, 'links-only'), { recursive: true })
    await symlink(outside, path.join(root, 'datasets'))
    await symlink(outside, path.join(root, 'links-only/models'))
    await symlink(path.join(root, 'local'), path.join(root, 'internal-link'))
    await symlink(path.join(outside, 'missing'), path.join(root, 'broken'))

    expect(await files.list(root)).toEqual({
      paths: ['local/app.ts'],
      folders: [],
      externalSymlinks: ['datasets', 'links-only/models'],
      truncated: false,
    })

    // Git-ignored project root uses children() and surfaces external directory symlinks too.
    const repo = await repository()
    await writeFile(path.join(repo.root, '.gitignore'), 'build/\n')
    await write(repo.root, 'build/a.js')
    await symlink(repo.outside, path.join(repo.root, 'build/ext-data'))
    expect(await repo.files.list(path.join(repo.root, 'build'))).toEqual({
      paths: [],
      folders: [],
      ignored: ['a.js'],
      ignoredFolders: [],
      externalSymlinks: ['ext-data'],
      truncated: false,
    })
  })

  it('refuses to list a folder out of the project, in .git or that is a file', async () => {
    const { root, outside, files } = await setup()
    await write(root, 'dist/a.js')
    await symlink(outside, path.join(root, 'away'))
    await rejectsWith(files.listFolder(root, '../outside'), 'invalid_params')
    await rejectsWith(files.listFolder(root, 'away'), 'invalid_params')
    await rejectsWith(files.listFolder(root, '.git'), 'invalid_params')
    await rejectsWith(files.listFolder(root, 'dist/a.js'), 'invalid_params')
    await rejectsWith(files.listFolder(root, ''), 'invalid_params')
  })

  it('stats existing in-project files and folders, returns null when missing, and blocks out-of-root escapes (#6769)', async () => {
    const { root, outside, files } = await setup()
    const sibling = `${root}-other`
    await mkdir(sibling, { recursive: true })
    await writeFile(path.join(outside, 'secret.md'), 'secret')
    await writeFile(path.join(sibling, 'neighbor.md'), 'neighbor')
    await write(root, 'docs/报告.md')
    await write(root, 'docs/报告.docx')
    await write(root, 'docs/报告.pdf')
    await symlink(path.join(root, 'docs'), path.join(root, 'docs-link'))
    await symlink(outside, path.join(root, 'away'))
    await symlink(path.join(outside, 'secret.md'), path.join(root, 'escape.md'))
    await symlink(sibling, path.join(root, 'neighbor'))

    expect(await files.stat(root, 'docs/报告.md')).toEqual({
      kind: 'file',
      path: 'docs/报告.md',
    })
    expect(await files.stat(root, 'docs/报告.docx')).toEqual({
      kind: 'file',
      path: 'docs/报告.docx',
    })
    expect(await files.stat(root, 'docs/报告.pdf')).toEqual({
      kind: 'file',
      path: 'docs/报告.pdf',
    })
    expect(await files.stat(root, 'docs')).toEqual({
      kind: 'folder',
      path: 'docs',
    })
    // Internal symlink folders inside the project remain verifiable.
    expect(await files.stat(root, 'docs-link/报告.md')).toEqual({
      kind: 'file',
      path: 'docs-link/报告.md',
    })
    // Missing targets and file-as-directory paths return null cleanly.
    expect(await files.stat(root, 'docs/不存在.md')).toBeNull()
    expect(await files.stat(root, 'docs/报告.md/child.md')).toBeNull()
    // Traversal, absolute paths, empty paths, and external symlinks are rejected.
    for (const bad of [
      '',
      '.',
      '../outside/secret.md',
      'docs/../../outside/secret.md',
      '/etc/passwd',
      'away/secret.md',
      'escape.md',
      'neighbor/neighbor.md',
    ]) {
      await rejectsWith(files.stat(root, bad), 'invalid_params')
    }
  })
})

describe('FilesService nested repositories', () => {
  async function initRepo(
    exec: Exec,
    dir: string,
  ): Promise<(...args: string[]) => Promise<Awaited<ReturnType<Exec>>>> {
    await mkdir(dir, { recursive: true })
    const git = (...args: string[]) => exec('git', args, { cwd: dir, timeoutMs: 10_000 })
    expect((await git('init', '-q')).code).toBe(0)
    return git
  }

  it('expands nested git repositories with subdirectory prefixes while keeping gitignored ones ignored', async () => {
    const exec = createExec(() => process.env).exec
    const { root, outside, files } = await setup(exec)
    await initRepo(exec, root)
    await writeFile(path.join(root, '.gitignore'), 'vendor/\n')
    await writeFile(path.join(root, 'root.ts'), 'root\n')

    const apiDir = path.join(root, 'packages', 'api')
    const apiGit = await initRepo(exec, apiDir)
    await writeFile(path.join(apiDir, '.gitignore'), 'dist/\n')
    await mkdir(path.join(apiDir, 'src'), { recursive: true })
    await mkdir(path.join(apiDir, 'empty-dir'), { recursive: true })
    await mkdir(path.join(apiDir, 'dist'), { recursive: true })
    await writeFile(path.join(apiDir, 'src', 'index.ts'), 'export {}\n')
    await writeFile(path.join(apiDir, 'dist', 'bundle.js'), '// built\n')
    await apiGit('add', 'src/index.ts')

    // Gitignored nested repository stays in ignoredFolders instead of being expanded.
    const vendorDir = path.join(root, 'vendor', 'lib')
    await initRepo(exec, vendorDir)
    await writeFile(path.join(vendorDir, 'secret.ts'), '')

    // Symlinked external repository is listed by git as a link itself and never expanded into.
    await initRepo(exec, outside)
    await writeFile(path.join(outside, 'outside.ts'), '')
    await symlink(outside, path.join(root, 'linked'))

    const listed = await files.list(root)
    expect(listed.paths).toEqual([
      '.gitignore',
      'linked',
      'packages/api/.gitignore',
      'packages/api/src/index.ts',
      'root.ts',
    ])
    expect(listed.paths.some((entry) => entry.startsWith('linked/'))).toBe(false)
    expect(listed.folders).toEqual(['packages/api/empty-dir'])
    expect(listed.ignoredFolders).toEqual(['packages/api/dist', 'vendor'])
    expect(listed.truncated).toBe(false)
  })

  it('enforces the list limit across root and nested repositories', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 3 },
    })
    await initRepo(exec, base.root)
    await writeFile(path.join(base.root, 'a.ts'), '')
    const sub = path.join(base.root, 'sub')
    await initRepo(exec, sub)
    await writeFile(path.join(sub, 'b.ts'), '')
    await writeFile(path.join(sub, 'c.ts'), '')
    await writeFile(path.join(sub, 'd.ts'), '')

    const listed = await files.list(base.root)
    expect(listed.paths).toEqual(['a.ts', 'sub/b.ts', 'sub/c.ts'])
    expect(listed.truncated).toBe(true)
  })

  it('keeps non-git walk fallback working for a plain parent containing git repositories', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    const sub = path.join(root, 'api')
    await initRepo(exec, sub)
    await writeFile(path.join(sub, 'server.ts'), '')
    await writeFile(path.join(root, 'README.md'), '')

    const listed = await files.list(root)
    expect(listed.paths).toEqual(['README.md', 'api/server.ts'])
    expect(listed.truncated).toBe(false)
  })

  it('uses git listing for child repositories under a plain parent so gitignored build output does not truncate real files', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 15 },
    })

    const repoA = path.join(base.root, 'repo-a')
    await initRepo(exec, repoA)
    await writeFile(path.join(repoA, '.gitignore'), 'target/\n')
    await mkdir(path.join(repoA, 'target'), { recursive: true })
    for (let i = 0; i < 25; i++) {
      await writeFile(path.join(repoA, 'target', `artifact-${i}.bin`), '')
    }
    await mkdir(path.join(repoA, 'src'), { recursive: true })
    await writeFile(path.join(repoA, 'src', 'app.ts'), '')

    const repoB = path.join(base.root, 'repo-b')
    await initRepo(exec, repoB)
    await mkdir(path.join(repoB, 'src', 'nested'), { recursive: true })
    await writeFile(path.join(repoB, 'src', 'nested', 'agent-generated.ts'), '')

    const emptyRepo = path.join(base.root, 'repo-empty')
    await initRepo(exec, emptyRepo)

    const listed = await files.list(base.root)
    expect(listed.paths).toEqual([
      'repo-a/.gitignore',
      'repo-a/src/app.ts',
      'repo-b/src/nested/agent-generated.ts',
    ])
    expect(listed.folders).toEqual(['repo-empty'])
    expect(listed.ignoredFolders).toEqual(['repo-a/target'])
    expect(listed.truncated).toBe(false)
  })

  it('expands tracked git submodules (gitlinks) and includes newly created files inside them', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    const parentGit = await initRepo(exec, root)
    await parentGit('config', 'user.email', 'test@example.com')
    await parentGit('config', 'user.name', 'Test')
    await writeFile(path.join(root, 'root.ts'), 'root\n')
    await parentGit('add', 'root.ts')
    await parentGit('commit', '-q', '-m', 'init parent')

    const sub = path.join(root, 'libs', 'core')
    const subGit = await initRepo(exec, sub)
    await subGit('config', 'user.email', 'test@example.com')
    await subGit('config', 'user.name', 'Test')
    await writeFile(path.join(sub, 'index.ts'), 'export {}\n')
    await subGit('add', 'index.ts')
    await subGit('commit', '-q', '-m', 'init sub')
    // Add newly created untracked file inside the submodule after indexing the gitlink.
    await parentGit('add', 'libs/core')
    await writeFile(path.join(sub, 'agent-created.ts'), 'export const fresh = 1\n')

    // Also add an uninitialized submodule gitlink backed by an empty directory on disk.
    const uninit = path.join(root, 'libs', 'uninit')
    const uninitGit = await initRepo(exec, uninit)
    await uninitGit('config', 'user.email', 'test@example.com')
    await uninitGit('config', 'user.name', 'Test')
    await writeFile(path.join(uninit, 'stub.ts'), '')
    await uninitGit('add', 'stub.ts')
    await uninitGit('commit', '-q', '-m', 'init uninit')
    await parentGit('add', 'libs/uninit')
    await rm(uninit, { recursive: true, force: true })
    await mkdir(uninit, { recursive: true })

    const listed = await files.list(root)
    expect(listed.paths).toEqual(['libs/core/agent-created.ts', 'libs/core/index.ts', 'root.ts'])
    expect(listed.folders).toEqual(['libs/uninit'])
    expect(listed.truncated).toBe(false)
  })

  it('walks a submodule whose repository is missing', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    const parentGit = await initRepo(exec, root)
    const sub = path.join(root, 'libs', 'core')
    const subGit = await initRepo(exec, sub)
    await writeFile(path.join(sub, 'index.ts'), '')
    await subGit('add', 'index.ts')
    const who = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test']
    await subGit(...who, 'commit', '-q', '-m', 'init sub')
    await parentGit('add', 'libs/core')
    await rm(path.join(sub, '.git'), { recursive: true })
    await writeFile(path.join(sub, '.git'), 'gitdir: ../nowhere\n')

    expect((await files.list(root)).paths).toContain('libs/core/index.ts')
    expect((await files.list(sub)).paths).toContain('index.ts')
  })

  it('keeps empty folders when a tracked folder became a link', async () => {
    const exec = createExec(() => process.env).exec
    const { root, outside, files } = await setup(exec)
    const git = await initRepo(exec, root)
    await mkdir(path.join(root, 'docs'))
    await writeFile(path.join(root, 'docs', 'guide.md'), '')
    await git('add', '-A')
    await rm(path.join(root, 'docs'), { recursive: true })
    await symlink(outside, path.join(root, 'docs'))
    await mkdir(path.join(root, 'empty'))

    const listed = await files.list(root)
    expect(listed.paths).toEqual(['docs'])
    expect(listed.folders).toEqual(['empty'])
  })

  it('keeps empty folders whose names start with a colon', async () => {
    const exec = createExec(() => process.env).exec
    const { root, files } = await setup(exec)
    await initRepo(exec, root)
    await writeFile(path.join(root, '.gitignore'), 'out/\n')
    for (const name of [':notes', 'empty', 'out']) await mkdir(path.join(root, name))

    const listed = await files.list(root)
    expect(listed.folders).toEqual([':notes', 'empty'])
    expect(listed.ignoredFolders).toEqual(['out'])
  })

  it('keeps nested git repositories when sibling non-git folders exceed the list limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 20 },
    })

    // A non-git backup tree deep enough to exhaust the limit before a naive walk finishes.
    await mkdir(path.join(base.root, 'backups', '2026', 'snap'), { recursive: true })
    for (let i = 0; i < 35; i++) {
      await writeFile(
        path.join(base.root, 'backups', '2026', 'snap', `dump-${String(i).padStart(2, '0')}.txt`),
        '',
      )
    }
    await writeFile(path.join(base.root, 'backups', 'README.txt'), '')

    // A shallow non-git docs folder.
    await mkdir(path.join(base.root, 'docs'), { recursive: true })
    await writeFile(path.join(base.root, 'docs', 'guide.md'), '')

    // Nested git repositories whose real source files must not be starved by `backups/`.
    const appDir = path.join(base.root, 'Electron_houtai')
    await initRepo(exec, appDir)
    await writeFile(path.join(appDir, '.gitignore'), 'dist/\n')
    await mkdir(path.join(appDir, 'dist'), { recursive: true })
    for (let i = 0; i < 20; i++) {
      await writeFile(path.join(appDir, 'dist', `chunk-${i}.js`), '')
    }
    await mkdir(path.join(appDir, 'src', 'main'), { recursive: true })
    await writeFile(path.join(appDir, 'package.json'), '{}')
    await writeFile(path.join(appDir, 'src', 'main', 'index.ts'), '')

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(20)
    expect(listed.paths).toContain('Electron_houtai/.gitignore')
    expect(listed.paths).toContain('Electron_houtai/package.json')
    expect(listed.paths).toContain('Electron_houtai/src/main/index.ts')
    expect(listed.paths).toContain('docs/guide.md')
    expect(listed.paths).toContain('backups/README.txt')
    expect(listed.paths.some((p) => p.startsWith('Electron_houtai/dist/'))).toBe(false)
  })

  it('keeps nested git repositories even when a sibling folder has more direct files than the limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 12 },
    })

    // Direct files at depth 1 in a sibling folder outnumber the entire list limit.
    await mkdir(path.join(base.root, 'aaa-backups'), { recursive: true })
    for (let i = 0; i < 25; i++) {
      await writeFile(
        path.join(base.root, 'aaa-backups', `file-${String(i).padStart(2, '0')}.bak`),
        '',
      )
    }

    const repo = path.join(base.root, 'zzz-app')
    await initRepo(exec, repo)
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'src', 'app.ts'), '')
    await writeFile(path.join(repo, 'README.md'), '')

    // Also test a nested repository discovered at depth 2 beside the overflowing sibling.
    const nested = path.join(base.root, 'projects', 'web')
    await initRepo(exec, nested)
    await writeFile(path.join(nested, 'index.html'), '')

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(12)
    expect(listed.paths).toContain('zzz-app/README.md')
    expect(listed.paths).toContain('zzz-app/src/app.ts')
    expect(listed.paths).toContain('projects/web/index.html')
  })

  it('shares the list budget fairly across multiple nested git repositories without alphabetic starvation', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 16 },
    })

    const huge = path.join(base.root, 'aaa-huge')
    await initRepo(exec, huge)
    await writeFile(path.join(huge, 'root.ts'), '')
    await mkdir(path.join(huge, 'deep', 'nested'), { recursive: true })
    for (let i = 0; i < 30; i++) {
      await writeFile(
        path.join(huge, 'deep', 'nested', `item-${String(i).padStart(2, '0')}.ts`),
        '',
      )
    }

    const smallA = path.join(base.root, 'Electron_houtai')
    await initRepo(exec, smallA)
    await writeFile(path.join(smallA, 'main.ts'), '')
    await writeFile(path.join(smallA, 'preload.ts'), '')

    const smallB = path.join(base.root, 'zzz-service')
    await initRepo(exec, smallB)
    await writeFile(path.join(smallB, 'server.ts'), '')

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(16)
    expect(listed.paths).toContain('aaa-huge/root.ts')
    expect(listed.paths).toContain('Electron_houtai/main.ts')
    expect(listed.paths).toContain('Electron_houtai/preload.ts')
    expect(listed.paths).toContain('zzz-service/server.ts')
  })

  it('keeps nested repositories when a parent git repository has an oversized unignored folder', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 14 },
    })

    await initRepo(exec, base.root)
    await mkdir(path.join(base.root, 'backups', 'deep'), { recursive: true })
    await writeFile(path.join(base.root, 'backups', 'index.txt'), '')
    for (let i = 0; i < 30; i++) {
      await writeFile(
        path.join(base.root, 'backups', 'deep', `old-${String(i).padStart(2, '0')}.txt`),
        '',
      )
    }
    await mkdir(path.join(base.root, 'src'), { recursive: true })
    await writeFile(path.join(base.root, 'src', 'root-app.ts'), '')

    const childRepo = path.join(base.root, 'zzz-child')
    await initRepo(exec, childRepo)
    await writeFile(path.join(childRepo, 'index.ts'), '')
    await writeFile(path.join(childRepo, 'config.json'), '{}')

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(14)
    expect(listed.paths).toContain('backups/index.txt')
    expect(listed.paths).toContain('src/root-app.ts')
    expect(listed.paths).toContain('zzz-child/index.ts')
    expect(listed.paths).toContain('zzz-child/config.json')
  })

  it('does not report truncation when plain and nested repository files exactly meet the limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 4 },
    })

    await writeFile(path.join(base.root, 'a.txt'), '')
    await mkdir(path.join(base.root, 'docs', 'empty'), { recursive: true })
    await writeFile(path.join(base.root, 'docs', 'b.txt'), '')
    const repo = path.join(base.root, 'app')
    await initRepo(exec, repo)
    await writeFile(path.join(repo, 'c.ts'), '')
    await writeFile(path.join(repo, 'd.ts'), '')

    const listed = await files.list(base.root)
    expect(listed.paths).toEqual(['a.txt', 'app/c.ts', 'app/d.ts', 'docs/b.txt'])
    expect(listed.folders).toEqual(['docs/empty'])
    expect(listed.truncated).toBe(false)
  })

  it('finds text matches inside nested git repositories when non-git search hits scanFiles limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { scanFiles: 10 },
    })

    await mkdir(path.join(base.root, 'backups', 'archive'), { recursive: true })
    for (let i = 0; i < 20; i++) {
      await writeFile(
        path.join(base.root, 'backups', 'archive', `noise-${String(i).padStart(2, '0')}.txt`),
        'nothing here\n',
      )
    }
    const repo = path.join(base.root, 'Electron_houtai')
    await initRepo(exec, repo)
    await writeFile(path.join(repo, 'server.ts'), 'export const houtaiTarget = true\n')

    const result = await files.search(base.root, 'houtaiTarget')
    expect(result.truncated).toBe(true)
    expect(result.matches).toEqual([
      { path: 'Electron_houtai/server.ts', line: 1, text: 'export const houtaiTarget = true' },
    ])
  })

  it('keeps child git repositories when root-level files alone exceed the list limit', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 10 },
    })

    for (let i = 0; i < 20; i++) {
      await writeFile(path.join(base.root, `loose-${String(i).padStart(2, '0')}.txt`), '')
    }
    const repo = path.join(base.root, 'zzz-project')
    await initRepo(exec, repo)
    await writeFile(path.join(repo, 'index.ts'), '')
    await mkdir(path.join(base.root, 'notes'), { recursive: true })
    await writeFile(path.join(base.root, 'notes', 'plan.md'), '')

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(10)
    expect(listed.paths).toContain('zzz-project/index.ts')
    expect(listed.paths).toContain('notes/plan.md')
  })

  it('splits budget fairly between two oversized nested repositories under a parent git repo', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 12 },
    })

    await initRepo(exec, base.root)
    for (const name of ['aaa-repo', 'zzz-repo']) {
      const dir = path.join(base.root, name)
      await initRepo(exec, dir)
      await writeFile(path.join(dir, 'README.md'), '')
      await mkdir(path.join(dir, 'deep', 'dir'), { recursive: true })
      for (let i = 0; i < 15; i++) {
        await writeFile(path.join(dir, 'deep', 'dir', `f-${String(i).padStart(2, '0')}.ts`), '')
      }
    }

    const listed = await files.list(base.root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(12)
    expect(listed.paths).toContain('aaa-repo/README.md')
    expect(listed.paths).toContain('zzz-repo/README.md')
    expect(listed.paths.filter((p) => p.startsWith('aaa-repo/'))).toHaveLength(6)
    expect(listed.paths.filter((p) => p.startsWith('zzz-repo/'))).toHaveLength(6)
  })
})

describe('FilesService read and write size limits', () => {
  it('raises the read and write limit to 10 MB for HTML files while keeping 1 MB for other files', async () => {
    const { root, files } = await setup()
    const htmlMedium = 'a'.repeat(2_500_000)
    const htmlUpper = 'b'.repeat(HTML_PREVIEW_LIMIT)
    const htmlTooLarge = 'c'.repeat(HTML_PREVIEW_LIMIT + 1)
    const plainTooLarge = 'd'.repeat(FILE_READ_LIMIT + 1)

    await writeFile(path.join(root, 'report.html'), htmlMedium)
    await writeFile(path.join(root, 'PAGE.HTM'), htmlUpper)
    await writeFile(path.join(root, 'oversize.html'), htmlTooLarge)
    await writeFile(path.join(root, 'notes.txt'), plainTooLarge)
    await writeFile(path.join(root, 'backup.html.bak'), plainTooLarge)

    const mediumRead = await files.read(root, 'report.html')
    expect(mediumRead.kind).toBe('text')
    if (mediumRead.kind === 'text') {
      expect(mediumRead.size).toBe(2_500_000)
      expect(mediumRead.editable).toBe(true)
    }

    const upperRead = await files.read(root, 'PAGE.HTM')
    expect(upperRead.kind).toBe('text')
    if (upperRead.kind === 'text') {
      expect(upperRead.size).toBe(HTML_PREVIEW_LIMIT)
    }

    expect(await files.read(root, 'oversize.html')).toEqual({
      kind: 'too-large',
      path: 'oversize.html',
      size: HTML_PREVIEW_LIMIT + 1,
      limit: HTML_PREVIEW_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })

    // Non-HTML files remain capped at FILE_READ_LIMIT (1 MB).
    expect(await files.read(root, 'notes.txt')).toEqual({
      kind: 'too-large',
      path: 'notes.txt',
      size: FILE_READ_LIMIT + 1,
      limit: FILE_READ_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })
    expect(await files.read(root, 'backup.html.bak')).toEqual({
      kind: 'too-large',
      path: 'backup.html.bak',
      size: FILE_READ_LIMIT + 1,
      limit: FILE_READ_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })

    // Agent-owned HTML files read through readAllowed follow the same HTML vs non-HTML limits.
    const allowedHtml = await files.readAllowed(
      path.join(root, 'report.html'),
      path.join(root, 'report.html'),
    )
    expect(allowedHtml.kind).toBe('text')
    expect(
      await files.readAllowed(path.join(root, 'oversize.html'), path.join(root, 'oversize.html')),
    ).toEqual({
      kind: 'too-large',
      path: path.join(root, 'oversize.html'),
      size: HTML_PREVIEW_LIMIT + 1,
      limit: HTML_PREVIEW_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })
    expect(
      await files.readAllowed(path.join(root, 'notes.txt'), path.join(root, 'notes.txt')),
    ).toEqual({
      kind: 'too-large',
      path: path.join(root, 'notes.txt'),
      size: FILE_READ_LIMIT + 1,
      limit: FILE_READ_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })

    // Saving edits on a 2.5 MB HTML file succeeds, while > 10 MB HTML and > 1 MB non-HTML fail.
    if (mediumRead.kind === 'text') {
      const updated = `${htmlMedium}\n`
      const written = await files.write(root, 'report.html', updated, mediumRead.version)
      expect(written.size).toBe(updated.length)
    }
    await rejectsWith(files.write(root, 'report.html', htmlTooLarge, null), 'invalid_params')
    await rejectsWith(files.write(root, 'notes.txt', plainTooLarge, null), 'invalid_params')
  })

  it('respects custom htmlRead limits when configured for tests', async () => {
    const base = await realpath(await tempFolder('kettu-files-limits-'))
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { read: 10, htmlRead: 50 },
    })
    await writeFile(path.join(base, 'a.txt'), 'x'.repeat(11))
    await writeFile(path.join(base, 'a.html'), 'x'.repeat(50))
    await writeFile(path.join(base, 'b.html'), 'x'.repeat(51))

    expect(await files.read(base, 'a.txt')).toEqual({
      kind: 'too-large',
      path: 'a.txt',
      size: 11,
      limit: 10,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })
    expect((await files.read(base, 'a.html')).kind).toBe('text')
    expect(await files.read(base, 'b.html')).toEqual({
      kind: 'too-large',
      path: 'b.html',
      size: 51,
      limit: 50,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })
  })

  it('tags directory read errors with reason is_directory for renderer fallback', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'internal', 'acert'), { recursive: true })
    await writeFile(path.join(root, 'internal', 'acert', 'service.go'), 'package acert\n')

    const err = await files.read(root, 'internal/acert').catch((error: unknown) => error)
    expect(err).toMatchObject({
      code: 'invalid_params',
      data: { reason: 'is_directory' },
    })
    expect(isDirectoryReadError(err)).toBe(true)

    const allowedErr = await files
      .readAllowed(path.join(root, 'internal', 'acert'), 'internal/acert')
      .catch((error: unknown) => error)
    expect(isDirectoryReadError(allowedErr)).toBe(true)
  })

  it('serializes concurrent saves against the same base version so the second conflicts', async () => {
    const { root, files } = await setup()
    for (let i = 0; i < 20; i++) {
      const name = `concurrent-${i}.txt`
      await files.create(root, name, 'file')
      await files.write(root, name, 'base', null)
      const base = await files.read(root, name, true)
      expect(base.kind).toBe('text')
      if (base.kind !== 'text') continue

      const outcomes = await Promise.allSettled([
        files.write(root, name, 'window A', base.version),
        files.write(root, name, 'window B', base.version),
      ])
      const fulfilled = outcomes.filter(
        (result): result is PromiseFulfilledResult<{ version: string; size: number }> =>
          result.status === 'fulfilled',
      )
      const rejected = outcomes.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toMatchObject({ code: 'conflict' })

      const after = await files.read(root, name, true)
      expect(after.kind).toBe('text')
      if (after.kind === 'text') {
        expect(after.version).toBe(fulfilled[0]!.value.version)
        expect(after.text).toBe(outcomes[0]!.status === 'fulfilled' ? 'window A' : 'window B')
      }
    }

    // Two concurrent writes targeting the same file via a symlink alias also serialize.
    await files.create(root, 'real.txt', 'file')
    await files.write(root, 'real.txt', 'initial', null)
    await symlink(path.join(root, 'real.txt'), path.join(root, 'alias.txt'))
    const base = await files.read(root, 'real.txt', true)
    expect(base.kind).toBe('text')
    if (base.kind === 'text') {
      const outcomes = await Promise.allSettled([
        files.write(root, 'real.txt', 'via real', base.version),
        files.write(root, 'alias.txt', 'via alias', base.version),
      ])
      expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const rejected = outcomes.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toMatchObject({ code: 'conflict' })
    }
  })
})

function errno(code: string, syscall = 'fchmod'): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${syscall} failed`), { code, syscall })
}

describe('preserveFileMode', () => {
  it('skips fchmod on win32 without calling handle.chmod', async () => {
    let calls = 0
    await preserveFileMode(
      {
        chmod: async () => {
          calls++
          throw errno('EPERM')
        },
      },
      0o100644,
      'win32',
    )
    expect(calls).toBe(0)
  })

  it('ignores unsupported-filesystem fchmod errors on POSIX', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS']) {
        const seenModes: number[] = []
        await preserveFileMode(
          {
            chmod: async (mode) => {
              seenModes.push(mode)
              throw errno(code)
            },
          },
          0o100644,
          platform,
        )
        expect(seenModes).toEqual([0o644])
      }
    }
  })

  it('skips fchmod when mode has no permission bits', async () => {
    let calls = 0
    await preserveFileMode(
      {
        chmod: async () => {
          calls++
        },
      },
      0o100000,
      'linux',
    )
    expect(calls).toBe(0)
  })

  it('rethrows non-permission I/O errors from fchmod on POSIX', async () => {
    for (const code of ['EIO', 'ENOSPC', 'EBADF', 'EACCES']) {
      const error = errno(code)
      await expect(
        preserveFileMode(
          {
            chmod: async () => {
              throw error
            },
          },
          0o644,
          'linux',
        ),
      ).rejects.toBe(error)
    }
    const unexpected = new Error('unexpected chmod failure')
    await expect(
      preserveFileMode(
        {
          chmod: async () => {
            throw unexpected
          },
        },
        0o644,
        'darwin',
      ),
    ).rejects.toBe(unexpected)
  })
})

describe('FilesService write mode preservation', () => {
  it('completes saves when fchmod throws EPERM or ENOTSUP without deleting the target or leaking temp files', async () => {
    const { root } = await setup()
    const target = path.join(root, 'README.md')
    await writeFile(target, '# Initial\n')

    for (const code of ['EPERM', 'ENOTSUP']) {
      let chmodCalls = 0
      const files = new FilesService({
        exec: noGit,
        platform: process.platform === 'win32' ? 'win32' : 'linux',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        chmodHandle: async () => {
          chmodCalls++
          throw errno(code)
        },
      })

      const before = await files.read(root, 'README.md', true)
      expect(before.kind).toBe('text')
      if (before.kind !== 'text') continue

      const nextText = `# Updated after ${code}\n`
      const written = await files.write(root, 'README.md', nextText, before.version)
      expect(written.size).toBe(Buffer.byteLength(nextText))
      expect(await readFile(target, 'utf8')).toBe(nextText)
      expect(await readdir(root)).toEqual(['README.md'])
      expect(chmodCalls).toBe(process.platform === 'win32' ? 0 : 1)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves POSIX permission bits on native filesystems when fchmod succeeds',
    async () => {
      const { root, files } = await setup()
      const script = path.join(root, 'deploy.sh')
      await writeFile(script, '#!/bin/sh\necho old\n')
      await chmod(script, 0o755)

      await files.write(root, 'deploy.sh', '#!/bin/sh\necho new\n', null)
      expect(await readFile(script, 'utf8')).toBe('#!/bin/sh\necho new\n')
      expect((await stat(script)).mode & 0o777).toBe(0o755)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rethrows non-permission fchmod errors and leaves the target intact without temp leftovers',
    async () => {
      const { root } = await setup()
      const target = path.join(root, 'notes.md')
      await writeFile(target, 'original content\n')

      const ioError = errno('EIO')
      const files = new FilesService({
        exec: noGit,
        platform: 'linux',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        chmodHandle: async () => {
          throw ioError
        },
      })

      await expect(files.write(root, 'notes.md', 'updated content\n', null)).rejects.toBe(ioError)
      expect(await readFile(target, 'utf8')).toBe('original content\n')
      expect(await readdir(root)).toEqual(['notes.md'])
    },
  )
})

function wrapRealHandle(handle: InPlaceHandle, overrides: Partial<InPlaceHandle>): InPlaceHandle {
  return {
    stat: () => handle.stat(),
    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
    write: (buffer, offset, length, position) => handle.write(buffer, offset, length, position),
    truncate: (len) => handle.truncate(len),
    sync: () => handle.sync(),
    ...overrides,
  }
}

describe('writeAll', () => {
  it('loops across short writes from a non-zero startOffset and skips empty payloads', async () => {
    const writes: Array<{ chunk: string; position: number }> = []
    const handle = {
      write: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        const take = Math.min(length, 3)
        writes.push({
          chunk: Buffer.from(buffer.subarray(offset, offset + take)).toString('utf8'),
          position,
        })
        return { bytesWritten: take }
      },
    }

    await writeAll(handle, Buffer.alloc(0), 10)
    expect(writes).toEqual([])

    await writeAll(handle, Buffer.from('abcdefgh', 'utf8'), 4)
    expect(writes).toEqual([
      { chunk: 'abc', position: 4 },
      { chunk: 'def', position: 7 },
      { chunk: 'gh', position: 10 },
    ])
  })

  it('throws on zero-progress or out-of-range bytesWritten', async () => {
    for (const bad of [0, -1, Number.NaN, 9]) {
      await expect(
        writeAll({ write: async () => ({ bytesWritten: bad }) }, Buffer.from('abcdefgh', 'utf8')),
      ).rejects.toThrow()
    }
  })
})

describe('FilesService in-place hardlink writes (#7464)', () => {
  function createInPlaceService(
    wrapInPlaceHandle: (handle: InPlaceHandle) => InPlaceHandle,
    limits?: { read?: number },
  ): FilesService {
    return new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits,
      wrapInPlaceHandle,
    })
  }

  it('completes chunked short writes (3+3+2) across hardlinks while preserving inode and metadata', async () => {
    const { root } = await setup()
    const pathA = path.join(root, 'a.txt')
    const pathB = path.join(root, 'b.txt')
    await writeFile(pathA, 'old')
    await link(pathA, pathB)

    const beforeStatA = await stat(pathA)
    const beforeStatB = await stat(pathB)
    expect(beforeStatA.ino).toBe(beforeStatB.ino)
    expect(beforeStatA.nlink).toBe(2)

    const events: string[] = []
    const chunksWritten: number[] = []
    const files = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          const result = await raw.write(buffer, offset, Math.min(length, 3), position)
          chunksWritten.push(result.bytesWritten)
          events.push(`write:${result.bytesWritten}@${position}`)
          return result
        },
        truncate: async (len) => {
          events.push(`truncate:${len}`)
          await raw.truncate(len)
        },
        sync: async () => {
          events.push('sync')
          await raw.sync()
        },
      }),
    )

    const before = await files.read(root, 'a.txt', true)
    expect(before.kind).toBe('text')
    if (before.kind !== 'text') return

    const written = await files.write(root, 'a.txt', 'abcdefgh', before.version)

    expect(chunksWritten).toEqual([3, 3, 2])
    expect(events).toEqual(['write:3@0', 'write:3@3', 'write:2@6', 'truncate:8', 'sync'])
    expect(written.size).toBe(8)
    expect(await readFile(pathA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(pathB, 'utf8')).toBe('abcdefgh')

    const afterStatA = await stat(pathA)
    const afterStatB = await stat(pathB)
    expect(afterStatA.ino).toBe(beforeStatA.ino)
    expect(afterStatB.ino).toBe(beforeStatA.ino)
    expect(afterStatA.nlink).toBe(2)

    const readA = await files.read(root, 'a.txt', true)
    const readB = await files.read(root, 'b.txt', true)
    expect(readA).toMatchObject({
      kind: 'text',
      text: 'abcdefgh',
      size: written.size,
      version: written.version,
    })
    expect(readB).toMatchObject({
      kind: 'text',
      text: 'abcdefgh',
      size: written.size,
      version: written.version,
    })
  })

  it('truncates old tail cleanly on shorter and empty chunked overwrites across hardlinks', async () => {
    const { root } = await setup()
    const pathA = path.join(root, 'a.txt')
    const pathB = path.join(root, 'b.txt')
    await writeFile(pathA, 'abcdefgh')
    await link(pathA, pathB)
    const originalIno = (await stat(pathA)).ino

    const chunksWritten: number[] = []
    const files = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          const result = await raw.write(buffer, offset, Math.min(length, 1), position)
          chunksWritten.push(result.bytesWritten)
          return result
        },
      }),
    )

    const before = await files.read(root, 'a.txt', true)
    expect(before.kind).toBe('text')
    if (before.kind !== 'text') return

    const shorter = await files.write(root, 'a.txt', 'xy', before.version)
    expect(chunksWritten).toEqual([1, 1])
    expect(shorter.size).toBe(2)
    expect(await readFile(pathA, 'utf8')).toBe('xy')
    expect(await readFile(pathB, 'utf8')).toBe('xy')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)

    const afterShorter = await files.read(root, 'b.txt', true)
    expect(afterShorter).toMatchObject({
      kind: 'text',
      text: 'xy',
      size: shorter.size,
      version: shorter.version,
    })

    const emptied = await files.write(root, 'a.txt', '', shorter.version)
    expect(emptied.size).toBe(0)
    expect(await readFile(pathA, 'utf8')).toBe('')
    expect(await readFile(pathB, 'utf8')).toBe('')
    expect((await stat(pathA)).ino).toBe(originalIno)
  })

  it('rejects zero-progress writes and keeps or restores original content across hardlinks', async () => {
    const { root } = await setup()
    const pathA = path.join(root, 'zero-a.txt')
    const pathB = path.join(root, 'zero-b.txt')
    await writeFile(pathA, 'original-data')
    await link(pathA, pathB)
    const originalIno = (await stat(pathA)).ino

    // Permanent zero-progress from the first write: original bytes are never pre-truncated.
    const permanentZero = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async () => ({ bytesWritten: 0 }),
      }),
    )
    const before = await permanentZero.read(root, 'zero-a.txt', true)
    expect(before.kind).toBe('text')
    if (before.kind !== 'text') return

    await expect(
      permanentZero.write(root, 'zero-a.txt', 'abcdefgh', before.version),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(pathA, 'utf8')).toBe('original-data')
    expect(await readFile(pathB, 'utf8')).toBe('original-data')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)

    // Partial write (3 bytes) followed by a one-shot zero-progress call: rollback restores original.
    let call = 0
    const partialThenZero = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          call++
          if (call === 2) return { bytesWritten: 0 }
          return raw.write(buffer, offset, Math.min(length, 3), position)
        },
      }),
    )

    await expect(
      partialThenZero.write(root, 'zero-a.txt', 'abcdefgh', before.version),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(pathA, 'utf8')).toBe('original-data')
    expect(await readFile(pathB, 'utf8')).toBe('original-data')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect(await partialThenZero.read(root, 'zero-b.txt', true)).toMatchObject({
      kind: 'text',
      text: 'original-data',
      version: before.version,
    })
  })

  it('restores original content across hardlinks on mid-write failure without masking the save error', async () => {
    const { root } = await setup()
    const pathA = path.join(root, 'fail-a.txt')
    const pathB = path.join(root, 'fail-b.txt')
    await writeFile(pathA, 'original-content')
    await link(pathA, pathB)
    const originalIno = (await stat(pathA)).ino

    const ioError = errno('EIO', 'write')
    let failOnSecondWrite = true
    let writeCalls = 0
    const files = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          writeCalls++
          if (failOnSecondWrite && writeCalls === 2) throw ioError
          return raw.write(buffer, offset, Math.min(length, 3), position)
        },
      }),
    )

    const before = await files.read(root, 'fail-a.txt', true)
    expect(before.kind).toBe('text')
    if (before.kind !== 'text') return

    await expect(files.write(root, 'fail-a.txt', 'abcdefgh', before.version)).rejects.toBe(ioError)
    expect(await readFile(pathA, 'utf8')).toBe('original-content')
    expect(await readFile(pathB, 'utf8')).toBe('original-content')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)

    // Retrying with the original version succeeds once the transient fault clears.
    failOnSecondWrite = false
    const retried = await files.write(root, 'fail-a.txt', 'abcdefgh', before.version)
    expect(retried.size).toBe(8)
    expect(await readFile(pathA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(pathB, 'utf8')).toBe('abcdefgh')

    // When rollback also fails, the original save error is still rethrown instead of masked.
    const saveError = errno('ENOSPC', 'write')
    const rollbackError = errno('EIO', 'write')
    let failCalls = 0
    const persistentFault = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          failCalls++
          if (failCalls === 1) return raw.write(buffer, offset, Math.min(length, 3), position)
          if (failCalls === 2) throw saveError
          throw rollbackError
        },
      }),
    )
    await expect(
      persistentFault.write(root, 'fail-a.txt', '12345678', retried.version),
    ).rejects.toBe(saveError)
  })

  it('rolls back shorter, longer, and empty-origin overwrites when sync or write fails', async () => {
    const { root } = await setup()

    // 1. Shorter overwrite failing on sync after truncate(2) restores full 8-byte original.
    const shortA = path.join(root, 'sync-short-a.txt')
    const shortB = path.join(root, 'sync-short-b.txt')
    await writeFile(shortA, 'abcdefgh')
    await link(shortA, shortB)

    const syncError = errno('EIO', 'fsync')
    let failedSyncOnce = false
    const syncFaultFiles = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        sync: async () => {
          if (!failedSyncOnce) {
            failedSyncOnce = true
            throw syncError
          }
          await raw.sync()
        },
      }),
    )
    await expect(syncFaultFiles.write(root, 'sync-short-a.txt', 'xy', null)).rejects.toBe(syncError)
    expect(await readFile(shortA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(shortB, 'utf8')).toBe('abcdefgh')

    // 2. Growing overwrite failing on sync restores original shorter content and trims excess bytes.
    const growA = path.join(root, 'sync-grow-a.txt')
    const growB = path.join(root, 'sync-grow-b.txt')
    await writeFile(growA, 'tiny')
    await link(growA, growB)
    failedSyncOnce = false
    await expect(
      syncFaultFiles.write(root, 'sync-grow-a.txt', 'much-longer-payload', null),
    ).rejects.toBe(syncError)
    expect(await readFile(growA, 'utf8')).toBe('tiny')
    expect(await readFile(growB, 'utf8')).toBe('tiny')

    // 3. Truncate failure after partial/shorter write still restores original content without needing truncate.
    const truncA = path.join(root, 'trunc-a.txt')
    const truncB = path.join(root, 'trunc-b.txt')
    await writeFile(truncA, 'abcdefgh')
    await link(truncA, truncB)
    const truncateErr = errno('EIO', 'ftruncate')
    const truncateFault = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        truncate: async () => {
          throw truncateErr
        },
      }),
    )
    await expect(truncateFault.write(root, 'trunc-a.txt', 'xy', null)).rejects.toBe(truncateErr)
    expect(await readFile(truncA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(truncB, 'utf8')).toBe('abcdefgh')

    // 4. Empty file failing mid-write rolls back cleanly to 0 bytes.
    const emptyA = path.join(root, 'empty-a.txt')
    const emptyB = path.join(root, 'empty-b.txt')
    await writeFile(emptyA, '')
    await link(emptyA, emptyB)
    const writeErr = errno('EIO', 'write')
    let calls = 0
    const midWriteFault = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        write: async (buffer, offset, length, position) => {
          calls++
          if (calls === 2) throw writeErr
          return raw.write(buffer, offset, Math.min(length, 3), position)
        },
      }),
    )
    await expect(midWriteFault.write(root, 'empty-a.txt', 'abcdefgh', null)).rejects.toBe(writeErr)
    expect(await readFile(emptyA, 'utf8')).toBe('')
    expect(await readFile(emptyB, 'utf8')).toBe('')

    // 5. Post-sync on-disk size mismatch fails and rolls back instead of returning assumed metadata.
    const mismatchA = path.join(root, 'mismatch-a.txt')
    const mismatchB = path.join(root, 'mismatch-b.txt')
    await writeFile(mismatchA, 'original')
    await link(mismatchA, mismatchB)
    let statCalls = 0
    const mismatchFault = createInPlaceService((raw) =>
      wrapRealHandle(raw, {
        stat: async () => {
          statCalls++
          const info = await raw.stat()
          // 1st stat captures backup; 2nd stat verifies synced size.
          if (statCalls === 2) return { size: 3 }
          return info
        },
      }),
    )
    await expect(mismatchFault.write(root, 'mismatch-a.txt', 'abcdefgh', null)).rejects.toThrow(
      /size mismatch/i,
    )
    expect(await readFile(mismatchA, 'utf8')).toBe('original')
    expect(await readFile(mismatchB, 'utf8')).toBe('original')
  })

  it('bounds backup memory when overwriting an oversized file and still restores mid-write failures', async () => {
    const { root } = await setup()
    const bigA = path.join(root, 'big-a.txt')
    const bigB = path.join(root, 'big-b.txt')
    const original = '0123456789abcdefghijklmnopqrstuvwxyzABCD'
    await writeFile(bigA, original)
    await link(bigA, bigB)

    const ioError = errno('EIO', 'write')
    let readBytesTotal = 0
    let writeCalls = 0
    const files = createInPlaceService(
      (raw) =>
        wrapRealHandle(raw, {
          read: async (buffer, offset, length, position) => {
            const result = await raw.read(buffer, offset, length, position)
            readBytesTotal += result.bytesRead
            return result
          },
          write: async (buffer, offset, length, position) => {
            writeCalls++
            if (writeCalls === 2) throw ioError
            return raw.write(buffer, offset, Math.min(length, 3), position)
          },
        }),
      { read: 16 },
    )

    await expect(files.write(root, 'big-a.txt', 'abcdefgh', null)).rejects.toBe(ioError)
    // Only the 8-byte overwritten prefix was buffered, never the full 40-byte file.
    expect(readBytesTotal).toBe(8)
    expect(await readFile(bigA, 'utf8')).toBe(original)
    expect(await readFile(bigB, 'utf8')).toBe(original)
  })
})

const execFileAsync = promisify(execFile)

// Authentic binary plist encoding `["Red\n6"]` as stored by Finder in `com.apple.metadata:_kMDItemUserTags`.
const FINDER_RED_TAG_PLIST = Buffer.from([
  0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xa1, 0x01, 0x55, 0x52, 0x65, 0x64, 0x0a, 0x36,
  0x08, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x10,
])

const FINDER_RED_INFO = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
])

async function writeXattrHex(filePath: string, name: string, value: Buffer): Promise<void> {
  await execFileAsync('/usr/bin/xattr', ['-wx', '--', name, value.toString('hex'), filePath], {
    encoding: 'utf8',
  })
}

async function readXattrBytes(filePath: string, name: string): Promise<Buffer> {
  const { stdout } = await execFileAsync('/usr/bin/xattr', ['-px', '--', name, filePath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return Buffer.from(stdout.replace(/\s+/g, ''), 'hex')
}

async function listXattrs(filePath: string): Promise<string[]> {
  const { stdout } = await execFileAsync('/usr/bin/xattr', ['-s', '--', filePath], {
    encoding: 'utf8',
  })
  return stdout
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line !== '')
}

describe('macOS extended attribute helpers (#7468)', () => {
  it('parses preservable xattr names while skipping empty lines and kernel provenance', () => {
    expect(parsePreservableMacosXattrs('')).toEqual([])
    expect(parsePreservableMacosXattrs('com.apple.provenance\n')).toEqual([])
    expect(
      parsePreservableMacosXattrs(
        [
          'com.apple.provenance',
          'com.apple.metadata:_kMDItemUserTags',
          'com.apple.ResourceFork',
          'com.apple.FinderInfo',
          '-leading-dash',
          'user.keep trailing ',
          '',
        ].join('\n'),
      ),
    ).toEqual([
      'com.apple.metadata:_kMDItemUserTags',
      'com.apple.ResourceFork',
      'com.apple.FinderInfo',
      '-leading-dash',
      'user.keep trailing ',
    ])
  })

  it('invokes /usr/bin/xattr and /bin/cp with LC_ALL=C and -- path guard, ignoring unsupported volumes and failing closed on errors', async () => {
    const calls: Array<{ file: string; args: readonly string[]; lcAll: string | undefined }> = []
    let nextOutput: { stdout: string; stderr: string } = {
      stdout: 'com.apple.provenance\n',
      stderr: '',
    }
    let nextError: Error | null = null

    const runner: RunSystemCommand = async (file, args, options) => {
      calls.push({ file, args, lcAll: options.env.LC_ALL })
      if (nextError) {
        const err = nextError
        nextError = null
        throw err
      }
      return nextOutput
    }

    const ops = createMacosExtendedAttributesOps(runner)

    // Only com.apple.provenance => fast path returns false.
    expect(await ops.hasExtendedAttributes('/tmp/-file.txt')).toBe(false)
    expect(calls.at(-1)).toEqual({
      file: '/usr/bin/xattr',
      args: ['-s', '--', '/tmp/-file.txt'],
      lcAll: 'C',
    })

    // User tag present => returns true.
    nextOutput = {
      stdout: 'com.apple.provenance\ncom.apple.metadata:_kMDItemUserTags\n',
      stderr: '',
    }
    expect(await ops.hasExtendedAttributes('/tmp/tagged.txt')).toBe(true)

    // Unsupported filesystem errors => returns false cleanly so saves still succeed on NFS/FUSE.
    for (const unsupported of [
      errno('ENOTSUP', 'listxattr'),
      errno('EOPNOTSUPP', 'listxattr'),
      errno('ENOSYS', 'listxattr'),
      Object.assign(new Error('Command failed'), {
        stderr: "xattr: [Errno 45] Operation not supported: '/mnt/file.txt'\n",
      }),
      Object.assign(new Error('Command failed'), {
        stderr: "xattr: [Errno 78] Function not implemented: '/mnt/file.txt'\n",
      }),
    ]) {
      nextError = unsupported
      expect(await ops.hasExtendedAttributes('/mnt/file.txt')).toBe(false)
    }

    // Real inspection failures (e.g. EACCES or non-empty stderr) propagate fail-closed.
    nextError = Object.assign(new Error('Command failed'), {
      stderr: "xattr: [Errno 13] Permission denied: '/tmp/secret.txt'\n",
    })
    await expect(ops.hasExtendedAttributes('/tmp/secret.txt')).rejects.toThrow(/Permission denied/)

    nextOutput = { stdout: '', stderr: 'xattr: unexpected warning\n' }
    await expect(ops.hasExtendedAttributes('/tmp/warn.txt')).rejects.toThrow(/unexpected warning/)

    // copyExtendedAttributes succeeds when /bin/cp exits cleanly with empty stderr.
    nextOutput = { stdout: '', stderr: '' }
    await ops.copyExtendedAttributes('/tmp/-src.txt', '/tmp/.tmp.kettu-tmp')
    expect(calls.at(-1)).toEqual({
      file: '/bin/cp',
      args: ['--', '/tmp/-src.txt', '/tmp/.tmp.kettu-tmp'],
      lcAll: 'C',
    })

    // Any stderr warning from /bin/cp (even exit code 0) fails closed.
    nextOutput = {
      stdout: '',
      stderr:
        'cp: /tmp/src.txt: could not copy extended attributes to /tmp/dst.txt: No space left\n',
    }
    await expect(ops.copyExtendedAttributes('/tmp/src.txt', '/tmp/dst.txt')).rejects.toThrow(
      /could not copy extended attributes/,
    )

    // Non-zero exit from /bin/cp fails closed.
    nextError = Object.assign(new Error('Command failed'), {
      stderr: 'cp: /tmp/src.txt: Input/output error\n',
    })
    await expect(ops.copyExtendedAttributes('/tmp/src.txt', '/tmp/dst.txt')).rejects.toThrow(
      /Input\/output error/,
    )
  })

  it('never invokes macOS xattr hooks on non-darwin platforms', async () => {
    const { root } = await setup()
    const target = path.join(root, 'sample.txt')
    await writeFile(target, 'before')

    let nonDarwinCalls = 0
    const nonDarwinPlatform = process.platform === 'win32' ? 'win32' : 'linux'
    const nonDarwinFiles = new FilesService({
      exec: noGit,
      platform: nonDarwinPlatform,
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      macosExtendedAttributes: {
        hasExtendedAttributes: async () => {
          nonDarwinCalls++
          return true
        },
        copyExtendedAttributes: async () => {
          nonDarwinCalls++
        },
      },
    })
    await nonDarwinFiles.write(root, 'sample.txt', `after-${nonDarwinPlatform}`, null)
    expect(await readFile(target, 'utf8')).toBe(`after-${nonDarwinPlatform}`)
    expect(nonDarwinCalls).toBe(0)
  })

  it.skipIf(process.platform === 'win32')(
    'skips xattr copy on darwin fast path and aborts before rename if xattr migration fails or swaps temp inode',
    async () => {
      const { root } = await setup()
      const target = path.join(root, 'sample.txt')
      await writeFile(target, 'before')

      // On darwin, when hasExtendedAttributes returns false, copyExtendedAttributes is skipped.
      let copyCalls = 0
      const fastPathFiles = new FilesService({
        exec: noGit,
        platform: 'darwin',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        macosExtendedAttributes: {
          hasExtendedAttributes: async () => false,
          copyExtendedAttributes: async () => {
            copyCalls++
          },
        },
      })
      await fastPathFiles.write(root, 'sample.txt', 'fast-after', null)
      expect(copyCalls).toBe(0)
      expect(await readFile(target, 'utf8')).toBe('fast-after')

      await writeFile(target, 'before')

      // On darwin, copy failure aborts before rename, leaves target intact, and cleans temp file.
      const failingCopyFiles = new FilesService({
        exec: noGit,
        platform: 'darwin',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        macosExtendedAttributes: {
          hasExtendedAttributes: async () => true,
          copyExtendedAttributes: async () => {
            throw new Error('simulated xattr copy failure')
          },
        },
      })
      await expect(failingCopyFiles.write(root, 'sample.txt', 'after', null)).rejects.toThrow(
        /simulated xattr copy failure/,
      )
      expect(await readFile(target, 'utf8')).toBe('before')
      expect(await readdir(root)).toEqual(['sample.txt'])

      // On darwin, if copy swaps tempPath to a different inode, replace aborts cleanly before rename.
      const inodeSwapFiles = new FilesService({
        exec: noGit,
        platform: 'darwin',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        macosExtendedAttributes: {
          hasExtendedAttributes: async () => true,
          copyExtendedAttributes: async (_sourcePath, tempPath) => {
            await unlink(tempPath)
            await writeFile(tempPath, 'swapped-inode')
          },
        },
      })
      await expect(inodeSwapFiles.write(root, 'sample.txt', 'after', null)).rejects.toThrow(
        /identity changed/i,
      )
      expect(await readFile(target, 'utf8')).toBe('before')
      expect(await readdir(root)).toEqual(['sample.txt'])
    },
  )
})

describe.skipIf(process.platform !== 'darwin')(
  'FilesService macOS extended attribute preservation (#7468)',
  () => {
    it('preserves Finder tags, ResourceFork, FinderInfo, empty xattrs, and mode byte-for-byte on regular file saves', async () => {
      const { root, files } = await setup()
      const filePath = path.join(root, 'sample.txt')
      await writeFile(filePath, 'before')
      await chmod(filePath, 0o640)

      const resourceFork = Buffer.from('sample-data', 'utf8')
      await writeXattrHex(filePath, 'com.apple.metadata:_kMDItemUserTags', FINDER_RED_TAG_PLIST)
      await writeXattrHex(filePath, 'com.apple.ResourceFork', resourceFork)
      await writeXattrHex(filePath, 'com.apple.FinderInfo', FINDER_RED_INFO)
      await writeXattrHex(filePath, 'user.empty', Buffer.alloc(0))

      const initial = await files.read(root, 'sample.txt', true)
      expect(initial.kind).toBe('text')
      if (initial.kind !== 'text') return

      // 1. Standard save: 'before' -> 'after'
      const afterSave = await files.write(root, 'sample.txt', 'after', initial.version)
      expect(afterSave.size).toBe(5)
      expect(await readFile(filePath, 'utf8')).toBe('after')
      expect((await stat(filePath)).mode & 0o777).toBe(0o640)
      expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
        FINDER_RED_TAG_PLIST,
      )
      expect(await readXattrBytes(filePath, 'com.apple.ResourceFork')).toEqual(resourceFork)
      expect(await readXattrBytes(filePath, 'com.apple.FinderInfo')).toEqual(FINDER_RED_INFO)
      expect(await listXattrs(filePath)).toContain('user.empty')
      expect(await readXattrBytes(filePath, 'user.empty')).toEqual(Buffer.alloc(0))
      expect(await readdir(root)).toEqual(['sample.txt'])

      // 2. Shrink to empty and grow back with multi-byte UTF-8: all xattrs survive every save.
      const emptySave = await files.write(root, 'sample.txt', '', afterSave.version)
      expect(emptySave.size).toBe(0)
      expect(await readFile(filePath, 'utf8')).toBe('')
      expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
        FINDER_RED_TAG_PLIST,
      )
      expect(await readXattrBytes(filePath, 'com.apple.ResourceFork')).toEqual(resourceFork)

      const utf8Text = '中文内容 🎉\n'
      const utf8Save = await files.write(root, 'sample.txt', utf8Text, emptySave.version)
      expect(utf8Save.size).toBe(Buffer.byteLength(utf8Text, 'utf8'))
      expect(await readFile(filePath, 'utf8')).toBe(utf8Text)
      expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
        FINDER_RED_TAG_PLIST,
      )
      expect(await readXattrBytes(filePath, 'com.apple.ResourceFork')).toEqual(resourceFork)
      expect(await readXattrBytes(filePath, 'com.apple.FinderInfo')).toEqual(FINDER_RED_INFO)
      expect((await stat(filePath)).mode & 0o777).toBe(0o640)
      expect(await readdir(root)).toEqual(['sample.txt'])
    })

    it('preserves large (>1 MiB) binary ResourceForks without hitting ARG_MAX limits', async () => {
      const { root, files } = await setup()
      const filePath = path.join(root, 'large-rsrc.txt')
      await writeFile(filePath, 'before')

      const largeFork = Buffer.alloc(1_200_000)
      for (let i = 0; i < largeFork.length; i++) largeFork[i] = i & 0xff
      await writeXattrHex(filePath, 'com.apple.metadata:_kMDItemUserTags', FINDER_RED_TAG_PLIST)
      await writeFile(path.join(filePath, '..namedfork', 'rsrc'), largeFork)

      const before = await files.read(root, 'large-rsrc.txt', true)
      expect(before.kind).toBe('text')
      if (before.kind !== 'text') return

      await files.write(root, 'large-rsrc.txt', 'after', before.version)
      expect(await readFile(filePath, 'utf8')).toBe('after')
      expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
        FINDER_RED_TAG_PLIST,
      )
      const preservedFork = await readFile(path.join(filePath, '..namedfork', 'rsrc'))
      expect(preservedFork.equals(largeFork)).toBe(true)
      expect(await readdir(root)).toEqual(['large-rsrc.txt'])
    })

    it('preserves xattrs and read-only mode (0o444) on files with spaces, leading dash, and Unicode names', async () => {
      const { root, files } = await setup()
      const name = '-标签 文件.txt'
      const filePath = path.join(root, name)
      await writeFile(filePath, 'before')
      const resourceFork = Buffer.from('sample-data', 'utf8')
      await writeXattrHex(filePath, 'com.apple.metadata:_kMDItemUserTags', FINDER_RED_TAG_PLIST)
      await writeXattrHex(filePath, 'com.apple.ResourceFork', resourceFork)
      await chmod(filePath, 0o444)

      try {
        const before = await files.read(root, name, true)
        expect(before.kind).toBe('text')
        if (before.kind !== 'text') return

        await files.write(root, name, 'after', before.version)
        expect(await readFile(filePath, 'utf8')).toBe('after')
        expect((await stat(filePath)).mode & 0o777).toBe(0o444)
        expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
          FINDER_RED_TAG_PLIST,
        )
        expect(await readXattrBytes(filePath, 'com.apple.ResourceFork')).toEqual(resourceFork)
        expect(await readdir(root)).toEqual([name])
      } finally {
        await chmod(filePath, 0o644).catch(() => {})
      }
    })

    it('preserves Finder tags and ResourceFork through the hard-linked writeInPlace path', async () => {
      const { root, files } = await setup()
      const pathA = path.join(root, 'linked-a.txt')
      const pathB = path.join(root, 'linked-b.txt')
      await writeFile(pathA, 'before')
      await link(pathA, pathB)
      const originalIno = (await stat(pathA)).ino

      const resourceFork = Buffer.from('sample-data', 'utf8')
      await writeXattrHex(pathA, 'com.apple.metadata:_kMDItemUserTags', FINDER_RED_TAG_PLIST)
      await writeXattrHex(pathA, 'com.apple.ResourceFork', resourceFork)

      const before = await files.read(root, 'linked-a.txt', true)
      expect(before.kind).toBe('text')
      if (before.kind !== 'text') return

      await files.write(root, 'linked-a.txt', 'after', before.version)
      expect(await readFile(pathA, 'utf8')).toBe('after')
      expect(await readFile(pathB, 'utf8')).toBe('after')
      expect((await stat(pathA)).ino).toBe(originalIno)
      expect((await stat(pathB)).ino).toBe(originalIno)
      for (const p of [pathA, pathB]) {
        expect(await readXattrBytes(p, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
          FINDER_RED_TAG_PLIST,
        )
        expect(await readXattrBytes(p, 'com.apple.ResourceFork')).toEqual(resourceFork)
      }
    })

    it('saves normal files without user xattrs cleanly and preserves mode (0o640)', async () => {
      const { root, files } = await setup()
      const filePath = path.join(root, 'plain.txt')
      await writeFile(filePath, 'before')
      await chmod(filePath, 0o640)

      const before = await files.read(root, 'plain.txt', true)
      expect(before.kind).toBe('text')
      if (before.kind !== 'text') return

      await files.write(root, 'plain.txt', 'after', before.version)
      expect(await readFile(filePath, 'utf8')).toBe('after')
      expect((await stat(filePath)).mode & 0o777).toBe(0o640)
      expect(await readdir(root)).toEqual(['plain.txt'])
    })

    it('keeps original content and real xattrs intact if preserving xattrs fails before rename', async () => {
      const { root } = await setup()
      const filePath = path.join(root, 'protected.txt')
      await writeFile(filePath, 'before')
      const resourceFork = Buffer.from('sample-data', 'utf8')
      await writeXattrHex(filePath, 'com.apple.metadata:_kMDItemUserTags', FINDER_RED_TAG_PLIST)
      await writeXattrHex(filePath, 'com.apple.ResourceFork', resourceFork)

      const realOps = createMacosExtendedAttributesOps()
      const files = new FilesService({
        exec: noGit,
        platform: 'darwin',
        media: async () => null,
        describeMedia: async () => null,
        trash: async () => {},
        macosExtendedAttributes: {
          hasExtendedAttributes: (sourcePath) => realOps.hasExtendedAttributes(sourcePath),
          copyExtendedAttributes: async () => {
            throw new Error('disk full while copying xattrs')
          },
        },
      })

      await expect(files.write(root, 'protected.txt', 'after', null)).rejects.toThrow(
        /disk full while copying xattrs/,
      )
      expect(await readFile(filePath, 'utf8')).toBe('before')
      expect(await readXattrBytes(filePath, 'com.apple.metadata:_kMDItemUserTags')).toEqual(
        FINDER_RED_TAG_PLIST,
      )
      expect(await readXattrBytes(filePath, 'com.apple.ResourceFork')).toEqual(resourceFork)
      expect(await readdir(root)).toEqual(['protected.txt'])
    })
  },
)

describe('FilesService atomic batch copy, move, and rename validation (#7267)', () => {
  const canEnforcePosixPermissions =
    process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)

  it('pre-validates all copy sources before mutating disk when target is inside a later directory', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'left'))
    await writeFile(path.join(root, 'left/a.txt'), 'a')
    await mkdir(path.join(root, 'z/inside'), { recursive: true })
    await writeFile(path.join(root, 'z/inside/sub.txt'), 'sub')

    await rejectsWith(files.copy(root, ['left', 'z'], 'z/inside'), 'invalid_params')
    expect(await exists(path.join(root, 'z/inside/left'))).toBe(false)
    expect(await readdir(path.join(root, 'z/inside'))).toEqual(['sub.txt'])

    // Retrying the same invalid paste must still leave zero partial or duplicate copies.
    await rejectsWith(files.copy(root, ['left', 'z'], 'z/inside'), 'invalid_params')
    expect(await exists(path.join(root, 'z/inside/left'))).toBe(false)
    expect(await exists(path.join(root, 'z/inside/left copy'))).toBe(false)
    expect(await readdir(path.join(root, 'z/inside'))).toEqual(['sub.txt'])

    // Copying the same selection into an independent empty directory succeeds cleanly.
    await mkdir(path.join(root, 'dest'))
    expect(await files.copy(root, ['left', 'z'], 'dest')).toEqual(['dest/left', 'dest/z'])
    expect(await readFile(path.join(root, 'dest/left/a.txt'), 'utf8')).toBe('a')
    expect(await readFile(path.join(root, 'dest/z/inside/sub.txt'), 'utf8')).toBe('sub')
  })

  it('rejects batch copy atomically for symlink self-containment, missing paths, .git, and escaping symlinks', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, 'left'))
    await writeFile(path.join(root, 'left/a.txt'), 'a')
    await mkdir(path.join(root, 'z/inside'), { recursive: true })
    await mkdir(path.join(root, 'dest'))
    await mkdir(path.join(root, '.git'))
    await writeFile(path.join(root, '.git/HEAD'), 'ref: refs/heads/main\n')
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await symlink(path.join(root, 'z'), path.join(root, 'alias'))
    await symlink(outside, path.join(root, 'away'))

    await rejectsWith(files.copy(root, ['left', 'z'], 'alias/inside'), 'invalid_params')
    expect(await exists(path.join(root, 'z/inside/left'))).toBe(false)

    await rejectsWith(files.copy(root, ['left', 'missing'], 'dest'), 'not_found')
    await rejectsWith(files.copy(root, ['left', '.git/HEAD'], 'dest'), 'invalid_params')
    await rejectsWith(files.copy(root, ['left', '../outside'], 'dest'), 'invalid_params')
    await rejectsWith(files.copy(root, ['left', 'away/secret.txt'], 'dest'), 'invalid_params')
    await rejectsWith(files.copy(root, ['left', 'left/a.txt/child'], 'dest'), 'invalid_params')
    expect(await readdir(path.join(root, 'dest'))).toEqual([])
  })

  it.runIf(process.platform === 'darwin')(
    'rejects batch copy atomically across case-variant directory names on macOS',
    async () => {
      const { root, files } = await setup()
      await mkdir(path.join(root, 'left'))
      await writeFile(path.join(root, 'left/a.txt'), 'a')
      await mkdir(path.join(root, 'z/inside'), { recursive: true })

      // Verify the temp volume is case-insensitive before asserting case-variant detection.
      const caseInsensitive = await exists(path.join(root, 'Z'))
      if (!caseInsensitive) return

      await rejectsWith(files.copy(root, ['left', 'Z'], 'z/inside'), 'invalid_params')
      expect(await exists(path.join(root, 'z/inside/left'))).toBe(false)
    },
  )

  it('reserves unique names for duplicate basenames and copies dangling symlinks verbatim in a batch', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'a'))
    await mkdir(path.join(root, 'b'))
    await mkdir(path.join(root, 'dest'))
    await writeFile(path.join(root, 'a/same.txt'), 'one')
    await writeFile(path.join(root, 'b/same.txt'), 'two')
    await symlink('nowhere.txt', path.join(root, 'dangling'))

    expect(await files.copy(root, ['a/same.txt', 'b/same.txt', 'dangling'], 'dest')).toEqual([
      'dest/same.txt',
      'dest/same copy.txt',
      'dest/dangling',
    ])
    expect(await readFile(path.join(root, 'dest/same.txt'), 'utf8')).toBe('one')
    expect(await readFile(path.join(root, 'dest/same copy.txt'), 'utf8')).toBe('two')
    expect(await readlink(path.join(root, 'dest/dangling'))).toBe('nowhere.txt')
  })

  it.runIf(canEnforcePosixPermissions)(
    'pre-checks POSIX permissions and rolls back partial copies on mid-batch I/O failure',
    async () => {
      const { root, files } = await setup()
      await mkdir(path.join(root, 'left'))
      await writeFile(path.join(root, 'left/a.txt'), 'a')
      await writeFile(path.join(root, 'unreadable.txt'), 'secret')
      await mkdir(path.join(root, 'dest'))
      await mkdir(path.join(root, 'ro-dest'))
      await mkdir(path.join(root, 'ro-src'))
      await writeFile(path.join(root, 'ro-src/file.txt'), 'ro')
      await mkdir(path.join(root, 'nested/sub'), { recursive: true })
      await writeFile(path.join(root, 'nested/sub/blocked.txt'), 'blocked')

      await chmod(path.join(root, 'unreadable.txt'), 0o000)
      await chmod(path.join(root, 'ro-dest'), 0o555)
      await chmod(path.join(root, 'ro-src'), 0o555)
      await chmod(path.join(root, 'nested/sub/blocked.txt'), 0o000)
      try {
        await expect(files.copy(root, ['left', 'unreadable.txt'], 'dest')).rejects.toMatchObject({
          code: 'EACCES',
        })
        expect(await readdir(path.join(root, 'dest'))).toEqual([])

        await expect(files.copy(root, ['left'], 'ro-dest')).rejects.toMatchObject({
          code: 'EACCES',
        })

        // Mid-copy EACCES on nested/sub/blocked.txt must roll back copied read-only ro-src too.
        await expect(files.copy(root, ['ro-src', 'nested'], 'dest')).rejects.toMatchObject({
          code: 'EACCES',
        })
        expect(await readdir(path.join(root, 'dest'))).toEqual([])
      } finally {
        await chmod(path.join(root, 'unreadable.txt'), 0o644).catch(() => {})
        await chmod(path.join(root, 'ro-dest'), 0o755).catch(() => {})
        await chmod(path.join(root, 'ro-src'), 0o755).catch(() => {})
        await chmod(path.join(root, 'nested/sub/blocked.txt'), 0o644).catch(() => {})
      }
    },
  )

  it('pre-validates all batch move items atomically before renaming anything on disk', async () => {
    const { root, outside, files } = await setup()
    await mkdir(path.join(root, 'left'))
    await writeFile(path.join(root, 'left/a.txt'), 'a')
    await mkdir(path.join(root, 'z/inside'), { recursive: true })
    await writeFile(path.join(root, 'z/inside/sub.txt'), 'sub')
    await mkdir(path.join(root, 'dest'))
    await mkdir(path.join(root, 'dir1'))
    await mkdir(path.join(root, 'dir2'))
    await writeFile(path.join(root, 'dir1/dup.txt'), '1')
    await writeFile(path.join(root, 'dir2/dup.txt'), '2')
    await mkdir(path.join(root, '.git'))
    await symlink(path.join(root, 'z'), path.join(root, 'alias'))
    await symlink(outside, path.join(root, 'away'))

    // Direct and symlink self-containment reject with zero moves.
    await rejectsWith(files.move(root, ['left', 'z'], 'z/inside'), 'invalid_params')
    await rejectsWith(files.move(root, ['left', 'z'], 'alias/inside'), 'invalid_params')
    expect(await exists(path.join(root, 'left/a.txt'))).toBe(true)
    expect(await exists(path.join(root, 'z/inside/left'))).toBe(false)

    // Missing, .git, escaping symlink, duplicate basenames, and ancestor+descendant overlap fail atomically.
    await rejectsWith(files.move(root, ['left', 'missing'], 'dest'), 'not_found')
    await rejectsWith(files.move(root, ['left', '.git'], 'dest'), 'invalid_params')
    await rejectsWith(files.move(root, ['left', 'away/x'], 'dest'), 'invalid_params')
    await rejectsWith(files.move(root, ['dir1/dup.txt', 'dir2/dup.txt'], 'dest'), 'conflict')
    await rejectsWith(files.move(root, ['left', 'left/a.txt'], 'dest'), 'invalid_params')
    expect(await exists(path.join(root, 'left/a.txt'))).toBe(true)
    expect(await exists(path.join(root, 'dir1/dup.txt'))).toBe(true)
    expect(await readdir(path.join(root, 'dest'))).toEqual([])

    // Existing destination conflict on a later item leaves earlier items untouched.
    await writeFile(path.join(root, 'dest/z'), 'taken')
    await rejectsWith(files.move(root, ['left', 'z'], 'dest'), 'conflict')
    expect(await exists(path.join(root, 'left/a.txt'))).toBe(true)
    expect(await exists(path.join(root, 'dest/left'))).toBe(false)
    await unlink(path.join(root, 'dest/z'))

    // Moving an item already in dest is a no-op while other valid items move, links move as links.
    await writeFile(path.join(root, 'dest/stay.txt'), 'stay')
    await symlink('nowhere.txt', path.join(root, 'dangling'))
    expect(await files.move(root, ['dest/stay.txt', 'left', 'dangling'], 'dest')).toEqual([
      'dest/left',
      'dest/dangling',
    ])
    expect(await exists(path.join(root, 'left'))).toBe(false)
    expect(await readFile(path.join(root, 'dest/left/a.txt'), 'utf8')).toBe('a')
    expect(await readFile(path.join(root, 'dest/stay.txt'), 'utf8')).toBe('stay')
    expect(await readlink(path.join(root, 'dest/dangling'))).toBe('nowhere.txt')

    // Pure no-op batch returns an empty list without mutating anything.
    expect(await files.move(root, ['dest/stay.txt'], 'dest')).toEqual([])
  })

  it.runIf(canEnforcePosixPermissions)(
    'pre-checks POSIX permissions before mutating any item in batch move',
    async () => {
      const { root, files } = await setup()
      await mkdir(path.join(root, 'left'))
      await writeFile(path.join(root, 'left/a.txt'), 'a')
      await mkdir(path.join(root, 'ro-dir'))
      await mkdir(path.join(root, 'dest'))
      await chmod(path.join(root, 'ro-dir'), 0o555)
      try {
        await expect(files.move(root, ['left', 'ro-dir'], 'dest')).rejects.toMatchObject({
          code: 'EACCES',
        })
        expect(await exists(path.join(root, 'left/a.txt'))).toBe(true)
        expect(await readdir(path.join(root, 'dest'))).toEqual([])
      } finally {
        await chmod(path.join(root, 'ro-dir'), 0o755).catch(() => {})
      }
    },
  )

  it('rejects rename into a symlinked self-descendant before creating intermediate folders', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'z'))
    await symlink(path.join(root, 'z'), path.join(root, 'alias'))

    await rejectsWith(files.rename(root, 'z', 'alias/newsub/z'), 'invalid_params')
    expect(await exists(path.join(root, 'z/newsub'))).toBe(false)
  })
})

describe('FilesService search preview windowing (#7251)', () => {
  async function createSearchRepo(withGit: boolean, limits?: { matchChars?: number }) {
    const exec = withGit ? createExec(() => process.env).exec : noGit
    const base = await realpath(await tempFolder('kettu-files-search-'))
    const root = path.join(base, 'project')
    await mkdir(root)
    if (withGit) {
      const init = await exec('git', ['init', '-q'], { cwd: root, timeoutMs: 10_000 })
      expect(init.code).toBe(0)
    }
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits,
    })
    return { root, files }
  }

  for (const mode of ['git grep', 'non-git fallback'] as const) {
    const withGit = mode === 'git grep'

    it(`windows long lines around the first match in ${mode}`, async () => {
      const { root, files } = await createSearchRepo(withGit)
      const okLine = `${' '.repeat(294)}needle`
      await writeFile(path.join(root, 'lost.txt'), `${' '.repeat(300)}needle\n`)
      await writeFile(path.join(root, 'ok.txt'), `${okLine}\n`)
      await writeFile(path.join(root, 'prefix-end.txt'), `${'a'.repeat(320)}needle\n`)
      await writeFile(
        path.join(root, 'middle.txt'),
        `${'a'.repeat(300)}needle${'b'.repeat(300)}\r\n`,
      )
      await writeFile(path.join(root, 'start.txt'), `  const needle = ${'z'.repeat(350)}\n`)
      await writeFile(path.join(root, 'cased.txt'), `${' '.repeat(310)}NeEdLeTail\n`)
      await writeFile(
        path.join(root, 'emoji.txt'),
        `x${'😀'.repeat(160)}🚀needle🚀${'🎉'.repeat(160)}\n`,
      )

      const result = await files.search(root, 'NEEDLE')
      const byPath = new Map(result.matches.map((m) => [m.path, m]))

      expect(byPath.get('lost.txt')).toEqual({ path: 'lost.txt', line: 1, text: '…needle' })
      expect(byPath.get('lost.txt')!.text.trim()).toBe('…needle')
      expect(byPath.get('ok.txt')).toEqual({ path: 'ok.txt', line: 1, text: okLine })

      expect(byPath.get('prefix-end.txt')?.text).toBe(`…${'a'.repeat(24)}needle`)

      const middle = byPath.get('middle.txt')?.text
      expect(middle).toBe(`…${'a'.repeat(24)}needle${'b'.repeat(268)}…`)
      expect(middle).toHaveLength(FILE_MATCH_CHARS)
      expect(middle).not.toContain('\r')

      const start = byPath.get('start.txt')?.text
      expect(start?.startsWith('  const needle = ')).toBe(true)
      expect(start?.endsWith('…')).toBe(true)
      expect(start).toHaveLength(FILE_MATCH_CHARS)

      expect(byPath.get('cased.txt')?.text).toBe('…NeEdLeTail')

      const emoji = byPath.get('emoji.txt')?.text
      expect(emoji).toBeDefined()
      expect(emoji!.length).toBeLessThanOrEqual(FILE_MATCH_CHARS)
      expect(emoji!.isWellFormed()).toBe(true)
      expect(emoji!.toLowerCase()).toContain('needle')
      expect(emoji!.startsWith('…')).toBe(true)
      expect(emoji!.endsWith('…')).toBe(true)
    })

    it(`matches literal regex metacharacters and multi-byte text on long lines in ${mode}`, async () => {
      const { root, files } = await createSearchRepo(withGit, { matchChars: 40 })
      await writeFile(
        path.join(root, 'regex.txt'),
        `${'p'.repeat(60)}foo.*bar[0]+(x)${'q'.repeat(60)}\n`,
      )
      await writeFile(
        path.join(root, 'cjk.txt'),
        `${'中文前缀'.repeat(20)}关键词${'后续文本'.repeat(20)}\n`,
      )

      const regexResult = await files.search(root, 'foo.*bar[0]+(x)')
      expect(regexResult.matches).toHaveLength(1)
      const regexText = regexResult.matches[0]!.text
      expect(regexText.length).toBeLessThanOrEqual(40)
      expect(regexText).toContain('foo.*bar[0]+(x)')
      expect(regexText.startsWith('…')).toBe(true)
      expect(regexText.endsWith('…')).toBe(true)

      const cjkResult = await files.search(root, '关键词')
      expect(cjkResult.matches).toHaveLength(1)
      const cjkText = cjkResult.matches[0]!.text
      expect(cjkText.length).toBeLessThanOrEqual(40)
      expect(cjkText).toContain('关键词')
      expect(cjkText.startsWith('…')).toBe(true)
      expect(cjkText.endsWith('…')).toBe(true)
    })
  }

  it('windows matches on truncated git grep max-buffer output', async () => {
    const root = await realpath(await tempFolder('kettu-files-grep-buf-'))
    const fakeGit: Exec = async () => ({
      code: null,
      stdout: `long.txt\x001\x00${' '.repeat(320)}needle\n`,
      stderr: '',
      failure: 'max-buffer',
      message: 'stdout maxBuffer length exceeded',
    })
    const files = new FilesService({
      exec: fakeGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })

    const result = await files.search(root, 'needle')
    expect(result).toEqual({
      matches: [{ path: 'long.txt', line: 1, text: '…needle' }],
      truncated: true,
    })
  })
})

describe('FilesService non-git content search size limits (#7250)', () => {
  async function createSearchWorkspace(withGit: boolean, limits?: Partial<FilesLimits>) {
    const exec = withGit ? createExec(() => process.env).exec : noGit
    const base = await realpath(await tempFolder('kettu-files-scan-limit-'))
    const root = path.join(base, 'project')
    await mkdir(root)
    if (withGit) {
      const init = await exec('git', ['init', '-q'], { cwd: root, timeoutMs: 10_000 })
      expect(init.code).toBe(0)
    }
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits,
    })
    return { root, files }
  }

  function paddedHtml(firstLine: string, totalBytes: number): string {
    const head = `${firstLine}\n`
    const pad = totalBytes - Buffer.byteLength(head, 'utf8')
    expect(pad).toBeGreaterThanOrEqual(0)
    return `${head}${' '.repeat(pad)}`
  }

  it('matches editable 1,048,577-byte HTML files in non-git folders just like git grep', async () => {
    const nonGit = await createSearchWorkspace(false)
    const gitRepo = await createSearchWorkspace(true)

    const exact1MiB = paddedHtml('<p>marker</p>', FILE_READ_LIMIT)
    const over1MiB = paddedHtml('<p>marker</p>', FILE_READ_LIMIT + 1)
    expect(Buffer.byteLength(exact1MiB, 'utf8')).toBe(1_048_576)
    expect(Buffer.byteLength(over1MiB, 'utf8')).toBe(1_048_577)

    await writeFile(path.join(nonGit.root, 'site.html'), exact1MiB)
    expect(await nonGit.files.search(nonGit.root, 'marker')).toEqual({
      matches: [{ path: 'site.html', line: 1, text: '<p>marker</p>' }],
      truncated: false,
    })

    await writeFile(path.join(nonGit.root, 'site.html'), over1MiB)
    await writeFile(path.join(gitRepo.root, 'site.html'), over1MiB)

    const readBack = await nonGit.files.read(nonGit.root, 'site.html')
    expect(readBack.kind).toBe('text')
    if (readBack.kind === 'text') {
      expect(readBack.editable).toBe(true)
      expect(readBack.size).toBe(1_048_577)
      expect(readBack.text.startsWith('<p>marker</p>\n')).toBe(true)
    }

    const nonGitResult = await nonGit.files.search(nonGit.root, 'marker')
    const gitResult = await gitRepo.files.search(gitRepo.root, 'marker')
    expect(nonGitResult).toEqual({
      matches: [{ path: 'site.html', line: 1, text: '<p>marker</p>' }],
      truncated: false,
    })
    expect(nonGitResult).toEqual(gitResult)
  })

  it('matches uppercase .HTM and exact HTML_PREVIEW_LIMIT HTML files in non-git folders', async () => {
    const { root, files } = await createSearchWorkspace(false)
    await writeFile(
      path.join(root, 'PAGE.HTM'),
      paddedHtml('<p>marker-htm</p>', FILE_READ_LIMIT + 1),
    )
    await writeFile(
      path.join(root, 'upper.html'),
      paddedHtml('<p>marker-max</p>', HTML_PREVIEW_LIMIT),
    )

    expect(await files.search(root, 'marker-htm')).toEqual({
      matches: [{ path: 'PAGE.HTM', line: 1, text: '<p>marker-htm</p>' }],
      truncated: false,
    })
    expect(await files.search(root, 'marker-max')).toEqual({
      matches: [{ path: 'upper.html', line: 1, text: '<p>marker-max</p>' }],
      truncated: false,
    })
  })

  it('sets truncated when non-git search skips genuinely oversized text or HTML files', async () => {
    const { root: plainRoot, files: plainFiles } = await createSearchWorkspace(false)
    await writeFile(
      path.join(plainRoot, 'notes.txt'),
      paddedHtml('marker in oversized text', FILE_READ_LIMIT + 1),
    )
    await writeFile(
      path.join(plainRoot, 'backup.html.bak'),
      paddedHtml('marker in backup', FILE_READ_LIMIT + 1),
    )
    expect(await plainFiles.search(plainRoot, 'marker')).toEqual({
      matches: [],
      truncated: true,
    })

    const { root: htmlRoot, files: htmlFiles } = await createSearchWorkspace(false)
    await writeFile(
      path.join(htmlRoot, 'oversize.html'),
      paddedHtml('<p>marker-over</p>', HTML_PREVIEW_LIMIT + 1),
    )
    expect(await htmlFiles.search(htmlRoot, 'marker-over')).toEqual({
      matches: [],
      truncated: true,
    })

    // Still returns matches from smaller sibling files while signaling truncation.
    await writeFile(path.join(htmlRoot, 'small.txt'), 'marker-over in sibling\n')
    expect(await htmlFiles.search(htmlRoot, 'marker-over')).toEqual({
      matches: [{ path: 'small.txt', line: 1, text: 'marker-over in sibling' }],
      truncated: true,
    })
  })

  it('does not falsely set truncated when skipping oversized binary files', async () => {
    const { root, files } = await createSearchWorkspace(false)
    const oversizedPng = Buffer.alloc(FILE_READ_LIMIT + 1, 0x41)
    oversizedPng[8] = 0
    const oversizedBinaryHtml = Buffer.alloc(HTML_PREVIEW_LIMIT + 1, 0x42)
    oversizedBinaryHtml[100] = 0
    const midBinary = Buffer.alloc(16_384, 0x43)
    midBinary[4] = 0

    await writeFile(path.join(root, 'photo.png'), oversizedPng)
    await writeFile(path.join(root, 'blob.html'), oversizedBinaryHtml)
    await writeFile(path.join(root, 'icon.bin'), midBinary)
    await writeFile(path.join(root, 'readme.txt'), 'plain content without query\n')

    expect(await files.search(root, 'absent-marker')).toEqual({
      matches: [],
      truncated: false,
    })
  })

  it('enforces custom read, htmlRead, and total scanBytes budgets deterministically', async () => {
    const { root: capRoot, files: capFiles } = await createSearchWorkspace(false, {
      read: 100,
      htmlRead: 500,
    })
    await writeFile(path.join(capRoot, 'page.html'), paddedHtml('<p>hit</p>', 300))
    await writeFile(path.join(capRoot, 'plain.txt'), paddedHtml('hit', 101))
    expect(await capFiles.search(capRoot, 'hit')).toEqual({
      matches: [{ path: 'page.html', line: 1, text: '<p>hit</p>' }],
      truncated: true,
    })

    const { root: budgetRoot, files: budgetFiles } = await createSearchWorkspace(false, {
      scanBytes: 120,
    })
    await writeFile(path.join(budgetRoot, 'a.html'), paddedHtml('<p>other</p>', 80))
    await writeFile(path.join(budgetRoot, 'b.html'), paddedHtml('<p>target</p>', 80))
    await writeFile(path.join(budgetRoot, 'c.txt'), paddedHtml('target', 30))
    expect(await budgetFiles.search(budgetRoot, 'target')).toEqual({
      matches: [{ path: 'c.txt', line: 1, text: 'target' }],
      truncated: true,
    })
    expect(await budgetFiles.search(budgetRoot, 'missing-everywhere')).toEqual({
      matches: [],
      truncated: true,
    })

    // Exhausting scanBytes exactly followed only by a binary file does not falsely flag truncation.
    const { root: exactRoot, files: exactFiles } = await createSearchWorkspace(false, {
      scanBytes: 64,
    })
    await writeFile(path.join(exactRoot, 'a.txt'), paddedHtml('alpha', 64))
    const tailBin = Buffer.alloc(64, 0x61)
    tailBin[0] = 0
    await writeFile(path.join(exactRoot, 'z.bin'), tailBin)
    expect(await exactFiles.search(exactRoot, 'absent')).toEqual({
      matches: [],
      truncated: false,
    })
  })
})

describe('FilesService binary and too-large version conflict handling (#7247)', () => {
  it('versions binary files on read and enforces optimistic conflict checks on write', async () => {
    const { root, files } = await setup()
    const target = path.join(root, 'sample.txt')
    await writeFile(target, 'A')

    const initial = await files.read(root, 'sample.txt', true)
    expect(initial.kind).toBe('text')
    if (initial.kind !== 'text') return

    // External overwrite turns the file into binary containing NUL bytes.
    const bin1 = Buffer.from([0x41, 0x00, 0x42, 0x00])
    await writeFile(target, bin1)

    const binaryRead = await files.read(root, 'sample.txt', true)
    expect(binaryRead).toEqual({
      kind: 'binary',
      path: 'sample.txt',
      size: 4,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    if (binaryRead.kind !== 'binary') return
    expect(binaryRead.version).not.toBe(initial.version)

    // Writing against the stale text version still fails with conflict.
    await rejectsWith(files.write(root, 'sample.txt', 'B', initial.version), 'conflict')
    expect(await readFile(target)).toEqual(bin1)

    // Writing against the binary read's version succeeds once.
    const written = await files.write(root, 'sample.txt', 'B', binaryRead.version)
    expect(written.size).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('B')

    // Another external binary modification after reading still triggers conflict.
    await writeFile(target, bin1)
    const beforeSecondEdit = await files.read(root, 'sample.txt', true)
    expect(beforeSecondEdit.kind).toBe('binary')
    if (beforeSecondEdit.kind !== 'binary') return

    const bin2 = Buffer.from([0x41, 0x00, 0x42, 0x01])
    await writeFile(target, bin2)
    await rejectsWith(files.write(root, 'sample.txt', 'B', beforeSecondEdit.version), 'conflict')
    expect(await readFile(target)).toEqual(bin2)
  })

  it('versions oversized files on read without loading full content and rejects subsequent changes', async () => {
    const { root, files } = await setup()
    const target = path.join(root, 'sample.txt')
    await writeFile(target, 'A')

    const initial = await files.read(root, 'sample.txt', true)
    expect(initial.kind).toBe('text')
    if (initial.kind !== 'text') return

    // External overwrite exceeds the 1 MiB text read limit by 1 byte.
    const largeA = Buffer.alloc(FILE_READ_LIMIT + 1, 0x41)
    await writeFile(target, largeA)

    const largeRead = await files.read(root, 'sample.txt', true)
    expect(largeRead).toEqual({
      kind: 'too-large',
      path: 'sample.txt',
      size: FILE_READ_LIMIT + 1,
      limit: FILE_READ_LIMIT,
      version: expect.stringMatching(/^stat:[0-9a-f]{64}$/),
    })
    if (largeRead.kind !== 'too-large') return

    // Stale text version is rejected with conflict.
    await rejectsWith(files.write(root, 'sample.txt', 'B', initial.version), 'conflict')
    expect((await stat(target)).size).toBe(FILE_READ_LIMIT + 1)

    // Matching the oversize version allows keeping user edits once.
    const written = await files.write(root, 'sample.txt', 'B', largeRead.version)
    expect(written.size).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('B')

    // An external rewrite to another oversized payload (same size) after read is rejected.
    await writeFile(target, largeA)
    const snap1 = await files.read(root, 'sample.txt', true)
    expect(snap1.kind).toBe('too-large')
    if (snap1.kind !== 'too-large') return

    const largeC = Buffer.alloc(FILE_READ_LIMIT + 1, 0x43)
    await writeFile(target, largeC)
    await rejectsWith(files.write(root, 'sample.txt', 'B', snap1.version), 'conflict')
    expect((await readFile(target)).subarray(0, 4).toString('utf8')).toBe('CCCC')

    // Shrinking back below the limit after capturing an oversize version also conflicts.
    const snap2 = await files.read(root, 'sample.txt', true)
    expect(snap2.kind).toBe('too-large')
    if (snap2.kind !== 'too-large') return

    await writeFile(target, 'C')
    await rejectsWith(files.write(root, 'sample.txt', 'B', snap2.version), 'conflict')
    expect(await readFile(target, 'utf8')).toBe('C')
  })

  it('serializes concurrent file write and parent directory rename without leaving temp files (#7086)', async () => {
    const base = await realpath(await tempFolder('kettu-files-'))
    const root = path.join(base, 'project')
    await mkdir(path.join(root, 'parent'), { recursive: true })
    await writeFile(path.join(root, 'parent/notes.txt'), 'old')

    let enteredWrite!: () => void
    const writeEntered = new Promise<void>((resolve) => {
      enteredWrite = resolve
    })
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })

    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'darwin' ? 'darwin' : 'linux',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      chmodHandle: async (handle, mode) => {
        enteredWrite()
        await writeGate
        if (process.platform !== 'win32') await handle.chmod(mode)
      },
    })

    const initial = await files.read(root, 'parent/notes.txt', true)
    expect(initial.kind).toBe('text')
    if (initial.kind !== 'text') return

    const writePromise = files.write(root, 'parent/notes.txt', 'new', initial.version)
    await writeEntered

    let renameDone = false
    const renamePromise = files.rename(root, 'parent', 'moved').then(() => {
      renameDone = true
    })

    // Parent rename waits for the in-flight descendant write instead of racing its temp file.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(renameDone).toBe(false)
    expect(await exists(path.join(root, 'parent'))).toBe(true)
    expect(await exists(path.join(root, 'moved'))).toBe(false)

    releaseWrite()
    const [written] = await Promise.all([writePromise, renamePromise])
    expect(written.size).toBe(3)
    expect(await exists(path.join(root, 'parent'))).toBe(false)
    expect(await readFile(path.join(root, 'moved/notes.txt'), 'utf8')).toBe('new')
    expect(await readdir(path.join(root, 'moved'))).toEqual(['notes.txt'])
  })

  it('reports is_directory on both read and write when a file is replaced by a same-name directory (#7081)', async () => {
    const { root, files } = await setup()
    const target = path.join(root, 'config')
    await writeFile(target, 'port=8080')

    const initial = await files.read(root, 'config', true)
    expect(initial.kind).toBe('text')
    if (initial.kind !== 'text') return

    await rm(target)
    await mkdir(target)

    await expect(files.read(root, 'config', true)).rejects.toSatisfy(
      (err: unknown) =>
        (err as { code?: string })?.code === 'invalid_params' && isDirectoryReadError(err),
    )
    await expect(files.write(root, 'config', 'port=9090', initial.version)).rejects.toSatisfy(
      (err: unknown) =>
        (err as { code?: string })?.code === 'invalid_params' && isDirectoryReadError(err),
    )
  })
})

describe('FilesService truncated listings and partialFolders (#6748)', () => {
  async function write(root: string, relative: string) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true })
    await writeFile(path.join(root, relative), '')
  }

  it('reports partialFolders past FILE_LIST_LIMIT (50,000) in git repos without touching non-truncated siblings', async () => {
    const stageLines: string[] = [
      '100644 deadbeef 0\tREADME.md',
      '100644 deadbeef 0\tsrc/index.ts',
      '100644 deadbeef 0\tpackages/app/package.json',
      '100644 deadbeef 0\tpackages/app/src/main.ts',
      '100644 deadbeef 0\tpackages/app/src/components/Button.tsx',
      '100644 deadbeef 0\tpackages/app/zeta/deep/file.ts',
    ]
    for (let i = 0; i < FILE_LIST_LIMIT + 5; i++) {
      stageLines.push(
        `100644 deadbeef 0\tpackages/app/data/item-${String(i).padStart(5, '0')}.json`,
      )
    }
    const stageOutput = `${stageLines.join('\0')}\0`

    const fakeGit: Exec = async (_cmd, args) => {
      if (args.includes('--stage')) {
        return { code: 0, stdout: stageOutput, stderr: '', failure: null, message: '' }
      }
      return { code: 0, stdout: '', stderr: '', failure: null, message: '' }
    }

    const { root } = await setup(fakeGit)
    const files = new FilesService({
      exec: fakeGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(FILE_LIST_LIMIT)
    expect(listed.paths).toContain('README.md')
    expect(listed.paths).toContain('src/index.ts')
    expect(listed.paths).toContain('packages/app/package.json')
    expect(listed.partialFolders).toEqual([
      'packages/app/data',
      'packages/app/src',
      'packages/app/zeta',
    ])
  })

  it('returns partialFolders for truncated git repos and loads omitted subtrees on demand via listFolder', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 12 },
    })
    const { root, outside } = base
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeoutMs: 10_000 })
    expect((await git('init', '-q')).code).toBe(0)

    await writeFile(path.join(root, '.gitignore'), 'dist/\n')
    await write(root, 'dist/bundle.js')
    await write(root, 'src/index.ts')
    await write(root, 'packages/app/package.json')
    for (let i = 0; i < 20; i++) {
      await write(root, `packages/app/data/row-${String(i).padStart(2, '0')}.json`)
    }
    await write(root, 'packages/app/src/main.ts')
    await write(root, 'packages/app/src/nested/leaf.ts')
    await write(root, 'packages/app/zeta/final.ts')
    await symlink(outside, path.join(root, 'packages/app/zeta/escape'))

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(12)
    expect(listed.paths).toContain('.gitignore')
    expect(listed.paths).toContain('src/index.ts')
    expect(listed.paths).toContain('packages/app/package.json')
    expect(listed.partialFolders).toEqual([
      'packages/app/data',
      'packages/app/src',
      'packages/app/zeta',
    ])

    // On-demand expansion reveals dropped files up to the per-folder list cap while preserving symlink containment.
    const dataChildren = await files.listFolder(root, 'packages/app/data')
    expect(dataChildren.files).toHaveLength(12)
    expect(dataChildren.files).toContain('packages/app/data/row-11.json')
    expect(dataChildren.truncated).toBe(true)

    const srcChildren = await files.listFolder(root, 'packages/app/src')
    expect(srcChildren).toEqual({
      files: ['packages/app/src/main.ts'],
      folders: ['packages/app/src/nested'],
      truncated: false,
    })
    expect(await files.listFolder(root, 'packages/app/src/nested')).toEqual({
      files: ['packages/app/src/nested/leaf.ts'],
      folders: [],
      truncated: false,
    })

    const zetaChildren = await files.listFolder(root, 'packages/app/zeta')
    expect(zetaChildren).toEqual({
      files: ['packages/app/zeta/final.ts'],
      folders: [],
      externalSymlinks: ['packages/app/zeta/escape'],
      truncated: false,
    })
    await rejectsWith(files.listFolder(root, 'packages/app/zeta/escape'), 'invalid_params')

    // Excluding the oversized data folder in .gitignore clears truncation and partialFolders.
    await writeFile(path.join(root, '.gitignore'), 'dist/\npackages/app/data/\n')
    const afterIgnore = await files.list(root)
    expect(afterIgnore.truncated).toBe(false)
    expect(afterIgnore.partialFolders).toBeUndefined()
    expect(afterIgnore.ignoredFolders).toEqual(['dist', 'packages/app/data'])
    expect(afterIgnore.paths).toContain('packages/app/src/nested/leaf.ts')
    expect(afterIgnore.paths).toContain('packages/app/zeta/final.ts')
  })

  it('returns partialFolders for truncated non-git walks, skipped siblings, and external symlinks', async () => {
    const base = await setup()
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 10 },
    })
    const { root, outside } = base

    await write(root, 'src/app.ts')
    for (let i = 0; i < 20; i++) {
      await write(root, `data/sub1/f-${String(i).padStart(2, '0')}.json`)
    }
    await write(root, 'data/sub2/hidden-by-cap.json')
    await write(root, 'data/sub3/deep/also-hidden.json')
    await symlink(outside, path.join(root, 'data/sub2/outside-link'))

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toContain('src/app.ts')
    expect(listed.partialFolders).toEqual(['data/sub1', 'data/sub2', 'data/sub3'])

    // Expanding skipped siblings via listFolder loads their contents and isolates external symlinks.
    const sub2 = await files.listFolder(root, 'data/sub2')
    expect(sub2).toEqual({
      files: ['data/sub2/hidden-by-cap.json'],
      folders: [],
      externalSymlinks: ['data/sub2/outside-link'],
      truncated: false,
    })
    await rejectsWith(files.listFolder(root, 'data/sub2/outside-link'), 'invalid_params')

    const sub3 = await files.listFolder(root, 'data/sub3')
    expect(sub3).toEqual({
      files: [],
      folders: ['data/sub3/deep'],
      truncated: false,
    })
    expect(await files.listFolder(root, 'data/sub3/deep')).toEqual({
      files: ['data/sub3/deep/also-hidden.json'],
      folders: [],
      truncated: false,
    })
  })

  it('records unvisited deeper folders in partialFolders when BFS stops on activeCount > limit', async () => {
    const base = await setup()
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 8 },
    })
    const { root } = base

    // Three branches each below currentCap (9), so none overflows individually, but together their
    // depth-1 activeCount (12) exceeds limit (8) and stops BFS before visiting depth-2 folders.
    for (const branch of ['a', 'b', 'c']) {
      for (let i = 0; i < 4; i++) await write(root, `${branch}/f${i}.txt`)
    }
    await write(root, 'd/sub/deep.txt')

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.paths).toHaveLength(8)
    expect(listed.partialFolders).toEqual(['a', 'b', 'c', 'd'])

    expect(await files.listFolder(root, 'd')).toEqual({
      files: [],
      folders: ['d/sub'],
      truncated: false,
    })
    expect(await files.listFolder(root, 'd/sub')).toEqual({
      files: ['d/sub/deep.txt'],
      folders: [],
      truncated: false,
    })
  })

  it('propagates root-truncated nested repositories into parent partialFolders and omits empty-string root', async () => {
    const exec = createExec(() => process.env).exec
    const base = await setup(exec)
    const files = new FilesService({
      exec,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 6 },
    })
    const { root } = base

    // Direct root files alone exceed the limit: root '' is never put in partialFolders.
    for (let i = 0; i < 10; i++) await write(root, `root-${String(i).padStart(2, '0')}.txt`)
    const subRepo = path.join(root, 'child-repo')
    await mkdir(subRepo, { recursive: true })
    expect((await exec('git', ['init', '-q'], { cwd: subRepo, timeoutMs: 10_000 })).code).toBe(0)
    for (let i = 0; i < 10; i++) await write(subRepo, `top-${String(i).padStart(2, '0')}.ts`)

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.partialFolders).toEqual(['child-repo'])
    expect(listed.partialFolders?.includes('')).toBe(false)
  })

  it('collapses deepest partialFolders into their parent to stay within limits.folders', async () => {
    const base = await setup()
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      limits: { list: 5, folders: 3 },
    })
    const { root } = base

    await write(root, 'keep/ok.ts')
    for (let i = 0; i < 6; i++) {
      await write(root, `bulk/d${i}/a.txt`)
      await write(root, `bulk/d${i}/b.txt`)
    }

    const listed = await files.list(root)
    expect(listed.truncated).toBe(true)
    expect(listed.partialFolders).toBeDefined()
    expect(listed.partialFolders!.length).toBeLessThanOrEqual(3)
    expect(listed.partialFolders).toEqual(['bulk'])
  })
})

describe('FilesService move rollback, long-name copy, and long-name atomic write (#7268, #7269, #7239)', () => {
  it('detects Windows case-insensitive self-containment before creating directories (#7268)', () => {
    expect(isDirectoryRenameIntoItself('folder', 'Folder/new/deep', 'win32')).toBe(true)
    expect(isDirectoryRenameIntoItself('a/folder', 'A/Folder/new/deep', 'win32')).toBe(true)
    expect(isDirectoryRenameIntoItself('folder', 'folder/new/deep', 'linux')).toBe(true)
    expect(isDirectoryRenameIntoItself('folder', 'folder/new/deep', 'darwin')).toBe(true)

    // Case-only rename in the same parent and sibling prefix collisions stay allowed.
    expect(isDirectoryRenameIntoItself('folder', 'Folder', 'win32')).toBe(false)
    expect(isDirectoryRenameIntoItself('a/folder', 'A/Folder', 'win32')).toBe(false)
    expect(isDirectoryRenameIntoItself('folder', 'folder2/new/deep', 'win32')).toBe(false)
    expect(isDirectoryRenameIntoItself('folder', 'Folder/new/deep', 'linux')).toBe(false)
  })

  it('rejects folder rename into a case-variant descendant without leaving empty subdirectories (#7268)', async () => {
    const { root, files } = await setup()
    await mkdir(path.join(root, 'folder'))
    await writeFile(path.join(root, 'folder/keep.txt'), 'keep')
    await mkdir(path.join(root, 'plain'))
    await writeFile(path.join(root, 'plain/keep.txt'), 'keep')

    await rejectsWith(files.rename(root, 'plain', 'plain/new/deep'), 'invalid_params')
    expect(await exists(path.join(root, 'plain/new'))).toBe(false)

    // On case-insensitive filesystems (Windows NTFS, default macOS APFS), Folder resolves to folder.
    const caseInsensitive = await lstat(path.join(root, 'Folder')).then(
      () => true,
      () => false,
    )
    if (caseInsensitive) {
      await rejectsWith(files.rename(root, 'folder', 'Folder/new/deep'), 'invalid_params')
      expect(await readdir(path.join(root, 'folder'))).toEqual(['keep.txt'])
      expect(await exists(path.join(root, 'folder/new'))).toBe(false)
    }

    // Control: renaming into an independent nested target succeeds cleanly.
    await files.rename(root, 'folder', 'target/new/deep')
    expect(await exists(path.join(root, 'folder'))).toBe(false)
    expect(await readFile(path.join(root, 'target/new/deep/keep.txt'), 'utf8')).toBe('keep')
  })

  it('rolls back newly created parent directories when rename fails with EPERM/EBUSY (#7268)', async () => {
    const base = await realpath(await tempFolder('kettu-files-rollback-'))
    const root = path.join(base, 'project')
    await mkdir(root)
    await mkdir(path.join(root, 'folder'))
    await writeFile(path.join(root, 'folder/keep.txt'), 'keep')
    await mkdir(path.join(root, 'existing'))

    let failCode: 'EPERM' | 'EBUSY' = 'EPERM'
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
      renameEntry: async () => {
        const err = Object.assign(new Error(`${failCode}: operation not permitted`), {
          code: failCode,
        })
        throw err
      },
    })

    await expect(files.rename(root, 'folder', 'fresh/nested/deep')).rejects.toMatchObject({
      code: 'EPERM',
    })
    expect(await exists(path.join(root, 'fresh'))).toBe(false)
    expect(await readFile(path.join(root, 'folder/keep.txt'), 'utf8')).toBe('keep')

    // Pre-existing ancestor directories stay intact while only newly created subdirectories roll back.
    failCode = 'EBUSY'
    await expect(files.rename(root, 'folder', 'existing/newsub/deep')).rejects.toMatchObject({
      code: 'EBUSY',
    })
    expect(await exists(path.join(root, 'existing'))).toBe(true)
    expect(await exists(path.join(root, 'existing/newsub'))).toBe(false)
    expect(await readFile(path.join(root, 'folder/keep.txt'), 'utf8')).toBe('keep')

    // Mid-creation failure (creating a folder under a file) rolls back earlier newly created parents.
    await writeFile(path.join(root, 'existing/blocker'), 'file')
    await rejectsWith(files.create(root, 'existing/blocker/sub/file.txt', 'file'), 'invalid_params')
    expect(await readFile(path.join(root, 'existing/blocker'), 'utf8')).toBe('file')
  })

  it('copies 251-char and multi-byte long filenames in the same folder by clamping the stem (#7269)', async () => {
    const { root, files } = await setup()
    const name251 = `${'a'.repeat(247)}.txt`
    const name250 = `${'b'.repeat(246)}.txt`
    const emptyDir = 'empty-dest'
    await mkdir(path.join(root, emptyDir))
    await writeFile(path.join(root, name251), 'long-251', 'utf8')
    await writeFile(path.join(root, name250), 'long-250', 'utf8')

    // Copying into an empty directory keeps the full 251-char filename unchanged.
    expect(await files.copy(root, [name251], emptyDir)).toEqual([`${emptyDir}/${name251}`])
    expect(await readFile(path.join(root, emptyDir, name251), 'utf8')).toBe('long-251')

    // Copying 251-char file into the same directory clamps stem to keep total <= 255 with .txt.
    const firstCopy = await files.copy(root, [name251], '')
    expect(firstCopy).toEqual([`${'a'.repeat(246)} copy.txt`])
    expect(firstCopy[0]!.length).toBe(255)
    expect(await readFile(path.join(root, firstCopy[0]!), 'utf8')).toBe('long-251')
    expect(await readFile(path.join(root, name251), 'utf8')).toBe('long-251')

    // A second copy increments the counter and clamps further to stay <= 255.
    const secondCopy = await files.copy(root, [name251], '')
    expect(secondCopy).toEqual([`${'a'.repeat(244)} copy 2.txt`])
    expect(secondCopy[0]!.length).toBe(255)
    expect(await readFile(path.join(root, secondCopy[0]!), 'utf8')).toBe('long-251')

    // Control: 250-char file still produces the exact 255-char copy without losing stem chars.
    expect(await files.copy(root, [name250], '')).toEqual([`${'b'.repeat(246)} copy.txt`])

    // Two distinct 251-char files sharing the same truncated 246-char prefix get distinct copies in one batch.
    const twin1 = `${'c'.repeat(246)}1.txt`
    const twin2 = `${'c'.repeat(246)}2.txt`
    await writeFile(path.join(root, twin1), 'one', 'utf8')
    await writeFile(path.join(root, twin2), 'two', 'utf8')
    const twinCopies = await files.copy(root, [twin1, twin2], '')
    expect(twinCopies).toEqual([`${'c'.repeat(246)} copy.txt`, `${'c'.repeat(244)} copy 2.txt`])
    expect(await readFile(path.join(root, twinCopies[0]!), 'utf8')).toBe('one')
    expect(await readFile(path.join(root, twinCopies[1]!), 'utf8')).toBe('two')

    // Multi-byte UTF-8 filename near 255 bytes copies cleanly on POSIX without splitting characters.
    if (process.platform !== 'win32') {
      const cjkName = `${'\u4f60'.repeat(83)}.txt`
      await writeFile(path.join(root, cjkName), 'cjk', 'utf8')
      const cjkCopy = await files.copy(root, [cjkName], '')
      expect(cjkCopy).toEqual([`${'\u4f60'.repeat(82)} copy.txt`])
      expect(Buffer.byteLength(cjkCopy[0]!, 'utf8')).toBe(255)
      expect(await readFile(path.join(root, cjkCopy[0]!), 'utf8')).toBe('cjk')
    }

    // When extension alone leaves no room for a stem + copy suffix, reject clearly instead of ENOENT.
    const giantExt = `a.${'x'.repeat(253)}`
    await writeFile(path.join(root, giantExt), 'giant-ext', 'utf8')
    await rejectsWith(files.copy(root, [giantExt], ''), 'invalid_params')
    expect(await readFile(path.join(root, giantExt), 'utf8')).toBe('giant-ext')
  })

  it('uses a fixed-length sibling temp filename and atomically saves 236-255 char filenames (#7239)', async () => {
    const winTemp = atomicWriteTempPathFor(`C:\\proj\\${'f'.repeat(232)}.txt`, 'win32')
    expect(path.win32.dirname(winTemp)).toBe('C:\\proj')
    expect(path.win32.basename(winTemp)).toMatch(/^\.kettu-[0-9a-f]{16}\.kettu-tmp$/)
    expect(path.win32.basename(winTemp).length).toBe(33)

    const posixTemp = atomicWriteTempPathFor(`/proj/${'f'.repeat(251)}.txt`, 'linux')
    expect(path.posix.dirname(posixTemp)).toBe('/proj')
    expect(path.posix.basename(posixTemp)).toMatch(/^\.kettu-[0-9a-f]{16}\.kettu-tmp$/)
    expect(path.posix.basename(posixTemp).length).toBe(33)

    const { root, files } = await setup()
    const lengths = [235, 236, 237, 250, 255]
    for (const totalLen of lengths) {
      const fileName = `${'f'.repeat(totalLen - 4)}.txt`
      expect(fileName).toHaveLength(totalLen)
      await writeFile(path.join(root, fileName), 'OLD', 'utf8')

      const read = await files.read(root, fileName)
      expect(read.kind).toBe('text')
      if (read.kind !== 'text') continue
      expect(read.text).toBe('OLD')

      const written = await files.write(root, fileName, 'NEW', read.version)
      expect(written.size).toBe(3)
      expect(await readFile(path.join(root, fileName), 'utf8')).toBe('NEW')
    }

    const entries = await readdir(root)
    expect(entries.some((name) => name.includes('.kettu-tmp'))).toBe(false)
  })

  it('maps ENAMETOOLONG on create and rename to invalid_params with reason name_too_long and no raw path (#11269)', async () => {
    const { root, files } = await setup()
    await writeFile(path.join(root, 'short.txt'), 'hello', 'utf8')
    const tooLongFile = `${'x'.repeat(300)}.txt`
    const tooLongDir = 'd'.repeat(300)

    const assertNameTooLong = async (promise: Promise<unknown>) => {
      let caught: unknown = null
      try {
        await promise
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({
        code: 'invalid_params',
        data: { reason: 'name_too_long' },
      })
      const message = caught instanceof Error ? caught.message : String(caught)
      expect(message).not.toContain('ENAMETOOLONG')
      expect(message).not.toContain(root)
    }

    await assertNameTooLong(files.create(root, tooLongFile, 'file'))
    await assertNameTooLong(files.create(root, tooLongDir, 'folder'))
    await assertNameTooLong(files.create(root, `fresh-parent/${tooLongFile}`, 'file'))
    expect(await exists(path.join(root, 'fresh-parent'))).toBe(false)
    await assertNameTooLong(files.create(root, `${tooLongDir}/child.txt`, 'file'))
    await assertNameTooLong(files.rename(root, 'short.txt', tooLongFile))
    await assertNameTooLong(files.rename(root, 'short.txt', `fresh-rename/${tooLongFile}`))
    expect(await exists(path.join(root, 'fresh-rename'))).toBe(false)
    await assertNameTooLong(files.rename(root, 'short.txt', `${tooLongDir}/short.txt`))
    expect(await readFile(path.join(root, 'short.txt'), 'utf8')).toBe('hello')
  })
})

describe('files.read text encodings (#6679)', () => {
  const text = '// 初始化数据库连接，失败时返回错误\n'

  it('shows a legacy file as text that cannot be saved, for a preview alone', async () => {
    const { files, root } = await setup()
    const bytes = encodeAs(text, 'gb18030')
    await writeFile(path.join(root, 'a.cs'), bytes)
    const asked: string[] = []
    const shown = await files.read(root, 'a.cs', false, false, async (file) => {
      asked.push(file)
      return NO_CHOICE
    })
    expect(shown).toMatchObject({
      kind: 'text',
      text,
      size: bytes.length,
      editable: false,
      encoding: { used: 'gb18030', chosen: null },
    })
    expect(asked).toEqual([path.join(root, 'a.cs')])
    // What an agent reads goes on as before.
    expect(await files.read(root, 'a.cs', true)).toMatchObject({
      text: bytes.toString('utf8'),
      editable: false,
    })
    expect(await files.read(root, 'a.cs', true)).not.toHaveProperty('encoding')
    expect(await readFile(path.join(root, 'a.cs'))).toEqual(bytes)
  })

  it('makes a UTF-8 file read-only while another encoding is chosen for it', async () => {
    const { files, root } = await setup()
    await writeFile(path.join(root, 'a.txt'), text)
    const read = (file: 'big5' | 'utf-8' | null, insisted = false) =>
      files.read(root, 'a.txt', false, false, async () => ({ file, project: null, insisted }))
    expect(await read(null)).toMatchObject({ text, editable: true })
    expect(await read('utf-8')).toMatchObject({ text, editable: true })
    expect(await read('big5', true)).toMatchObject({ editable: false, encoding: { used: 'big5' } })
    // A choice kept from before that the text reads badly in is passed over (#9818).
    expect(await read('big5')).toMatchObject({
      text,
      editable: true,
      encoding: { used: 'utf-8', chosen: null, passedOver: 'big5' },
    })
  })

  it('keeps binary files binary', async () => {
    const { files, root } = await setup()
    await writeFile(path.join(root, 'a.bin'), Buffer.from([0xd6, 0xd0, 0, 1]))
    const shown = await files.read(root, 'a.bin', false, false, async () => ({
      file: 'gb18030',
      project: 'gb18030',
    }))
    expect(shown).toMatchObject({ kind: 'binary', size: 4 })
  })
})
