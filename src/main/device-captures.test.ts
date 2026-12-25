import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureName, saveCapture } from './device-captures'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('device captures', () => {
  it('keeps capture filenames within 255 UTF-8 bytes including date, extension, and collision suffix', async () => {
    const now = new Date(2026, 11, 26, 3, 24, 8)
    const longCjk = '\u6f22'.repeat(85)
    const longEmoji = '\u{1f98a}'.repeat(100)

    for (const device of [longCjk, longEmoji, 'a'.repeat(256)]) {
      const name = captureName(device, 'webm', now)
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255)
      // Reserve headroom for collision numbering up to " 1000".
      const withMaxCollision = name.replace(/\.webm$/, ' 1000.webm')
      expect(Buffer.byteLength(withMaxCollision, 'utf8')).toBeLessThanOrEqual(255)
      expect(name.isWellFormed()).toBe(true)
    }

    const folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-capture-'))
    dirs.push(folder)
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const first = await saveCapture(folder, longCjk, 'png', payload)
    const second = await saveCapture(folder, longCjk, 'png', payload)
    expect(first).not.toBe(second)
    expect((await readdir(folder)).length).toBe(2)
  })
})
