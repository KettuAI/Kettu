import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginStorage, STORAGE_FILE } from './storage'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-plugin-storage-'))
  await mkdir(path.join(root, 'demo'))
})

afterEach(async () => {
  // Restore permissions on any locked test files before removing the temp tree.
  const file = path.join(root, 'demo', STORAGE_FILE)
  await chmod(file, 0o600).catch(() => {})
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

function errno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

describe('PluginStorage (#12768)', () => {
  it('initializes empty storage only on ENOENT and persists writes normally', async () => {
    const logs: { level: string; message: string }[] = []
    const storage = new PluginStorage(
      (id) => path.join(root, id),
      (level, message) => logs.push({ level, message }),
    )

    expect(await storage.get('demo', 'token')).toBeNull()
    expect(await storage.keys('demo')).toEqual([])
    expect(logs).toEqual([])

    await storage.set('demo', 'token', 'abc')
    expect(await storage.get('demo', 'token')).toBe('abc')
    expect(await storage.keys('demo')).toEqual(['token'])
    expect(JSON.parse(await readFile(path.join(root, 'demo', STORAGE_FILE), 'utf8'))).toEqual({
      token: 'abc',
    })

    await storage.delete('demo', 'token')
    expect(await storage.keys('demo')).toEqual([])
  })

  it('rejects non-ENOENT read errors without caching {} and refuses destructive overwrites', async () => {
    const file = path.join(root, 'demo', STORAGE_FILE)
    const original = JSON.stringify({ existing: 'important', count: 42 })
    await writeFile(file, original, 'utf8')

    let injectedError: NodeJS.ErrnoException | null = errno('EACCES', 'permission denied')
    const logs: { level: string; message: string }[] = []
    const storage = new PluginStorage(
      (id) => path.join(root, id),
      (level, message) => logs.push({ level, message }),
      STORAGE_FILE,
      async (target) => {
        if (injectedError) throw injectedError
        return readFile(target, 'utf8')
      },
    )

    await expect(storage.get('demo', 'existing')).rejects.toThrow(/Could not read storage/)
    await expect(storage.keys('demo')).rejects.toThrow(/Could not read storage/)
    await expect(storage.set('demo', 'other', 'new')).rejects.toThrow(/Could not read storage/)
    await expect(storage.delete('demo', 'existing')).rejects.toThrow(/Could not read storage/)

    expect(await readFile(file, 'utf8')).toBe(original)
    expect(await readdir(path.join(root, 'demo'))).toEqual([STORAGE_FILE])
    expect(logs.some((entry) => entry.level === 'warn')).toBe(true)

    // Transient EBUSY error also refuses writes without caching empty state.
    injectedError = errno('EBUSY', 'resource busy or locked')
    await expect(storage.set('demo', 'other', 'new')).rejects.toThrow(/Could not read storage/)
    expect(await readFile(file, 'utf8')).toBe(original)

    // Once the transient read failure clears, reads and writes recover with existing entries intact.
    injectedError = null
    expect(await storage.get('demo', 'existing')).toBe('important')
    await storage.set('demo', 'other', 'new')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      existing: 'important',
      count: 42,
      other: 'new',
    })
  })

  it('rejects real filesystem EISDIR and unreadable file permissions without overwriting', async () => {
    const dirTarget = path.join(root, 'dir-plugin')
    await mkdir(dirTarget)
    await mkdir(path.join(dirTarget, STORAGE_FILE))
    const logs: { level: string; message: string }[] = []
    const storage = new PluginStorage(
      (id) => path.join(root, id),
      (level, message) => logs.push({ level, message }),
    )

    await expect(storage.get('dir-plugin', 'k')).rejects.toThrow(/Could not read storage/)
    await expect(storage.set('dir-plugin', 'k', 'v')).rejects.toThrow(/Could not read storage/)
    expect(await readdir(dirTarget)).toEqual([STORAGE_FILE])

    // On non-root POSIX environments, verify real chmod 0o000 EACCES behavior as well.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = path.join(root, 'demo', STORAGE_FILE)
      const original = JSON.stringify({ secret: 'keep-me' })
      await writeFile(locked, original, 'utf8')
      await chmod(locked, 0o000)

      await expect(storage.get('demo', 'secret')).rejects.toThrow(/Could not read storage/)
      await expect(storage.set('demo', 'another', 'v')).rejects.toThrow(/Could not read storage/)
      await expect(storage.delete('demo', 'secret')).rejects.toThrow(/Could not read storage/)

      await chmod(locked, 0o600)
      expect(await readFile(locked, 'utf8')).toBe(original)
      expect(await storage.get('demo', 'secret')).toBe('keep-me')
    }
  })

  it.each([
    ['truncated JSON', '{"existing": "keep"'],
    ['empty file', ''],
    ['JSON array', '["not", "an", "object"]'],
    ['JSON null', 'null'],
    ['JSON primitive', '42'],
  ])(
    'rejects corrupt storage (%s) without caching {} and blocks subsequent overwrites',
    async (_label, content) => {
      const file = path.join(root, 'demo', STORAGE_FILE)
      await writeFile(file, content, 'utf8')
      const logs: { level: string; message: string }[] = []
      const storage = new PluginStorage(
        (id) => path.join(root, id),
        (level, message) => logs.push({ level, message }),
      )

      await expect(storage.get('demo', 'existing')).rejects.toThrow(/corrupt/)
      await expect(storage.keys('demo')).rejects.toThrow(/corrupt/)
      await expect(storage.set('demo', 'newKey', 'value')).rejects.toThrow(/corrupt/)
      await expect(storage.delete('demo', 'existing')).rejects.toThrow(/corrupt/)

      // Existing corrupt file must remain intact and no temp file should linger.
      expect(await readFile(file, 'utf8')).toBe(content)
      expect(await readdir(path.join(root, 'demo'))).toEqual([STORAGE_FILE])
      expect(logs.some((entry) => entry.level === 'warn')).toBe(true)
    },
  )

  it('refuses a first-operation write when storage.json on disk is corrupt', async () => {
    const file = path.join(root, 'demo', STORAGE_FILE)
    await writeFile(file, '{corrupt', 'utf8')
    const storage = new PluginStorage(
      (id) => path.join(root, id),
      () => {},
    )

    await expect(storage.set('demo', 'k', 'v')).rejects.toThrow(/corrupt/)
    expect(await readFile(file, 'utf8')).toBe('{corrupt')
    expect(await readdir(path.join(root, 'demo'))).toEqual([STORAGE_FILE])
  })
})
