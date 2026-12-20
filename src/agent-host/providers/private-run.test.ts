import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPrivateRun,
  PRIVATE_DIR_TOKEN,
  privateRunsFolder,
  sweepPrivateRuns,
} from './private-run'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-'))
  roots.push(parent)
  return privateRunsFolder(parent)
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const posix = process.platform !== 'win32'

describe('createPrivateRun', () => {
  it('writes the files into a folder only the user can read and points the launch at it', async () => {
    const root = await tempRoot()
    const run = await createPrivateRun(root, {
      files: { 'config.toml': 'key = "value"\n', 'nested/more.yaml': 'a: 1\n' },
      env: { CONFIG_PATH: `${PRIVATE_DIR_TOKEN}/config.toml`, PLAIN: 'unchanged' },
      args: ['--config-path', `${PRIVATE_DIR_TOKEN}/nested/more.yaml`, '-x'],
    })

    const [name] = await readdir(root)
    const dir = path.join(root, name!)
    expect(run.env.CONFIG_PATH).toBe(`${dir}/config.toml`)
    expect(run.env.PLAIN).toBe('unchanged')
    expect(run.args).toEqual(['--config-path', `${dir}/nested/more.yaml`, '-x'])
    expect(await readFile(path.join(dir, 'config.toml'), 'utf8')).toBe('key = "value"\n')
    expect(await readFile(path.join(dir, 'nested/more.yaml'), 'utf8')).toBe('a: 1\n')
    if (posix) {
      expect((await stat(root)).mode & 0o777).toBe(0o700)
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(path.join(dir, 'config.toml'))).mode & 0o777).toBe(0o600)
    }
  })

  it('leaves the token inside a file as it is', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': PRIVATE_DIR_TOKEN }, env: {}, args: [] })

    const [name] = await readdir(root)
    expect(await readFile(path.join(root, name!, 'a.txt'), 'utf8')).toBe(PRIVATE_DIR_TOKEN)
  })

  it('removes the folder once, and again without failing', async () => {
    const root = await tempRoot()
    const run = await createPrivateRun(root, { files: { 'a.txt': 'x' }, env: {}, args: [] })
    expect(await readdir(root)).toHaveLength(1)

    await run.remove()
    await run.remove()

    expect(await readdir(root)).toHaveLength(0)
  })

  it('keeps every run in a folder of its own', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': '1' }, env: {}, args: [] })
    await createPrivateRun(root, { files: { 'a.txt': '2' }, env: {}, args: [] })

    expect(await readdir(root)).toHaveLength(2)
  })

  it.each(['../escape.txt', '/etc/escape.txt', '', '.', 'nested/../../escape.txt'])(
    'refuses the path %j and leaves nothing behind',
    async (relative) => {
      const root = await tempRoot()
      await expect(
        createPrivateRun(root, { files: { [relative]: 'x' }, env: {}, args: [] }),
      ).rejects.toThrow('not allowed')

      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
})

describe('createPrivateRun with a mirror of the user folder', () => {
  async function userFolder(): Promise<string> {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-user-'))
    roots.push(parent)
    const user = path.join(parent, '.harness')
    await mkdir(path.join(user, 'sessions'), { recursive: true })
    await writeFile(path.join(user, 'sessions', 'one.jsonl'), 'turn')
    await writeFile(path.join(user, 'auth.json'), '{"token":"secret"}')
    await writeFile(path.join(user, 'settings.json'), '{"theme":"dark"}')
    return user
  }

  it('puts the mirror in the run folder and points the launch at it', async () => {
    const root = await tempRoot()
    const user = await userFolder()
    const run = await createPrivateRun(root, {
      files: {},
      mirrors: [
        {
          source: user,
          at: 'home',
          overlay: { 'settings.json': (current) => `${current}+` },
          keepOut: ['auth.json'],
        },
      ],
      env: { HARNESS_HOME: `${PRIVATE_DIR_TOKEN}/home` },
      argsBefore: ['--config', `${PRIVATE_DIR_TOKEN}/home/settings.json`],
      args: ['--x'],
    })

    const [name] = await readdir(root)
    const dir = path.join(root, name!)
    expect(run.env.HARNESS_HOME).toBe(`${dir}/home`)
    expect(run.argsBefore).toEqual(['--config', `${dir}/home/settings.json`])
    expect(run.args).toEqual(['--x'])
    expect(await readFile(path.join(dir, 'home', 'settings.json'), 'utf8')).toBe(
      '{"theme":"dark"}+',
    )
    expect(await readFile(path.join(user, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
    await expect(lstat(path.join(dir, 'home', 'auth.json'))).rejects.toThrow()
    if (posix) {
      expect(await readFile(path.join(dir, 'home', 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
    }
  })

  it('removes the run without ever deleting what the mirror links to', async () => {
    const root = await tempRoot()
    const user = await userFolder()
    const run = await createPrivateRun(root, {
      files: {},
      mirrors: [{ source: user, at: 'home', overlay: { 'settings.json': '{}' } }],
      env: {},
      args: [],
    })

    await run.remove()

    expect(await readdir(root)).toHaveLength(0)
    expect(await readFile(path.join(user, 'auth.json'), 'utf8')).toBe('{"token":"secret"}')
    expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
    expect(await readFile(path.join(user, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
  })

  it('refuses a mirror outside the run folder and leaves nothing behind', async () => {
    const root = await tempRoot()
    const user = await userFolder()
    await expect(
      createPrivateRun(root, {
        files: {},
        mirrors: [{ source: user, at: '../escape', overlay: {} }],
        env: {},
        args: [],
      }),
    ).rejects.toThrow('not allowed')
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('createPrivateRun with checks of the user files', () => {
  it('refuses the start with the reason a check gives, and makes nothing', async () => {
    const root = await tempRoot()
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-check-'))
    roots.push(parent)
    const file = path.join(parent, 'credentials.json')
    await writeFile(file, '{"access_token":"abc"}')

    await expect(
      createPrivateRun(root, {
        files: { 'a.txt': 'x' },
        checks: [
          { file, refuse: (text) => (text?.includes('abc') ? 'signed in elsewhere' : null) },
        ],
        env: {},
        args: [],
      }),
    ).rejects.toThrow('signed in elsewhere')
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('hands the check null for a file that is not there, and goes on when it finds nothing', async () => {
    const root = await tempRoot()
    const seen: (string | null)[] = []
    const run = await createPrivateRun(root, {
      files: { 'a.txt': 'x' },
      checks: [
        {
          file: path.join(root, 'no-such-file.json'),
          refuse: (text) => {
            seen.push(text)
            return null
          },
        },
      ],
      env: {},
      args: [],
    })

    expect(seen).toEqual([null])
    await run.remove()
  })
})

describe('removing a run a harness filled with read-only files', () => {
  it.skipIf(!posix)('makes them removable instead of leaving the folder behind', async () => {
    const root = await tempRoot()
    const run = await createPrivateRun(root, { files: { 'a.txt': 'x' }, env: {}, args: [] })
    const [name] = await readdir(root)
    const store = path.join(root, name!, 'plugins', 'store')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'package.json'), '{}')
    await chmod(path.join(store, 'package.json'), 0o400)
    await chmod(store, 0o500)

    await run.remove()

    expect(await readdir(root)).toHaveLength(0)
  })
})

describe('cleanup retries and secret scrubbing on transient lock errors', () => {
  it('retries with backoff on transient EBUSY, EPERM, and ENOTEMPTY before deleting a run holding API keys', async () => {
    const root = await tempRoot()
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-retry-'))
    roots.push(parent)
    const user = path.join(parent, '.harness')
    await mkdir(path.join(user, 'sessions'), { recursive: true })
    await writeFile(path.join(user, 'sessions', 'one.jsonl'), 'turn')

    const sleeps: number[] = []
    const codes = ['EBUSY', 'EPERM', 'ENOTEMPTY'] as const
    let attempts = 0
    const run = await createPrivateRun(root, {
      files: { 'providers.json': '{"apiKey":"sk-plaintext-secret"}' },
      mirrors: [{ source: user, at: 'home', overlay: { 'settings.json': '{}' } }],
      env: {},
      args: [],
      cleanup: {
        retryDelaysMs: [10, 20, 40],
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        removeDir: async (folder) => {
          const code = codes[attempts++]
          if (code) throw Object.assign(new Error(`${code}: locked`), { code })
          await rm(folder, { recursive: true, force: true })
        },
      },
    })

    await run.remove()

    expect(attempts).toBe(4)
    expect(sleeps).toEqual([10, 20, 40])
    expect(await readdir(root)).toHaveLength(0)
    expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
  })

  it('scrubs unlocked plaintext API-key files and mirror overlays even when persistent EBUSY blocks folder removal, and allows a later retry', async () => {
    const root = await tempRoot()
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-scrub-'))
    roots.push(parent)
    const user = path.join(parent, '.harness')
    await mkdir(path.join(user, 'sessions'), { recursive: true })
    await writeFile(path.join(user, 'sessions', 'one.jsonl'), 'turn')

    const sleeps: number[] = []
    let locked = true
    let attempts = 0
    const run = await createPrivateRun(root, {
      files: { 'providers.json': '{"apiKey":"sk-plaintext-secret"}' },
      mirrors: [
        { source: user, at: 'home', overlay: { 'settings.json': '{"token":"sk-overlay-secret"}' } },
      ],
      env: {},
      args: [],
      cleanup: {
        retryDelaysMs: [5, 10],
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        removeDir: async (folder) => {
          attempts++
          if (locked)
            throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
          await rm(folder, { recursive: true, force: true })
        },
      },
    })

    await expect(run.remove()).rejects.toMatchObject({ code: 'EBUSY' })
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([5, 10])
    // Secret-bearing files are scrubbed even when an unrelated handle keeps the run dir locked.
    await expect(lstat(path.join(run.dir, 'providers.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(lstat(path.join(run.dir, 'home', 'settings.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')

    // Once the lock clears, a subsequent remove() call retries and finishes removing the folder.
    locked = false
    await run.remove()
    expect(await readdir(root)).toHaveLength(0)
  })

  it('does not retry non-retryable errors but still scrubs private secret files', async () => {
    const root = await tempRoot()
    const sleeps: number[] = []
    let attempts = 0
    const run = await createPrivateRun(root, {
      files: { 'providers.json': '{"apiKey":"sk-plaintext-secret"}' },
      env: {},
      args: [],
      cleanup: {
        retryDelaysMs: [10, 20],
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        removeDir: async () => {
          attempts++
          throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' })
        },
      },
    })

    await expect(run.remove()).rejects.toMatchObject({ code: 'EINVAL' })
    expect(attempts).toBe(1)
    expect(sleeps).toEqual([])
    await expect(lstat(path.join(run.dir, 'providers.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

describe('sweepPrivateRuns', () => {
  it('removes every run a host before it left behind', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': '1' }, env: {}, args: [] })
    await createPrivateRun(root, { files: { 'a.txt': '2' }, env: {}, args: [] })

    await sweepPrivateRuns(root)

    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does nothing when there is no folder yet', async () => {
    const root = await tempRoot()
    await expect(sweepPrivateRuns(root)).resolves.toBeUndefined()
  })

  it.skipIf(!posix)(
    'leaves the folder of the user alone when a run held a mirror of it',
    async () => {
      const root = await tempRoot()
      const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-sweep-'))
      roots.push(parent)
      const user = path.join(parent, '.harness')
      await mkdir(path.join(user, 'sessions'), { recursive: true })
      await writeFile(path.join(user, 'sessions', 'one.jsonl'), 'turn')
      await createPrivateRun(root, {
        files: {},
        mirrors: [{ source: user, at: 'home', overlay: { 'settings.json': '{}' } }],
        env: {},
        args: [],
      })

      await sweepPrivateRuns(root)

      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(path.join(user, 'sessions', 'one.jsonl'), 'utf8')).toBe('turn')
    },
  )

  it('retries transient EBUSY and EPERM errors with backoff', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, {
      files: { 'providers.json': '{"apiKey":"sk-leftover"}' },
      env: {},
      args: [],
    })
    const sleeps: number[] = []
    const codes = ['EBUSY', 'EPERM'] as const
    let attempts = 0

    await sweepPrivateRuns(root, {
      retryDelaysMs: [5, 10],
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      removeDir: async (folder) => {
        const code = codes[attempts++]
        if (code) throw Object.assign(new Error(`${code}: busy`), { code })
        await rm(folder, { recursive: true, force: true })
      },
    })

    expect(attempts).toBe(3)
    expect(sleeps).toEqual([5, 10])
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
