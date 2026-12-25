import { spawn } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic as hostWrite, writeFileAtomicExclusive } from '../agent-host/storage'
import { PathQueue, withFileLock } from './atomic-write'
import { writeFileAtomic as mainWrite } from './json-file'

const faults = vi.hoisted(() => ({
  /** Given each rename's target; an error it returns is thrown instead of renaming. */
  rename: (() => null) as (to: string) => Error | null,
  /** Thrown halfway through writing a file's contents. */
  write: null as Error | null,
  /** Awaited before each file is opened. */
  beforeOpen: (() => Promise.resolve()) as (file: string) => Promise<void>,
}))

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    rename: async (from: string, to: string) => {
      const error = faults.rename(to)
      if (error) throw error
      await real.rename(from, to)
    },
    open: async (...args: Parameters<typeof real.open>) => {
      await faults.beforeOpen(String(args[0]))
      const handle = await real.open(...args)
      const error = faults.write
      if (error) {
        handle.writeFile = async () => {
          await handle.write('half')
          throw error
        }
      }
      return handle
    },
  }
})

const failure = (code: string): Error => Object.assign(new Error(code), { code })
const posix = process.platform !== 'win32'
const foldsCase = process.platform === 'darwin' || process.platform === 'win32'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-atomic-write-'))
})

afterEach(async () => {
  faults.rename = () => null
  faults.write = null
  faults.beforeOpen = () => Promise.resolve()
  await rm(dir, { recursive: true, force: true })
})

describe.each([
  ['the agent host', hostWrite],
  ['the main process', mainWrite],
])('writeFileAtomic of %s', (_name, write) => {
  it('lets every write of one file succeed, and the last one stays', async () => {
    const file = path.join(dir, 'new', 'state.json')
    const writes = Array.from({ length: 20 }, (_, i) => write(file, `${i}`.repeat(5_000)))
    await Promise.all(writes)
    expect(await readFile(file, 'utf8')).toBe('19'.repeat(5_000))
    expect(await readdir(path.dirname(file))).toEqual(['state.json'])
  })

  it.runIf(posix)('never writes through what is at a temporary name', async () => {
    const file = path.join(dir, 'state.json')
    const other = path.join(dir, 'other.txt')
    await writeFile(other, 'mine')
    await symlink(other, `${file}.tmp`)
    await write(file, 'new')
    expect(await readFile(other, 'utf8')).toBe('mine')
    expect(await readFile(file, 'utf8')).toBe('new')
    expect((await readdir(dir)).sort()).toEqual(['other.txt', 'state.json', 'state.json.tmp'])
  })

  it('opens each temporary file as a new one, under a name of its own', async () => {
    const file = path.join(dir, 'state.json')
    const opened: string[] = []
    faults.beforeOpen = async (name) => {
      opened.push(name)
      // Whatever is there by then, it must not be opened.
      await writeFile(name, 'planted')
    }
    await expect(write(file, 'a')).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(write(file, 'b')).rejects.toMatchObject({ code: 'EEXIST' })
    expect(new Set(opened).size).toBe(2)
    for (const name of opened) expect(await readFile(name, 'utf8')).toBe('planted')
  })

  it.runIf(posix)('takes other spellings of a path for the same file', async () => {
    const folder = path.join(dir, 'real')
    await mkdir(folder)
    await symlink(folder, path.join(dir, 'link'))
    const file = path.join(folder, 'state.json')
    const spellings = [
      file,
      path.relative(process.cwd(), file),
      path.join(dir, 'link', 'state.json'),
      ...(foldsCase ? [path.join(folder, 'STATE.json')] : []),
    ]
    let running = 0
    let most = 0
    faults.beforeOpen = async () => {
      most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running--
    }
    await Promise.all(spellings.map((spelling) => write(spelling, 'x')))
    expect(most).toBe(1)
  })

  it('does not hold up other files', async () => {
    const held = Promise.withResolvers<void>()
    faults.beforeOpen = (name) =>
      path.basename(name).startsWith('slow') ? held.promise : Promise.resolve()
    const slow = write(path.join(dir, 'slow.json'), 'slow')
    await write(path.join(dir, 'fast.json'), 'fast')
    expect(await readdir(dir)).toEqual(['fast.json'])
    held.resolve()
    await slow
    expect((await readdir(dir)).sort()).toEqual(['fast.json', 'slow.json'])
  })

  it('goes on with the next write after one failed', async () => {
    const file = path.join(dir, 'state.json')
    let renames = 0
    faults.rename = () => (renames++ === 0 ? failure('EIO') : null)
    const first = write(file, 'first')
    const second = write(file, 'second')
    await expect(first).rejects.toMatchObject({ code: 'EIO' })
    await second
    expect(await readFile(file, 'utf8')).toBe('second')
  })

  it.each([
    ['the disk is full', () => void (faults.write = failure('ENOSPC')), 'ENOSPC'],
    ['the rename fails', () => void (faults.rename = () => failure('EIO')), 'EIO'],
    [
      'the rename is refused each time',
      () => void (faults.rename = () => failure('EPERM')),
      'EPERM',
    ],
  ])('keeps the file and its mode when %s', async (_case, breakIt, code) => {
    const file = path.join(dir, 'state.json')
    await writeFile(file, 'old')
    await chmod(file, 0o600)
    breakIt()
    await expect(write(file, 'new')).rejects.toMatchObject({ code })
    expect(await readFile(file, 'utf8')).toBe('old')
    if (posix) expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it.runIf(posix && process.getuid?.() !== 0)(
    'keeps the file and its mode when its folder takes no new files',
    async () => {
      const file = path.join(dir, 'state.json')
      await writeFile(file, 'old')
      await chmod(file, 0o600)
      await chmod(dir, 0o555)
      try {
        await expect(write(file, 'new')).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(dir, 0o755)
      }
      expect(await readFile(file, 'utf8')).toBe('old')
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    },
  )

  it.each(['EPERM', 'EACCES', 'EBUSY'])('tries a rename refused with %s again', async (code) => {
    const file = path.join(dir, 'state.json')
    await writeFile(file, 'old')
    let refused = 0
    faults.rename = () => (refused < 3 && refused++ < 3 ? failure(code) : null)
    await write(file, 'new')
    expect(refused).toBe(3)
    expect(await readFile(file, 'utf8')).toBe('new')
  })

  it('takes a file name near the longest there can be', async () => {
    const file = path.join(dir, 'n'.repeat(250))
    await write(file, 'x')
    expect(await readFile(file, 'utf8')).toBe('x')
  })
})

it.runIf(posix)('gives a file the mode asked for', async () => {
  const file = path.join(dir, 'secret.json')
  await mainWrite(file, 'x', 0o600)
  expect((await stat(file)).mode & 0o777).toBe(0o600)
})

it('makes a new file once, however many ask for it at the same time', async () => {
  const file = path.join(dir, 'new.json')
  const results = await Promise.allSettled(
    ['a', 'b', 'c'].map((text) => writeFileAtomicExclusive(file, text)),
  )
  expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected'])
  expect(await readFile(file, 'utf8')).toBe('a')
  expect(await readdir(dir)).toEqual(['new.json'])
})

describe('PathQueue', () => {
  it('keeps the order asked for and forgets a path nobody waits for', async () => {
    const queue = new PathQueue()
    const file = path.join(dir, 'x')
    const order: number[] = []
    await Promise.allSettled(
      [0, 1, 2, 3].map((i) =>
        queue.run(file, async () => {
          await new Promise((resolve) => setTimeout(resolve, 4 - i))
          order.push(i)
          if (i === 1) throw new Error('failed')
        }),
      ),
    )
    expect(order).toEqual([0, 1, 2, 3])
    expect((queue as unknown as { tails: Map<string, unknown> }).tails.size).toBe(0)
  })
})

describe('withFileLock', () => {
  it('serializes read-modify-write across real child processes without losing updates', async () => {
    const file = path.join(dir, 'counter.json')
    await writeFile(file, JSON.stringify({ count: 0, writers: [] }), 'utf8')
    const atomicWriteUrl = pathToFileURL(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'atomic-write.ts'),
    ).href
    const workerScript = `
      import { readFile, rename } from 'node:fs/promises'
      import { replaceFile, withFileLock } from ${JSON.stringify(atomicWriteUrl)}
      const [file, id] = process.argv.slice(1)
      await withFileLock(file, async () => {
        const data = JSON.parse(await readFile(file, 'utf8'))
        await new Promise((resolve) => setTimeout(resolve, 10))
        data.count += 1
        data.writers.push(id)
        await replaceFile(file, JSON.stringify(data), rename)
      })
    `
    const count = 8
    const results = await Promise.all(
      Array.from(
        { length: count },
        (_, index) =>
          new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ['--no-warnings', '--input-type=module', '-e', workerScript, file, `w${index}`],
              { stdio: ['ignore', 'ignore', 'pipe'] },
            )
            let stderr = ''
            child.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString('utf8')
            })
            child.on('error', reject)
            child.on('close', (code) => resolve({ code, stderr }))
          }),
      ),
    )

    for (const res of results) {
      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
    }
    const final = JSON.parse(await readFile(file, 'utf8')) as {
      count: number
      writers: string[]
    }
    expect(final.count).toBe(count)
    expect(final.writers.sort()).toEqual(Array.from({ length: count }, (_, i) => `w${i}`))
    expect(await readdir(dir)).toEqual(['counter.json'])
  })

  it('reclaims a stale lock left by a dead process', async () => {
    const file = path.join(dir, 'state.json')
    await writeFile(
      `${file}.lock`,
      JSON.stringify({ pid: 999_999_999, owner: 'dead-owner', createdAt: Date.now() }),
      'utf8',
    )
    const ran = await withFileLock(file, async () => 'acquired')
    expect(ran).toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it.runIf(posix)('refuses a symlink at the lock path without touching its target', async () => {
    const file = path.join(dir, 'state.json')
    const target = path.join(dir, 'keep.txt')
    await writeFile(target, 'preserve-me', 'utf8')
    await symlink(target, `${file}.lock`)
    await expect(withFileLock(file, async () => 'nope')).rejects.toThrow(/non-file lock/i)
    expect(await readFile(target, 'utf8')).toBe('preserve-me')
  })
})
