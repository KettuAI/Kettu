import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { BOT_ZIP_LIMITS, declaredZipEntrySize, openZip } from './zip-reader'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-reader-'))
  tempDirs.push(dir)
  return dir
}

async function writeZip(
  dir: string,
  name: string,
  files: Record<string, string | Buffer>,
  compression: 'DEFLATE' | 'STORE' = 'DEFLATE',
): Promise<string> {
  const zip = new JSZip()
  for (const [entryName, content] of Object.entries(files)) {
    zip.file(entryName, content)
  }
  const zipPath = path.join(dir, name)
  await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', compression }))
  return zipPath
}

/** Finds the byte offset of an entry's payload right after its local file header. */
function findLocalPayloadOffset(raw: Buffer, entryName: string): number {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const localSig = Buffer.from([0x50, 0x4b, 0x03, 0x04])
  let pos = 0
  while (true) {
    const at = raw.indexOf(localSig, pos)
    if (at < 0 || at + 30 > raw.length) throw new Error(`Entry ${entryName} not found`)
    const nameLen = raw.readUInt16LE(at + 26)
    const extraLen = raw.readUInt16LE(at + 28)
    const candidate = raw.subarray(at + 30, at + 30 + nameLen)
    if (candidate.equals(nameBuf)) {
      return at + 30 + nameLen + extraLen
    }
    pos = at + 4
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('openZip streaming CRC32 verification (#13013)', () => {
  it('accepts valid DEFLATE, STORE, high-bit CRC32, and 0-byte entries', async () => {
    const dir = await makeTempDir()
    const deflateZip = await writeZip(dir, 'valid-deflate.zip', {
      'space/totals.txt': 'Order total: 100 USD',
      'space/empty.txt': '',
      'space/high-bit-crc.txt': 'a'.repeat(1024),
    })
    const reader = await openZip(deflateZip)
    const totals = reader.entries.find((e) => e.name === 'space/totals.txt')!
    const empty = reader.entries.find((e) => e.name === 'space/empty.txt')!
    const highBit = reader.entries.find((e) => e.name === 'space/high-bit-crc.txt')!

    expect(declaredZipEntrySize(totals)).toBe(20)
    expect((await reader.read(totals)).toString('utf8')).toBe('Order total: 100 USD')
    expect((await reader.read(empty)).toString('utf8')).toBe('')
    expect(await reader.verify(highBit)).toBe(1024)

    const storeZip = await writeZip(
      dir,
      'valid-store.zip',
      { 'space/a.txt': 'hello world' },
      'STORE',
    )
    const storeReader = await openZip(storeZip)
    expect((await storeReader.read(storeReader.entries[0]!)).toString('utf8')).toBe('hello world')
  })

  it('rejects a bit-flipped DEFLATE entry that still inflates to the original byte length', async () => {
    const dir = await makeTempDir()
    const zipPath = await writeZip(dir, 'damaged.zip', {
      'space/totals.txt': 'Order total: 100 USD',
    })
    const raw = await readFile(zipPath)
    const payloadAt = findLocalPayloadOffset(raw, 'space/totals.txt')
    // Flip bit 0x02 in compressed byte 14 (reproducing the issue #13013 corruption case).
    raw[payloadAt + 14] ^= 0x02
    await writeFile(zipPath, raw)

    const reader = await openZip(zipPath)
    const entry = reader.entries[0]!
    await expect(reader.read(entry)).rejects.toThrow(/space\/totals\.txt.*CRC32/i)
    await expect(reader.verify(entry)).rejects.toThrow(/space\/totals\.txt.*CRC32/i)
  })

  it('rejects a corrupted STORE entry and a 0-byte entry with non-zero central CRC32', async () => {
    const dir = await makeTempDir()
    const storeZip = await writeZip(
      dir,
      'damaged-store.zip',
      { 'space/totals.txt': 'Order total: 100 USD' },
      'STORE',
    )
    const rawStore = await readFile(storeZip)
    const payloadAt = findLocalPayloadOffset(rawStore, 'space/totals.txt')
    rawStore[payloadAt + 13] ^= 0x02 // '1' (0x31) -> '3' (0x33)
    await writeFile(storeZip, rawStore)

    const reader = await openZip(storeZip)
    await expect(reader.read(reader.entries[0]!)).rejects.toThrow(/space\/totals\.txt.*CRC32/i)

    // Tamper CRC32 of a 0-byte entry in the central directory.
    const emptyZip = await writeZip(dir, 'damaged-empty.zip', { 'space/empty.txt': '' })
    const rawEmpty = await readFile(emptyZip)
    const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02])
    let pos = 0
    while (true) {
      const at = rawEmpty.indexOf(centralSig, pos)
      if (at < 0 || at + 46 > rawEmpty.length) break
      const nameLen = rawEmpty.readUInt16LE(at + 28)
      const name = rawEmpty.subarray(at + 46, at + 46 + nameLen).toString('utf8')
      if (name === 'space/empty.txt') {
        rawEmpty.writeUInt32LE(0xdeadbeef, at + 16)
        break
      }
      pos = at + 46
    }
    await writeFile(emptyZip, rawEmpty)

    await expect(openZip(emptyZip)).rejects.toThrow(/space\/empty\.txt.*CRC32/i)
  })

  it('enforces per-entry and cumulative inflation limits before CRC verification finishes', async () => {
    const dir = await makeTempDir()
    const KB = 1024
    const zipPath = await writeZip(dir, 'limits.zip', {
      a: Buffer.alloc(300 * KB),
      b: Buffer.alloc(80 * KB),
      c: Buffer.alloc(80 * KB),
    })
    const reader = await openZip(zipPath, {
      ...BOT_ZIP_LIMITS,
      entryBytes: 100 * KB,
      totalBytes: 250 * KB,
    })
    const [a, b, c] = reader.entries
    await expect(reader.read(a!)).rejects.toMatchObject({ limit: 'entry' })
    expect(reader.inflatedBytes()).toBeLessThan(200 * KB)
    expect((await reader.read(b!)).byteLength).toBe(80 * KB)
    await expect(reader.read(c!)).rejects.toMatchObject({ limit: 'total' })
  })
})
