import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { extractBotWorkspaceFilesFromTarget, inspectOfflineMigrationTarget } from './offline-import'
import { BOT_ZIP_LIMITS } from './zip-reader'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-offline-import-'))
  tempDirs.push(dir)
  return dir
}

async function writeBotZip(
  dir: string,
  filename: string,
  files: Record<string, string | Buffer>,
): Promise<string> {
  const zip = new JSZip()
  for (const [entryPath, content] of Object.entries(files)) {
    zip.file(entryPath, content)
  }
  const zipPath = path.join(dir, filename)
  await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
  return zipPath
}

function findLocalPayloadOffset(raw: Buffer, entryName: string): number {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const localSig = Buffer.from([0x50, 0x4b, 0x03, 0x04])
  let pos = 0
  while (true) {
    const at = raw.indexOf(localSig, pos)
    if (at < 0 || at + 30 > raw.length) throw new Error(`Entry ${entryName} not found`)
    const nameLen = raw.readUInt16LE(at + 26)
    const extraLen = raw.readUInt16LE(at + 28)
    if (raw.subarray(at + 30, at + 30 + nameLen).equals(nameBuf)) {
      return at + 30 + nameLen + extraLen
    }
    pos = at + 4
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Bot ZIP preview & extraction CRC32 and size limits (#13013, #13014)', () => {
  it('rejects a damaged Bot ZIP entry with CRC32 mismatch in both preview and extraction (#13013)', async () => {
    const dir = await makeTempDir()
    const zipPath = await writeBotZip(dir, 'damaged-bot.zip', {
      'ROLE.md': '# Billing Bot\n',
      'space/totals.txt': 'Order total: 100 USD',
    })
    const raw = await readFile(zipPath)
    const payloadAt = findLocalPayloadOffset(raw, 'space/totals.txt')
    raw[payloadAt + 14] ^= 0x02
    await writeFile(zipPath, raw)

    await expect(inspectOfflineMigrationTarget(zipPath)).rejects.toThrow(
      /space\/totals\.txt.*CRC32/i,
    )
    await expect(extractBotWorkspaceFilesFromTarget(zipPath, 'Billing Bot')).rejects.toThrow(
      /space\/totals\.txt.*CRC32/i,
    )
  })

  it('flags oversized workspace files (> 2 MiB) during Bot ZIP preview matching folder preview, while allowing exact 2 MiB (#13014)', async () => {
    const dir = await makeTempDir()
    const limit = BOT_ZIP_LIMITS.entryBytes // 2 MiB (2,097,152 bytes)

    // 1. Oversized single workspace file (2 MiB + 1 byte) in both ZIP and unpacked folder.
    const oversizedBuf = Buffer.alloc(limit + 1, 0)
    const oversizedZip = await writeBotZip(dir, 'oversized-bot.zip', {
      'ROLE.md': '# Oversized Bot\n',
      'bot.json': JSON.stringify({ name: 'Oversized Bot', handle: 'oversized-bot' }),
      'space/sample.bin': oversizedBuf,
    })
    const oversizedFolder = path.join(dir, 'oversized-bot-folder')
    await mkdir(path.join(oversizedFolder, 'space'), { recursive: true })
    await writeFile(path.join(oversizedFolder, 'ROLE.md'), '# Oversized Bot\n')
    await writeFile(
      path.join(oversizedFolder, 'bot.json'),
      JSON.stringify({ name: 'Oversized Bot', handle: 'oversized-bot' }),
    )
    await writeFile(path.join(oversizedFolder, 'space', 'sample.bin'), oversizedBuf)

    const [zipPreview, folderPreview] = await Promise.all([
      inspectOfflineMigrationTarget(oversizedZip),
      inspectOfflineMigrationTarget(oversizedFolder),
    ])

    expect(zipPreview.plan.bots[0]?.workspaceFileCount).toBe(0)
    expect(folderPreview.plan.bots[0]?.workspaceFileCount).toBe(0)
    expect(zipPreview.plan.skipped).toEqual([
      {
        source: 'orca',
        category: 'unsupported',
        label: 'Oversized Bot/space/sample.bin',
        reason: expect.stringMatching(/2 MB/),
        path: 'sample.bin',
      },
    ])
    expect(folderPreview.plan.skipped).toEqual(zipPreview.plan.skipped)

    // 2. Spoofed central directory header claiming 10 bytes for an oversized (2 MiB + 1) file
    // is still caught during streaming verification in preview.
    const spoofedZip = path.join(dir, 'spoofed-oversized.zip')
    const raw = Buffer.from(await readFile(oversizedZip))
    const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02])
    let pos = 0
    while (true) {
      const at = raw.indexOf(centralSig, pos)
      if (at < 0 || at + 46 > raw.length) break
      const nameLen = raw.readUInt16LE(at + 28)
      const name = raw.subarray(at + 46, at + 46 + nameLen).toString('utf8')
      if (name === 'space/sample.bin') raw.writeUInt32LE(10, at + 24)
      pos = at + 46
    }
    await writeFile(spoofedZip, raw)
    const spoofedPreview = await inspectOfflineMigrationTarget(spoofedZip)
    expect(spoofedPreview.plan.bots[0]?.workspaceFileCount).toBe(0)
    expect(spoofedPreview.plan.skipped).toHaveLength(1)
    expect(spoofedPreview.plan.skipped[0]).toMatchObject({
      category: 'unsupported',
      path: 'sample.bin',
    })

    // 3. Exact 2 MiB boundary control is accepted in both preview and extraction.
    const exactZip = await writeBotZip(dir, 'exact-boundary.zip', {
      'ROLE.md': '# Exact Bot\n',
      'space/sample.bin': Buffer.alloc(limit, 0),
    })
    const exactPreview = await inspectOfflineMigrationTarget(exactZip)
    expect(exactPreview.plan.bots[0]?.workspaceFileCount).toBe(1)
    expect(exactPreview.plan.skipped).toEqual([])
    const exactExtracted = await extractBotWorkspaceFilesFromTarget(exactZip, 'Exact Bot')
    expect(exactExtracted.files).toHaveLength(1)
    expect(exactExtracted.skipped).toEqual([])
  })
})
