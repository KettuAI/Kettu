import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { mirrorFolder, removeLinks } from './mirrored-home'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-mirrored-home-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const posix = process.platform !== 'win32'

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  )
}

/** The user's folder as a harness leaves it: a sign-in, settings, and sessions in a folder. */
async function userFolder(): Promise<string> {
  const user = await tempDir()
  await mkdir(path.join(user, 'sessions'), { recursive: true })
  await writeFile(path.join(user, 'sessions', 'one.jsonl'), 'turn')
  await writeFile(path.join(user, 'auth.json'), '{"token":"secret"}')
  await writeFile(path.join(user, 'settings.json'), '{"theme":"dark"}')
  return user
}

describe('mirrorFolder', () => {
  it('links what the user has and writes the overlay as a file of its own, never theirs', async () => {
    const user = await userFolder()
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, {
      overlay: { 'settings.json': '{"theme":"dark","providers":{"kettu":{}}}' },
    })

    expect(await readFile(path.join(target, 'settings.json'), 'utf8')).toContain('"kettu"')
    expect(await readFile(path.join(user, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
    expect((await lstat(path.join(target, 'settings.json'))).isSymbolicLink()).toBe(false)
    if (!posix) return
    expect((await stat(path.join(target, 'settings.json'))).mode & 0o777).toBe(0o600)
    expect(await readlink(path.join(target, 'auth.json'))).toBe(path.join(user, 'auth.json'))
    expect(await readlink(path.join(target, 'sessions'))).toBe(path.join(user, 'sessions'))
  })

  it('lets a harness save its sessions through the links and its settings only in the mirror', async () => {
    if (!posix) return
    const user = await userFolder()
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, { overlay: { 'settings.json': '{}' } })

    await writeFile(path.join(target, 'sessions', 'two.jsonl'), 'new turn')
    await writeFile(path.join(target, 'settings.json'), '{"changed":true}')

    expect(await readFile(path.join(user, 'sessions', 'two.jsonl'), 'utf8')).toBe('new turn')
    expect(await readFile(path.join(user, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
  })

  it('gives an overlay function the user file, or null when there is none', async () => {
    const user = await userFolder()
    const target = path.join(await tempDir(), 'mirror')
    const seen: (string | null)[] = []
    await mirrorFolder(user, target, {
      overlay: {
        'settings.json': (current) => {
          seen.push(current)
          return `${current}+`
        },
        'models.json': (current) => {
          seen.push(current)
          return '[]'
        },
      },
    })

    expect(seen).toEqual(['{"theme":"dark"}', null])
    expect(await readFile(path.join(target, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}+')
    expect(await readFile(path.join(target, 'models.json'), 'utf8')).toBe('[]')
  })

  it('keeps a sign-in out, so clearing it in the mirror never reaches the user', async () => {
    const user = await userFolder()
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, { overlay: {}, keepOut: ['auth.json'] })

    expect(await exists(path.join(target, 'auth.json'))).toBe(false)
    expect(await exists(path.join(target, 'settings.json'))).toBe(posix)
    expect(await readFile(path.join(user, 'auth.json'), 'utf8')).toBe('{"token":"secret"}')
  })

  it('makes a real folder on the way to a nested overlay and links the rest of it', async () => {
    const user = await tempDir()
    await mkdir(path.join(user, 'config'), { recursive: true })
    await writeFile(path.join(user, 'config', 'config.yaml'), 'mine: 1\n')
    await writeFile(path.join(user, 'config', 'prompts.md'), 'prompt')
    await writeFile(path.join(user, 'history'), 'h')
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, { overlay: { 'config/config.yaml': 'models: {}\n' } })

    expect((await lstat(path.join(target, 'config'))).isSymbolicLink()).toBe(false)
    expect(await readFile(path.join(target, 'config', 'config.yaml'), 'utf8')).toBe('models: {}\n')
    expect(await readFile(path.join(user, 'config', 'config.yaml'), 'utf8')).toBe('mine: 1\n')
    expect(await readFile(path.join(target, 'config', 'prompts.md'), 'utf8')).toBe('prompt')
    expect(await readFile(path.join(target, 'history'), 'utf8')).toBe('h')
    if (posix) {
      expect(await readlink(path.join(target, 'config', 'prompts.md'))).toBe(
        path.join(user, 'config', 'prompts.md'),
      )
    }
  })

  it('writes the overlay of a folder the user does not have yet', async () => {
    const user = path.join(await tempDir(), 'absent')
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, { overlay: { 'a/b.json': '{}' } })

    expect(await readFile(path.join(target, 'a', 'b.json'), 'utf8')).toBe('{}')
    expect(await exists(user)).toBe(false)
  })

  it('links only the named entries of a folder, so what the harness adds there later stays out', async () => {
    const user = await tempDir()
    await mkdir(path.join(user, 'cli', 'history'), { recursive: true })
    await writeFile(path.join(user, 'cli', 'history', 'one'), 'turn')
    await writeFile(path.join(user, 'cli', 'oauth-token'), 'secret')
    await mkdir(path.join(user, 'config'), { recursive: true })
    await writeFile(path.join(user, 'config', 'mcp.json'), '{}')
    const target = path.join(await tempDir(), 'mirror')
    await mirrorFolder(user, target, { overlay: {}, onlyIn: { cli: ['history'] } })

    expect(await readFile(path.join(target, 'cli', 'history', 'one'), 'utf8')).toBe('turn')
    expect(await readFile(path.join(target, 'config', 'mcp.json'), 'utf8')).toBe('{}')
    expect(await exists(path.join(target, 'cli', 'oauth-token'))).toBe(false)
    if (!posix) return
    // The folder is the mirror's own, and what is linked is the user's folder itself.
    expect((await lstat(path.join(target, 'cli'))).isSymbolicLink()).toBe(false)
    expect((await lstat(path.join(target, 'cli', 'history'))).isSymbolicLink()).toBe(true)
    // A sign-in the harness writes in its folder never reaches the user's.
    await writeFile(path.join(target, 'cli', 'oauth-token'), 'fresh')
    expect(await readFile(path.join(user, 'cli', 'oauth-token'), 'utf8')).toBe('secret')
  })

  it('refuses a mirror inside the folder it mirrors and a path outside the folder', async () => {
    const user = await userFolder()
    await expect(
      mirrorFolder(user, path.join(user, 'mirror'), { overlay: { 'a.json': '{}' } }),
    ).rejects.toThrow(/outside/)
    await expect(mirrorFolder(user, user, { overlay: {} })).rejects.toThrow(/outside/)
    const target = path.join(await tempDir(), 'mirror')
    await expect(mirrorFolder(user, target, { overlay: { '../x': '{}' } })).rejects.toThrow(
      /not allowed/,
    )
    await expect(
      mirrorFolder(user, target, { overlay: {}, keepOut: ['/etc/passwd'] }),
    ).rejects.toThrow(/not allowed/)
  })

  it('never writes through a link that is already where an overlay goes', async () => {
    if (!posix) return
    const user = await userFolder()
    const target = path.join(await tempDir(), 'mirror')
    await mkdir(target, { recursive: true })
    await symlink(path.join(user, 'settings.json'), path.join(target, 'settings.json'))

    await expect(
      mirrorFolder(user, target, { overlay: { 'settings.json': 'overwritten' } }),
    ).rejects.toThrow()
    expect(await readFile(path.join(user, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
  })

  it('pre-creates ensureDirs in an absent source and links them as directories or Windows junctions', async () => {
    const user = path.join(await tempDir(), 'brand-new')
    const target = path.join(await tempDir(), 'mirror')
    const linked: Array<{ from: string; to: string; type: string | undefined }> = []
    await mirrorFolder(user, target, {
      platform: 'win32',
      createSymlink: async (from, to, type) => {
        linked.push({ from, to, type })
        if (posix) await symlink(from, to)
      },
      overlay: {},
      onlyIn: { cli: ['conversations', 'brain'] },
      ensureDirs: ['cli/conversations', 'cli/brain'],
    })

    expect((await stat(path.join(user, 'cli', 'conversations'))).isDirectory()).toBe(true)
    expect((await stat(path.join(user, 'cli', 'brain'))).isDirectory()).toBe(true)
    expect((await lstat(path.join(target, 'cli'))).isSymbolicLink()).toBe(false)
    expect(linked).toEqual(
      expect.arrayContaining([
        {
          from: path.join(user, 'cli', 'conversations'),
          to: path.join(target, 'cli', 'conversations'),
          type: 'junction',
        },
        {
          from: path.join(user, 'cli', 'brain'),
          to: path.join(target, 'cli', 'brain'),
          type: 'junction',
        },
      ]),
    )
  })

  it('snapshots sqliteFiles with active WAL instead of symlinking or raw-copying them', async () => {
    const user = await tempDir()
    const cli = path.join(user, 'cli')
    await mkdir(cli, { recursive: true })
    const sourceDb = path.join(cli, 'index.db')
    const writer = new DatabaseSync(sourceDb)
    try {
      writer.exec(
        "PRAGMA journal_mode = WAL; CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('a');",
      )
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      writer.exec("INSERT INTO items VALUES ('b');")

      const target = path.join(await tempDir(), 'mirror')
      const baselineDir = path.join(await tempDir(), 'baselines')
      const linkCalls: Array<{ from: string; type: string | undefined }> = []
      const entries = await mirrorFolder(user, target, {
        platform: 'win32',
        createSymlink: async (from, to, type) => {
          linkCalls.push({ from, type })
          if (type === 'file') {
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
          }
          if (posix) await symlink(from, to)
        },
        overlay: {},
        sqliteFiles: ['cli/index.db'],
        sqliteBaselineDir: baselineDir,
      })

      expect(linkCalls.some((call) => path.basename(call.from).startsWith('index.db'))).toBe(false)
      expect(entries).toHaveLength(1)
      expect(entries[0]!.baseline).not.toBeNull()
      const targetDb = path.join(target, 'cli', 'index.db')
      expect((await lstat(targetDb)).isSymbolicLink()).toBe(false)
      expect(await exists(`${targetDb}-wal`)).toBe(false)
      expect(await exists(`${targetDb}-shm`)).toBe(false)
      const reader = new DatabaseSync(targetDb, { readOnly: true })
      try {
        expect(reader.prepare('SELECT id FROM items ORDER BY id').all()).toEqual([
          { id: 'a' },
          { id: 'b' },
        ])
      } finally {
        reader.close()
      }
    } finally {
      writer.close()
    }
  })

  it('rejects escaping paths in ensureDirs and sqliteFiles before touching source', async () => {
    const user = path.join(await tempDir(), 'absent')
    const target = path.join(await tempDir(), 'mirror')
    await expect(
      mirrorFolder(user, target, { overlay: {}, ensureDirs: ['../escape'] }),
    ).rejects.toThrow(/not allowed/)
    await expect(
      mirrorFolder(user, target, { overlay: {}, sqliteFiles: ['/etc/passwd'] }),
    ).rejects.toThrow(/not allowed/)
    expect(await exists(user)).toBe(false)
  })
})

describe('removeLinks', () => {
  it('takes the links away so that deleting the mirror never reaches the user folder', async () => {
    if (!posix) return
    const user = await userFolder()
    const parent = await tempDir()
    const target = path.join(parent, 'mirror')
    await mirrorFolder(user, target, {
      overlay: { 'settings.json': '{}', 'sessions/own.json': '{}' },
    })
    expect((await lstat(path.join(target, 'auth.json'))).isSymbolicLink()).toBe(true)

    await removeLinks(target)

    expect(await exists(path.join(target, 'auth.json'))).toBe(false)
    expect(await readFile(path.join(target, 'settings.json'), 'utf8')).toBe('{}')
    await rm(target, { recursive: true, force: true })
    expect(await readFile(path.join(user, 'auth.json'), 'utf8')).toBe('{"token":"secret"}')
    expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
  })

  it('isolates per-entry unlink, lstat, and readdir failures so remaining links are still unlinked', async () => {
    const unlinked: string[] = []
    const root = path.join(os.tmpdir(), 'virtual-mirror')
    const tree: Record<string, string[]> = {
      [root]: ['locked-link', 'broken-entry', 'unreadable-dir', 'nested', 'good-link'],
      [path.join(root, 'nested')]: ['nested-link'],
    }
    const links = new Set([
      path.join(root, 'locked-link'),
      path.join(root, 'good-link'),
      path.join(root, 'nested', 'nested-link'),
    ])
    const dirsSet = new Set([path.join(root, 'unreadable-dir'), path.join(root, 'nested')])

    await expect(
      removeLinks(root, {
        readdir: async (dir) => {
          if (dir === path.join(root, 'unreadable-dir')) {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
          }
          return tree[dir] ?? []
        },
        lstat: async (entry) => {
          if (entry === path.join(root, 'broken-entry')) {
            throw Object.assign(new Error('busy'), { code: 'EBUSY' })
          }
          return {
            isSymbolicLink: () => links.has(entry),
            isDirectory: () => dirsSet.has(entry),
          }
        },
        unlink: async (entry) => {
          if (entry === path.join(root, 'locked-link')) {
            throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
          }
          unlinked.push(entry)
        },
      }),
    ).resolves.toBeUndefined()

    expect(unlinked).toEqual([
      path.join(root, 'nested', 'nested-link'),
      path.join(root, 'good-link'),
    ])
  })

  it.skipIf(!posix)(
    'continues removing real sibling symlinks when one symlink fails to unlink with EBUSY',
    async () => {
      const user = await userFolder()
      const parent = await tempDir()
      const target = path.join(parent, 'mirror')
      await mirrorFolder(user, target, {
        overlay: { 'settings.json': '{}' },
      })
      const blocked = path.join(target, 'auth.json')

      await removeLinks(target, {
        unlink: async (entry) => {
          if (entry === blocked) {
            throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
          }
          await unlink(entry)
        },
      })

      // The failing link remains, while sibling links were still removed.
      expect(await exists(blocked)).toBe(true)
      expect(await exists(path.join(target, 'sessions'))).toBe(false)
      expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
    },
  )

  it('falls back to rmdir when unlinking a Windows directory junction throws EPERM or EISDIR', async () => {
    const root = path.join(os.tmpdir(), 'virtual-win-mirror')
    const rmdirs: string[] = []
    const unlinks: string[] = []
    await removeLinks(root, {
      readdir: async () => ['hermes-agent', 'skills', 'SOUL.md'],
      lstat: async () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      unlink: async (entry) => {
        const name = path.basename(entry)
        if (name === 'hermes-agent') {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
        }
        if (name === 'skills') {
          throw Object.assign(new Error('illegal operation on a directory'), { code: 'EISDIR' })
        }
        unlinks.push(name)
      },
      rmdir: async (entry) => {
        rmdirs.push(path.basename(entry))
      },
    })

    expect(rmdirs).toEqual(['hermes-agent', 'skills'])
    expect(unlinks).toEqual(['SOUL.md'])
  })
})
