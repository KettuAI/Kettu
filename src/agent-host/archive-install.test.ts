import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { extractArchive, normalizeArchiveEntry } from './archive-install'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-archive-install-'))
  dirs.push(dir)
  return dir
}

/** Sets every central directory entry's external file attributes in a zip buffer. */
function withExternalFileAttributes(zipBuffer: Buffer, attributes: number): Buffer {
  const buf = Buffer.from(zipBuffer)
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocdOffset < 0) throw new Error('missing end of central directory record')
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  let offset = cdOffset
  while (offset < cdOffset + cdSize) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`unexpected central directory signature at ${offset}`)
    }
    buf.writeUInt32LE(attributes, offset + 38)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    offset += 46 + nameLen + extraLen + commentLen
  }
  return buf
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('normalizeArchiveEntry', () => {
  it('reclassifies file entries with a trailing separator as directories', () => {
    expect(
      normalizeArchiveEntry({
        path: 'dist-package/node_modules/',
        type: 'file',
        mode: 0o644,
      }),
    ).toEqual({
      path: 'dist-package/node_modules',
      type: 'directory',
      mode: 0o755,
    })

    expect(
      normalizeArchiveEntry({
        path: 'dist-package\\node_modules\\',
        type: 'file',
        mode: 0o750,
      }),
    ).toEqual({
      path: 'dist-package\\node_modules',
      type: 'directory',
      mode: 0o750,
    })
  })

  it('leaves regular files, directories, and symlinks unchanged', () => {
    const file = { path: 'dist-package/cursor-agent.cmd', type: 'file' as const, mode: 0o644 }
    const dir = { path: 'dist-package/', type: 'directory' as const, mode: 0o755 }
    const symlink = { path: 'dist-package/link/', type: 'symlink' as const, mode: 0o777 }

    expect(normalizeArchiveEntry(file)).toBe(file)
    expect(normalizeArchiveEntry(dir)).toBe(dir)
    expect(normalizeArchiveEntry(symlink)).toBe(symlink)
  })
})

describe('extractArchive', () => {
  it('extracts zip directory entries that have zero external file attributes', async () => {
    const zip = new JSZip()
    zip.file('dist-package/node_modules/', null, { dir: true })
    zip.file('dist-package/node_modules/empty-dir/', null, { dir: true })
    zip.file('dist-package/node_modules/pkg/index.js', 'module.exports = 1\n')
    zip.file('dist-package/cursor-agent.cmd', '@echo off\r\n')
    const raw = await zip.generateAsync({ type: 'nodebuffer' })

    const dir = await tempDir()
    const archive = path.join(dir, 'agent-cli-package.zip')
    const out = path.join(dir, 'out')
    await writeFile(archive, withExternalFileAttributes(raw, 0))

    await extractArchive(archive, out)

    expect((await stat(path.join(out, 'dist-package', 'node_modules'))).isDirectory()).toBe(true)
    expect(
      (await stat(path.join(out, 'dist-package', 'node_modules', 'empty-dir'))).isDirectory(),
    ).toBe(true)
    expect(
      await readFile(path.join(out, 'dist-package', 'node_modules', 'pkg', 'index.js'), 'utf8'),
    ).toBe('module.exports = 1\n')
    expect(await readFile(path.join(out, 'dist-package', 'cursor-agent.cmd'), 'utf8')).toBe(
      '@echo off\r\n',
    )
  })

  it('extracts zip directory entries with extra DOS attribute bits set', async () => {
    const zip = new JSZip()
    zip.file('dist-package/node_modules/', null, { dir: true })
    zip.file('dist-package/node_modules/pkg/index.js', 'ok\n')
    const raw = await zip.generateAsync({ type: 'nodebuffer' })

    const dir = await tempDir()
    const archive = path.join(dir, 'dos-attrs.zip')
    const out = path.join(dir, 'out')
    // DOS directory (0x10) + archive (0x20) = 0x30.
    await writeFile(archive, withExternalFileAttributes(raw, 0x30))

    await extractArchive(archive, out)

    expect((await stat(path.join(out, 'dist-package', 'node_modules'))).isDirectory()).toBe(true)
    expect(
      await readFile(path.join(out, 'dist-package', 'node_modules', 'pkg', 'index.js'), 'utf8'),
    ).toBe('ok\n')
  })
})
