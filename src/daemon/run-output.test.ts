// Unit tests for macOS launchd `service-output.log` in-place size capping.

import fs from 'node:fs'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { trimServiceOutputLog } from './run-output'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-service-output-'))
  tempDirs.push(dir)
  return dir
}

describe('trimServiceOutputLog', () => {
  it('does nothing when the file does not exist', async () => {
    const dir = await makeTempDir()
    const missing = path.join(dir, 'service-output.log')

    await expect(trimServiceOutputLog(missing, { maxBytes: 1024 })).resolves.toBe(false)
    await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('leaves the file untouched when its size does not exceed maxBytes', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'service-output.log')
    const content = 'line-1\nline-2\n'
    await writeFile(file, content, 'utf8')
    const before = await stat(file)

    await expect(
      trimServiceOutputLog(file, { maxBytes: Buffer.byteLength(content, 'utf8') }),
    ).resolves.toBe(false)

    const after = await stat(file)
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(before.size)
    expect(await readFile(file, 'utf8')).toBe(content)
  })

  it('truncates in place while preserving inode, keeping the latest tail, and allowing clean O_APPEND writes', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'service-output.log')
    const lines = Array.from(
      { length: 120 },
      (_, i) => `warn-${String(i).padStart(4, '0')} ${'x'.repeat(60)}\n`,
    )
    const initial = lines.join('')
    await writeFile(file, initial, 'utf8')

    // Simulate launchd keeping stdout/stderr open on the same inode with O_APPEND.
    const appendFd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND)
    try {
      const before = await stat(file)
      const maxBytes = 4096
      const keepBytes = 2048

      await expect(trimServiceOutputLog(file, { maxBytes, keepBytes })).resolves.toBe(true)

      const afterTrim = await stat(file)
      expect(afterTrim.ino).toBe(before.ino)
      expect(afterTrim.size).toBeGreaterThan(0)
      expect(afterTrim.size).toBeLessThanOrEqual(keepBytes)

      const trimmedText = await readFile(file, 'utf8')
      expect(trimmedText.startsWith('warn-')).toBe(true)
      expect(trimmedText).not.toContain('warn-0000')
      expect(trimmedText).toContain('warn-0119')

      // Subsequent O_APPEND writes must land immediately after the retained tail without NUL holes.
      const appended = 'post-trim-line\n'
      fs.writeSync(appendFd, appended)

      const raw = await readFile(file)
      expect(raw.includes(0)).toBe(false)
      expect(raw.length).toBe(afterTrim.size + Buffer.byteLength(appended, 'utf8'))
      expect(raw.toString('utf8').endsWith(`warn-0119 ${'x'.repeat(60)}\n${appended}`)).toBe(true)
    } finally {
      fs.closeSync(appendFd)
    }
  })

  it('never follows or modifies symlinks', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'real.log')
    const link = path.join(dir, 'service-output.log')
    const payload = 'a'.repeat(4096)
    await writeFile(target, payload, 'utf8')
    await symlink(target, link)

    await expect(trimServiceOutputLog(link, { maxBytes: 512 })).resolves.toBe(false)
    expect(await readFile(target, 'utf8')).toBe(payload)
  })
})
