import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockUserDataDir = tmpdir()

vi.mock('electron', () => ({
  app: {
    getPath: () => mockUserDataDir,
  },
  dialog: {
    showSaveDialog: vi.fn(),
  },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))

const { ReportError, Reports } = await import('./report')

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-report-main-'))
  tempDirs.push(dir)
  mockUserDataDir = dir
  return dir
}

function makeReports(
  folder: string,
  limits?: ConstructorParameters<typeof Reports>[2],
): InstanceType<typeof Reports> {
  return new Reports(
    {
      build: async () => ({ ok: false, reason: 'failed', message: 'unused' }),
      parent: () => ({}),
      settings: () => ({}) as never,
      setVerbose: () => {},
      verboseUntil: () => null,
      onRecording: () => {},
      onRecorded: () => {},
      submit: async () => ({ ok: true, id: 'KR-ABCDEF' }),
      about: async () => ({ version: '0.1.0', system: 'darwin' }),
    },
    folder,
    limits,
  )
}

async function makeZipBuffer(
  entries: Record<string, string | Buffer>,
  compression: 'DEFLATE' | 'STORE' = 'DEFLATE',
): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(entries)) {
    zip.file(name, content)
  }
  return zip.generateAsync({ type: 'nodebuffer', compression })
}

/** Rewrites the declared uncompressed size in matching central directory headers of a ZIP buffer. */
function patchCentralUncompressedSizes(
  raw: Buffer,
  declaredSize: number,
  onlyEntry?: string,
): Buffer {
  const copy = Buffer.from(raw)
  const sig = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  let offset = 0
  while (true) {
    const at = copy.indexOf(sig, offset)
    if (at < 0 || at + 46 > copy.length) break
    const nameLen = copy.readUInt16LE(at + 28)
    const name = copy.subarray(at + 46, at + 46 + nameLen).toString('utf8')
    if (!name.endsWith('/') && (onlyEntry === undefined || name === onlyEntry)) {
      copy.writeUInt32LE(declaredSize >>> 0, at + 24)
    }
    offset = at + 46
  }
  return copy
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Reports.adopt and Reports.view bounded streaming inflation (#12973)', () => {
  it('adopts a valid remote report bundle and views text, binary, and image entries', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const zipBuf = await makeZipBuffer({
      'report.json': '{"ok":true}\n',
      'logs/empty.log': '',
      'screenshot.png': pngBytes,
      'crash/minidump.dmp': Buffer.from('MDMP'),
    })

    const prepared = await reports.adopt(zipBuf.toString('base64'))
    expect(prepared.files).toEqual(
      expect.arrayContaining([
        { path: 'report.json', size: 12, kind: 'text' },
        { path: 'logs/empty.log', size: 0, kind: 'text' },
        { path: 'screenshot.png', size: pngBytes.byteLength, kind: 'image' },
        { path: 'crash/minidump.dmp', size: 4, kind: 'binary' },
      ]),
    )

    expect(await reports.view(prepared.id, 'report.json')).toEqual({
      kind: 'text',
      text: '{"ok":true}\n',
      truncated: false,
    })
    expect(await reports.view(prepared.id, 'logs/empty.log')).toEqual({
      kind: 'text',
      text: '',
      truncated: false,
    })
    expect(await reports.view(prepared.id, 'screenshot.png')).toEqual({
      kind: 'image',
      dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
    })
    expect(await reports.view(prepared.id, 'crash/minidump.dmp')).toEqual({ kind: 'binary' })
  })

  it('rejects remote archives exceeding per-entry declared or actual uncompressed-size caps without writing to disk', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder, {
      maxEntryBytes: 64 * 1024,
      maxTotalBytes: 256 * 1024,
    })

    // 1. Honest header declaring 128 KiB > 64 KiB cap (rejected before inflation).
    const honestOver = await makeZipBuffer({ 'logs/huge.log': Buffer.alloc(128 * 1024, 0x61) })
    await expect(reports.adopt(honestOver.toString('base64'))).rejects.toMatchObject({
      code: 'too_large',
    })

    // 2. Spoofed central directory declaring 1 byte while actually inflating to 256 KiB.
    const rawBomb = await makeZipBuffer({ 'logs/bomb.log': Buffer.alloc(256 * 1024, 0x61) })
    const spoofedBomb = patchCentralUncompressedSizes(rawBomb, 1)
    expect(spoofedBomb.byteLength).toBeLessThan(4096)
    await expect(reports.adopt(spoofedBomb.toString('base64'))).rejects.toMatchObject({
      code: 'too_large',
    })

    // Nothing was written into the reports folder for rejected archives.
    const written = await readdir(folder).catch(() => [])
    expect(written).toEqual([])
  })

  it('rejects remote archives exceeding cumulative uncompressed-size cap (both declared and spoofed)', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder, {
      maxEntryBytes: 64 * 1024,
      maxTotalBytes: 100 * 1024,
    })

    // Each file is 40 KiB (<= 64 KiB entry cap), but 3 files total 120 KiB (> 100 KiB cumulative cap).
    const multiBuf = await makeZipBuffer({
      'logs/a.log': Buffer.alloc(40 * 1024, 0x61),
      'logs/b.log': Buffer.alloc(40 * 1024, 0x62),
      'logs/c.log': Buffer.alloc(40 * 1024, 0x63),
    })
    await expect(reports.adopt(multiBuf.toString('base64'))).rejects.toMatchObject({
      code: 'too_large',
    })

    // Spoofing the third entry's declared size to 1 byte (so declared sum is 80 KiB + 1 <= 100 KiB)
    // is still caught mid-stream when cumulative inflated bytes cross 100 KiB.
    const spoofedMulti = patchCentralUncompressedSizes(multiBuf, 1, 'logs/c.log')
    await expect(reports.adopt(spoofedMulti.toString('base64'))).rejects.toMatchObject({
      code: 'too_large',
    })
  })

  it('rejects corrupted remote report entries (CRC32 mismatch) during adopt', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder)
    const raw = await makeZipBuffer({ 'report.json': '{"description":"ok"}' }, 'STORE')
    const idx = raw.indexOf(Buffer.from('{"description":"ok"}'))
    expect(idx).toBeGreaterThan(0)
    raw[idx + 1] ^= 0x01

    await expect(reports.adopt(raw.toString('base64'))).rejects.toBeInstanceOf(ReportError)
    await expect(reports.adopt(raw.toString('base64'))).rejects.toMatchObject({ code: 'failed' })
  })

  it('streams and truncates large text files in view() without buffering the full entry', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder, {
      maxEntryBytes: 512 * 1024,
      maxTotalBytes: 1024 * 1024,
      maxViewChars: 100,
    })
    // Multi-byte UTF-8 text (3 bytes per CJK char) well above maxViewChars and multi-chunk (> 64 KiB).
    const exactBoundary = 'a'.repeat(100)
    const multiByteLong = `${'中'.repeat(60)}${'b'.repeat(40)}${'c'.repeat(80_000)}`
    const zipBuf = await makeZipBuffer({
      'logs/exact.log': exactBoundary,
      'logs/long.log': multiByteLong,
    })

    const prepared = await reports.adopt(zipBuf.toString('base64'))

    expect(await reports.view(prepared.id, 'logs/exact.log')).toEqual({
      kind: 'text',
      text: exactBoundary,
      truncated: false,
    })

    const viewed = await reports.view(prepared.id, 'logs/long.log')
    expect(viewed).toEqual({
      kind: 'text',
      text: `${'中'.repeat(60)}${'b'.repeat(40)}`,
      truncated: true,
    })
  })

  it('rejects oversized image entries in view() before buffering unbounded bytes', async () => {
    const dir = await makeTempDir()
    const folder = path.join(dir, 'reports')
    const reports = makeReports(folder, {
      maxEntryBytes: 256 * 1024,
      maxTotalBytes: 512 * 1024,
      maxViewImageBytes: 32 * 1024,
    })

    // 64 KiB image passes adopt() (<= 256 KiB) but exceeds maxViewImageBytes (32 KiB) in view().
    const zipBuf = await makeZipBuffer({ 'screenshot.png': Buffer.alloc(64 * 1024, 0x42) })
    const prepared = await reports.adopt(zipBuf.toString('base64'))
    await expect(reports.view(prepared.id, 'screenshot.png')).rejects.toMatchObject({
      code: 'too_large',
    })
  })
})
