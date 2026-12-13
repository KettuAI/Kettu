import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findHolder } from './outside-sessions'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-outside-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('findHolder', () => {
  it('skips own PIDs before probing liveness or reading session files', async () => {
    const dir = await tempDir()
    // Even if the file is a directory (which would fail readFile) or claims a non-sdk entrypoint,
    // own PIDs are skipped before calling isAlive or touching the filesystem.
    await mkdir(path.join(dir, '4242.json'))
    await writeFile(
      path.join(dir, '4243.json'),
      JSON.stringify({ pid: 4243, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )

    const probed: number[] = []
    const holder = await findHolder(
      dir,
      'sess-1',
      (pid) => {
        probed.push(pid)
        return true
      },
      new Set([4242, 4243]),
    )

    expect(holder).toBeNull()
    expect(probed).toEqual([])
  })

  it('finds an external holder while skipping own, dead, and sdk-entrypoint PIDs', async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '1001.json'),
      JSON.stringify({ pid: 1001, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )
    await writeFile(
      path.join(dir, '1002.json'),
      JSON.stringify({ pid: 1002, sessionId: 'sess-1', entrypoint: 'cli', status: 'idle' }),
    )
    await writeFile(
      path.join(dir, '1003.json'),
      JSON.stringify({ pid: 1003, sessionId: 'sess-1', entrypoint: 'sdk-ts', status: 'busy' }),
    )
    await writeFile(
      path.join(dir, '1004.json'),
      JSON.stringify({ pid: 1004, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )

    const probed: number[] = []
    const alivePids = new Set([1001, 1003, 1004])
    const holder = await findHolder(
      dir,
      'sess-1',
      (pid) => {
        probed.push(pid)
        return alivePids.has(pid)
      },
      new Set([1001]),
    )

    expect(holder).toEqual({ pid: 1004, entrypoint: 'cli', busy: true })
    expect(probed).not.toContain(1001)
  })

  it('skips entries whose inner pid belongs to Kettu even when filename pid differs', async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '2000.json'),
      JSON.stringify({ pid: 2001, sessionId: 'sess-1', entrypoint: 'cli', status: 'idle' }),
    )

    const holder = await findHolder(dir, 'sess-1', () => true, new Set([2001]))
    expect(holder).toBeNull()
  })
})
