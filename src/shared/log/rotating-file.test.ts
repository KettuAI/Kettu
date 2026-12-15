// Unit tests for RotatingFile and pruneLogFolder: ensures active open log files are not unlinked
// during pruning and that POSIX external/cross-process unlinks reopen cleanly without losing writes.

import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pruneLogFolder, RotatingFile } from './rotating-file'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-rotating-file-'))
  tempDirs.push(dir)
  return dir
}

describe('RotatingFile and pruneLogFolder (#6160)', () => {
  it('does not unlink an active open writer during size or age pruning and keeps subsequent writes readable', async () => {
    const root = await makeTempDir()
    for (const kind of ['within-budget', 'size-prune', 'age-prune'] as const) {
      const folder = path.join(root, kind)
      const writer = new RotatingFile({ dir: folder, name: 'active', maxBytes: 4096, files: 3 })
      try {
        writer.write('before\n')
        await writer.flush()
        if (kind === 'age-prune') {
          await utimes(writer.path, new Date(0), new Date(0))
        }
        await pruneLogFolder(folder, {
          now: Date.now(),
          maxAgeMs: kind === 'age-prune' ? 1000 : 1e15,
          verbosePrefix: 'verbose-',
          verboseAgeMs: 1e15,
          maxFolderBytes: kind === 'size-prune' ? 1 : 4096,
        })
        writer.write('after\n')
        await writer.flush()
        expect(await readFile(writer.path, 'utf8')).toBe('before\nafter\n')
      } finally {
        await writer.close()
      }
    }
  })

  it('prunes closed log files normally and prefers rotated archives over base logs during size pruning', async () => {
    const folder = await makeTempDir()
    const writer = new RotatingFile({ dir: folder, name: 'closed', maxBytes: 4096, files: 3 })
    writer.write('old-line\n')
    await writer.flush()
    await writer.close()

    await utimes(writer.path, new Date(0), new Date(0))
    await pruneLogFolder(folder, {
      now: Date.now(),
      maxAgeMs: 1000,
      verbosePrefix: 'verbose-',
      verboseAgeMs: 1e15,
      maxFolderBytes: 4096,
    })
    await expect(readFile(writer.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    // Rotated archive (`host.1.log`) is pruned ahead of an older unrotated base file (`other.log`).
    const otherBase = path.join(folder, 'other.log')
    const rotated = path.join(folder, 'host.1.log')
    await writeFile(otherBase, 'x'.repeat(100))
    await writeFile(rotated, 'y'.repeat(100))
    const now = Date.now()
    await utimes(otherBase, new Date(now - 20_000), new Date(now - 20_000))
    await utimes(rotated, new Date(now - 5_000), new Date(now - 5_000))

    await pruneLogFolder(folder, {
      now,
      maxAgeMs: 1e15,
      verbosePrefix: 'verbose-',
      verboseAgeMs: 1e15,
      maxFolderBytes: 120,
    })
    await expect(readFile(rotated, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(otherBase, 'utf8')).toBe('x'.repeat(100))
  })

  it('respects explicit exclude paths in pruneLogFolder', async () => {
    const folder = await makeTempDir()
    const kept = path.join(folder, 'external-active.log')
    const removed = path.join(folder, 'stale.log')
    await writeFile(kept, 'keep\n')
    await writeFile(removed, 'drop\n')
    await utimes(kept, new Date(0), new Date(0))
    await utimes(removed, new Date(0), new Date(0))

    await pruneLogFolder(folder, {
      now: Date.now(),
      maxAgeMs: 1000,
      verbosePrefix: 'verbose-',
      verboseAgeMs: 1e15,
      maxFolderBytes: 1,
      exclude: new Set([kept]),
    })
    expect(await readFile(kept, 'utf8')).toBe('keep\n')
    await expect(readFile(removed, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reopens cleanly after an external or cross-process unlink or file replacement on flush and flushSync', async () => {
    const folder = await makeTempDir()
    const writer = new RotatingFile({ dir: folder, name: 'agent-host', maxBytes: 4096, files: 3 })
    try {
      writer.write('before\n')
      await writer.flush()
      expect(await readFile(writer.path, 'utf8')).toBe('before\n')

      // Simulate another process unlinking the active pathname on Linux/macOS.
      await rm(writer.path, { force: true })
      writer.write('after-unlink\n')
      await writer.flush()
      expect(await readFile(writer.path, 'utf8')).toBe('after-unlink\n')

      // Simulate another process replacing the pathname with a different inode.
      await rm(writer.path, { force: true })
      await writeFile(writer.path, 'replaced\n')
      writer.write('after-replace\n')
      await writer.flush()
      expect(await readFile(writer.path, 'utf8')).toBe('replaced\nafter-replace\n')

      // Simulate external unlink immediately before an exit flushSync().
      await rm(writer.path, { force: true })
      writer.write('fatal-exit\n')
      writer.flushSync()
      expect(await readFile(writer.path, 'utf8')).toBe('fatal-exit\n')
    } finally {
      await writer.close()
    }
  })
})
