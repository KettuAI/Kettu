// Unit tests for persisted ZCode synthetic-to-remote session ID mappings.

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseZCodeSessionMap, zcodeSessionMapFile, ZCodeSessionStore } from './session-store'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('zcodeSessionMapFile', () => {
  it('shards by normalized data base dir across POSIX and Windows paths', () => {
    const kettuDir = '/kettu/extensions/zcode'
    const posixA = zcodeSessionMapFile(kettuDir, '/home/alice/', 'linux')
    const posixB = zcodeSessionMapFile(kettuDir, '/home/alice', 'linux')
    const posixOther = zcodeSessionMapFile(kettuDir, '/home/alice/work', 'linux')
    expect(posixA).toBe(posixB)
    expect(posixA).not.toBe(posixOther)

    const winA = zcodeSessionMapFile(kettuDir, 'C:\\Users\\Alice\\Work\\', 'win32')
    const winB = zcodeSessionMapFile(kettuDir, 'c:\\users\\alice\\work', 'win32')
    const winOther = zcodeSessionMapFile(kettuDir, 'C:\\Users\\Alice\\Other', 'win32')
    expect(winA).toBe(winB)
    expect(winA).not.toBe(winOther)
  })
})

describe('parseZCodeSessionMap', () => {
  it('rejects non-object sessions and filters blank or non-string entries safely', () => {
    expect(parseZCodeSessionMap({ sessions: null })).toBe('sessions is not an object')
    expect(parseZCodeSessionMap({ sessions: [] })).toBe('sessions is not an object')

    const parsed = parseZCodeSessionMap({
      sessions: {
        'zcode-1': ' remote-1 ',
        'zcode-empty': '   ',
        'zcode-num': 42,
        '   ': 'ignored',
      },
    })
    expect(typeof parsed).toBe('object')
    if (typeof parsed !== 'string') {
      expect(Object.entries(parsed.sessions)).toEqual([['zcode-1', 'remote-1']])
    }
  })
})

describe('ZCodeSessionStore', () => {
  it('persists, updates, and deletes mappings atomically across reloads', async () => {
    const root = await makeTempDir()
    const file = zcodeSessionMapFile(path.join(root, 'ext'), path.join(root, 'home'), 'darwin')
    const logs: string[] = []
    const log = (_level: 'info' | 'warn' | 'error', message: string): void => {
      logs.push(message)
    }

    const store1 = new ZCodeSessionStore(file, log)
    await store1.load()
    await Promise.all([store1.set('zcode-a', 'remote-a'), store1.set('zcode-b', 'remote-b')])

    if (process.platform !== 'win32') {
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    }

    // Reload from disk in a fresh store instance.
    const store2 = new ZCodeSessionStore(file, log)
    expect(await store2.get('zcode-a')).toBe('remote-a')
    expect(await store2.get('zcode-b')).toBe('remote-b')

    // Update one entry and delete the other.
    await store2.set('zcode-a', 'remote-a2')
    await store2.delete('zcode-b')

    const store3 = new ZCodeSessionStore(file, log)
    expect(await store3.get('zcode-a')).toBe('remote-a2')
    expect(await store3.get('zcode-b')).toBeNull()
    expect(logs).toEqual([])
  })

  it('preserves mutations issued before initial load completes', async () => {
    const root = await makeTempDir()
    const file = zcodeSessionMapFile(path.join(root, 'ext'), path.join(root, 'home'), 'darwin')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sessions: {
          'zcode-keep': 'remote-keep',
          'zcode-overwrite': 'remote-old',
          'zcode-delete': 'remote-delete',
        },
      }),
      'utf8',
    )

    const store = new ZCodeSessionStore(file, () => {})
    // Mutate without awaiting load() first.
    const p1 = store.set('zcode-overwrite', 'remote-new')
    const p2 = store.delete('zcode-delete')
    const p3 = store.set('zcode-added', 'remote-added')
    await Promise.all([p1, p2, p3])

    const reloaded = new ZCodeSessionStore(file, () => {})
    expect(await reloaded.get('zcode-keep')).toBe('remote-keep')
    expect(await reloaded.get('zcode-overwrite')).toBe('remote-new')
    expect(await reloaded.get('zcode-delete')).toBeNull()
    expect(await reloaded.get('zcode-added')).toBe('remote-added')
  })

  it('recovers from corrupt JSON and leaves newer schema versions untouched', async () => {
    const root = await makeTempDir()
    const corruptFile = zcodeSessionMapFile(path.join(root, 'ext-corrupt'), root, 'darwin')
    await mkdir(path.dirname(corruptFile), { recursive: true })
    await writeFile(corruptFile, '{not valid json', 'utf8')

    const corruptLogs: string[] = []
    const store1 = new ZCodeSessionStore(corruptFile, (_level, msg) => corruptLogs.push(msg))
    expect(await store1.get('zcode-1')).toBeNull()
    expect(corruptLogs.length).toBeGreaterThan(0)
    await store1.set('zcode-1', 'remote-1')

    const reloaded1 = new ZCodeSessionStore(corruptFile, () => {})
    expect(await reloaded1.get('zcode-1')).toBe('remote-1')

    // Newer version must stay read-only on disk while in-memory lookups still work.
    const newerFile = zcodeSessionMapFile(path.join(root, 'ext-newer'), root, 'darwin')
    await mkdir(path.dirname(newerFile), { recursive: true })
    const newerPayload = JSON.stringify({ version: 99, sessions: { 'zcode-x': 'remote-x' } })
    await writeFile(newerFile, newerPayload, 'utf8')

    const store2 = new ZCodeSessionStore(newerFile, () => {})
    await store2.set('zcode-local', 'remote-local')
    expect(await store2.get('zcode-local')).toBe('remote-local')
    expect(await readFile(newerFile, 'utf8')).toBe(newerPayload)
  })
})
