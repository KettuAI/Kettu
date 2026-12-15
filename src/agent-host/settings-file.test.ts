import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const hooks = vi.hoisted(() => ({
  onWriteFile: null as
    | ((
        realWriteFile: typeof import('node:fs/promises').writeFile,
        target: Parameters<typeof import('node:fs/promises').writeFile>[0],
        data: Parameters<typeof import('node:fs/promises').writeFile>[1],
        options: Parameters<typeof import('node:fs/promises').writeFile>[2],
      ) => Promise<void>)
    | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: async (
      target: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (hooks.onWriteFile) {
        await hooks.onWriteFile(actual.writeFile, target, data, options)
        return
      }
      await actual.writeFile(target, data, options)
    },
  }
})

import {
  uniqueAtomicTempPath,
  withSettingsFileLock,
  writeSettings,
  writeTextAtomic,
} from './settings-file'
import { CONNECT_FILE, writeConnectFile } from './marketplace/mcp-terminal'

describe('settings-file atomic writes (#6159)', () => {
  let dir: string

  beforeEach(async () => {
    hooks.onWriteFile = null
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-settings-file-'))
  })

  afterEach(async () => {
    hooks.onWriteFile = null
    await rm(dir, { recursive: true, force: true })
  })

  it('gives every concurrent writeSettings call its own temp file and commits its own snapshot', async () => {
    const file = path.join(dir, 'settings.json')
    const firstWritten = deferred()
    const secondWritten = deferred()
    const firstMayRename = deferred()
    const secondMayRename = deferred()
    const tempTargets: string[] = []

    hooks.onWriteFile = async (realWriteFile, target, data, options) => {
      tempTargets.push(String(target))
      await realWriteFile(target, data, options)
      const parsed = JSON.parse(String(data)) as { marker: string }
      if (parsed.marker === 'A') {
        firstWritten.resolve()
        await firstMayRename.promise
      } else if (parsed.marker === 'B') {
        secondWritten.resolve()
        await secondMayRename.promise
      }
    }

    const writeA = writeSettings(file, { marker: 'A' })
    await firstWritten.promise

    const writeB = writeSettings(file, { marker: 'B' })
    await secondWritten.promise

    // Both concurrent writes staged into distinct temporary files.
    expect(tempTargets).toHaveLength(2)
    expect(tempTargets[0]).not.toBe(tempTargets[1])

    // Writer A renames first and must commit A's snapshot rather than B's.
    firstMayRename.resolve()
    await writeA
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ marker: 'A' })

    // Writer B renames next without ENOENT and commits B's snapshot cleanly.
    secondMayRename.resolve()
    await writeB
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ marker: 'B' })
    expect(await readdir(dir)).toEqual(['settings.json'])
  })

  it('produces distinct temp paths within the same tick and leaves no stale temp files', async () => {
    const file = path.join(dir, 'config.json')
    const paths = new Set(Array.from({ length: 20 }, () => uniqueAtomicTempPath(file)))
    expect(paths.size).toBe(20)

    await Promise.all([
      writeTextAtomic(file, 'first\n'),
      writeTextAtomic(file, 'second\n'),
      writeTextAtomic(file, 'third\n'),
    ])
    expect(await readdir(dir)).toEqual(['config.json'])
  })

  it('uses distinct temp files for concurrent sibling writeConnectFile calls', async () => {
    const firstWritten = deferred()
    const secondWritten = deferred()
    const firstMayRename = deferred()
    const secondMayRename = deferred()
    const tempTargets: string[] = []

    hooks.onWriteFile = async (realWriteFile, target, data, options) => {
      tempTargets.push(String(target))
      await realWriteFile(target, data, options)
      const text = String(data)
      if (text.includes('key=key-a')) {
        firstWritten.resolve()
        await firstMayRename.promise
      } else if (text.includes('key=key-b')) {
        secondWritten.resolve()
        await secondMayRename.promise
      }
    }

    const writeA = writeConnectFile(dir, 'http://127.0.0.1:1001', 'key-a')
    await firstWritten.promise
    const writeB = writeConnectFile(dir, 'http://127.0.0.1:1002', 'key-b')
    await secondWritten.promise

    expect(tempTargets).toHaveLength(2)
    expect(tempTargets[0]).not.toBe(tempTargets[1])

    firstMayRename.resolve()
    await writeA
    expect(await readFile(path.join(dir, CONNECT_FILE), 'utf8')).toContain('key=key-a')

    secondMayRename.resolve()
    await writeB
    expect(await readFile(path.join(dir, CONNECT_FILE), 'utf8')).toContain('key=key-b')
    expect(await readdir(dir)).toEqual([CONNECT_FILE])
  })

  it('serializes per-file read-modify-write work with withSettingsFileLock without poisoning after errors', async () => {
    const file = path.join(dir, 'locked.json')
    const order: string[] = []
    const gate = deferred()

    const first = withSettingsFileLock(file, async () => {
      order.push('first-start')
      await gate.promise
      order.push('first-fail')
      throw new Error('boom')
    })
    const second = withSettingsFileLock(file, async () => {
      order.push('second-run')
      return 'ok'
    })

    gate.resolve()
    await expect(first).rejects.toThrow('boom')
    expect(await second).toBe('ok')
    expect(order).toEqual(['first-start', 'first-fail', 'second-run'])
  })
})
