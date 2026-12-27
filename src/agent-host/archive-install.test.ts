import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crc32, gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractArchive,
  extractSingleTarGzEntry,
  installArchive,
  listArchiveInstalls,
  normalizeArchiveEntry,
  programPath,
} from './archive-install'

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

interface TestTarEntry {
  name: string
  type?: '0' | '1' | '2' | '5'
  content?: Buffer | string
  mode?: number
  linkname?: string
}

function buildTarHeader(
  name: string,
  type: string,
  size: number,
  mode: number,
  linkname?: string,
): Buffer {
  const header = Buffer.alloc(512, 0)
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100)
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = type.charCodeAt(0)
  if (linkname) {
    Buffer.from(linkname, 'utf8').copy(header, 157, 0, 100)
  }
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function appendTarBlock(blocks: Buffer[], data: Buffer): void {
  if (data.length === 0) return
  blocks.push(data)
  const pad = (512 - (data.length % 512)) % 512
  if (pad > 0) blocks.push(Buffer.alloc(pad, 0))
}

/** Builds a raw POSIX tar buffer without path sanitization so security tests can craft malicious entries. */
function buildTar(entries: readonly TestTarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    const data =
      type === '0'
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8')
        : Buffer.alloc(0)
    const nameBytes = Buffer.from(entry.name, 'utf8')
    if (nameBytes.length > 100) {
      const meta = Buffer.concat([nameBytes, Buffer.from([0])])
      blocks.push(buildTarHeader('././@LongLink', 'L', meta.length, 0o644))
      appendTarBlock(blocks, meta)
    }
    if (entry.linkname && Buffer.byteLength(entry.linkname, 'utf8') > 100) {
      const meta = Buffer.concat([Buffer.from(entry.linkname, 'utf8'), Buffer.from([0])])
      blocks.push(buildTarHeader('././@LongLink', 'K', meta.length, 0o644))
      appendTarBlock(blocks, meta)
    }
    const mode = entry.mode ?? (type === '5' ? 0o755 : 0o644)
    blocks.push(buildTarHeader(entry.name, type, data.length, mode, entry.linkname))
    appendTarBlock(blocks, data)
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

interface TestZipEntry {
  name: string
  content?: Buffer | string
  unixMode?: number
}

/** Builds a raw stored ZIP buffer preserving exact filenames and Unix mode bits (including `..` and symlinks). */
function buildRawZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf8')
    const crc = crc32(data) >>> 0
    const unixMode = entry.unixMode ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644)
    const externalAttrs = (unixMode << 16) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(0, 8) // store
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, data)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE((3 << 8) | 20, 4) // Unix made-by
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(externalAttrs, 38)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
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

  it('rejects Zip Slip and Tar Slip traversal, absolute, drive, backslash, hardlink, and collision entries leaving zero outside files', async () => {
    const dir = await tempDir()
    const out = path.join(dir, 'nested', 'out')
    const outsideTarget = path.join(dir, 'outside-target.txt')

    const maliciousPaths = [
      '../../outside-target.txt',
      'a/../../../outside-target.txt',
      '/tmp/kettu-abs-escape.txt',
      'C:\\Windows\\evil.exe',
      'C:/Windows/evil.exe',
      'sub\\..\\..\\outside-target.txt',
      'sub\\nested.txt',
    ]

    for (const [idx, badPath] of maliciousPaths.entries()) {
      const zipFile = path.join(dir, `bad-${idx}.zip`)
      await writeFile(zipFile, buildRawZip([{ name: badPath, content: 'pwn' }]))
      await expect(extractArchive(zipFile, out), `zip:${badPath}`).rejects.toThrow()

      const tgzFile = path.join(dir, `bad-${idx}.tar.gz`)
      await writeFile(tgzFile, gzipSync(buildTar([{ name: badPath, content: 'pwn' }])))
      await expect(extractArchive(tgzFile, out), `tgz:${badPath}`).rejects.toThrow()
    }

    // Hardlink in tar.gz is rejected.
    const hardlinkTgz = path.join(dir, 'hardlink.tar.gz')
    await writeFile(
      hardlinkTgz,
      gzipSync(
        buildTar([
          { name: 'good.txt', content: 'ok' },
          { name: 'link.txt', type: '1', linkname: '/etc/passwd' },
        ]),
      ),
    )
    await expect(extractArchive(hardlinkTgz, path.join(dir, 'hl-out'))).rejects.toThrow(/hardlink/i)

    // Case-insensitive collisions are rejected on case-insensitive platforms in both zip and tar.gz.
    const collisionZip = path.join(dir, 'collision.zip')
    await writeFile(
      collisionZip,
      buildRawZip([
        { name: 'Bin/agent', content: 'a' },
        { name: 'bin/agent', content: 'b' },
      ]),
    )
    const collisionTgz = path.join(dir, 'collision.tar.gz')
    await writeFile(
      collisionTgz,
      gzipSync(
        buildTar([
          { name: 'Bin/agent', content: 'a' },
          { name: 'bin/agent', content: 'b' },
        ]),
      ),
    )
    for (const platform of ['darwin', 'win32'] as const) {
      await expect(
        extractArchive(collisionZip, path.join(dir, `col-zip-${platform}`), { platform }),
      ).rejects.toThrow(/conflicting|duplicate/i)
      await expect(
        extractArchive(collisionTgz, path.join(dir, `col-tgz-${platform}`), { platform }),
      ).rejects.toThrow(/conflicting|duplicate/i)
    }

    // Traversal directory entry in zip is rejected even though JSZip strips `..` on directories.
    const dirSlipZip = path.join(dir, 'dir-slip.zip')
    await writeFile(dirSlipZip, buildRawZip([{ name: '../../outside-dir/', unixMode: 0o040755 }]))
    await expect(extractArchive(dirSlipZip, out)).rejects.toThrow()

    await expect(stat(outsideTarget)).rejects.toThrow()
    await expect(stat(path.join(dir, 'outside-dir'))).rejects.toThrow()
  })

  it('rejects escaping, absolute, chained, and parent-traversal symlinks in both zip and tar.gz', async () => {
    const dir = await tempDir()
    const outsideTarget = path.join(dir, 'outside-pwn.txt')

    // 1. Direct relative escaping symlink + write through it (tar.gz & zip).
    const tgzEscape = path.join(dir, 'sym-escape.tar.gz')
    await writeFile(
      tgzEscape,
      gzipSync(
        buildTar([
          { name: 'escape', type: '2', linkname: '../..' },
          { name: 'escape/outside-pwn.txt', content: 'pwn' },
        ]),
      ),
    )
    await expect(extractArchive(tgzEscape, path.join(dir, 'nest', 'out1'))).rejects.toThrow(
      /escapes|traverses/i,
    )

    const zipEscape = path.join(dir, 'sym-escape.zip')
    await writeFile(
      zipEscape,
      buildRawZip([{ name: 'escape', content: '../../outside-pwn.txt', unixMode: 0o120777 }]),
    )
    await expect(extractArchive(zipEscape, path.join(dir, 'nest', 'out2'))).rejects.toThrow(
      /escapes/i,
    )

    // 2. Absolute symlink target is rejected.
    const tgzAbsSym = path.join(dir, 'sym-abs.tar.gz')
    await writeFile(
      tgzAbsSym,
      gzipSync(buildTar([{ name: 'bin/agent', type: '2', linkname: '/etc/passwd' }])),
    )
    await expect(extractArchive(tgzAbsSym, path.join(dir, 'nest', 'out3'))).rejects.toThrow(
      /absolute/i,
    )

    // 3. Chained symlink that looks lexical-inside but resolves outside via a prior relative symlink.
    const tgzChain = path.join(dir, 'sym-chain.tar.gz')
    await writeFile(
      tgzChain,
      gzipSync(
        buildTar([
          { name: 'a/b/c/sub', type: '2', linkname: '../..' },
          { name: 'a/b/c/escape', type: '2', linkname: 'sub/../../outside-pwn.txt' },
        ]),
      ),
    )
    await expect(extractArchive(tgzChain, path.join(dir, 'nest', 'out4'))).rejects.toThrow(
      /escapes/i,
    )

    // 4. Writing a file through an otherwise intra-archive relative symlink parent is rejected.
    const tgzParentSym = path.join(dir, 'sym-parent.tar.gz')
    await writeFile(
      tgzParentSym,
      gzipSync(
        buildTar([
          { name: 'real/', type: '5' },
          { name: 'alias', type: '2', linkname: 'real' },
          { name: 'alias/file.txt', content: 'blocked' },
        ]),
      ),
    )
    await expect(extractArchive(tgzParentSym, path.join(dir, 'nest', 'out5'))).rejects.toThrow(
      /non-directory|symlink/i,
    )

    await expect(stat(outsideTarget)).rejects.toThrow()
  })

  it('rejects archives exceeding entry-count or total decompressed byte limits', async () => {
    const dir = await tempDir()

    const manyZip = path.join(dir, 'many.zip')
    await writeFile(
      manyZip,
      buildRawZip([
        { name: 'a.txt', content: '1' },
        { name: 'b.txt', content: '2' },
        { name: 'c.txt', content: '3' },
      ]),
    )
    await expect(
      extractArchive(manyZip, path.join(dir, 'many-zip-out'), { maxEntries: 2 }),
    ).rejects.toThrow(/entry count/i)

    const manyTgz = path.join(dir, 'many.tar.gz')
    await writeFile(
      manyTgz,
      gzipSync(
        buildTar([
          { name: 'a.txt', content: '1' },
          { name: 'b.txt', content: '2' },
          { name: 'c.txt', content: '3' },
        ]),
      ),
    )
    await expect(
      extractArchive(manyTgz, path.join(dir, 'many-tgz-out'), { maxEntries: 2 }),
    ).rejects.toThrow(/entry count/i)

    const bigZip = path.join(dir, 'big.zip')
    const zip = new JSZip()
    zip.file('bomb.bin', Buffer.alloc(64 * 1024, 0x41))
    await writeFile(bigZip, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    await expect(
      extractArchive(bigZip, path.join(dir, 'big-zip-out'), { maxTotalBytes: 4096 }),
    ).rejects.toThrow(/size limit/i)

    const bigTgz = path.join(dir, 'big.tar.gz')
    await writeFile(
      bigTgz,
      gzipSync(buildTar([{ name: 'bomb.bin', content: Buffer.alloc(64 * 1024, 0x42) }])),
    )
    await expect(
      extractArchive(bigTgz, path.join(dir, 'big-tgz-out'), { maxTotalBytes: 4096 }),
    ).rejects.toThrow(/size limit/i)
  })

  it('preserves valid nested archives, executable mode bits, and intra-archive relative symlinks', async () => {
    const dir = await tempDir()

    const validTgz = path.join(dir, 'valid.tar.gz')
    await writeFile(
      validTgz,
      gzipSync(
        buildTar([
          { name: './', type: '5' },
          { name: './libexec/agent-bin', content: '#!/bin/sh\necho ok\n', mode: 0o755 },
          { name: './lib/libdemo.so.1', content: 'so-bytes', mode: 0o644 },
          { name: './lib/libdemo.so', type: '2', linkname: 'libdemo.so.1' },
          { name: './bin/agent', type: '2', linkname: '../libexec/agent-bin' },
        ]),
      ),
    )
    const tgzOut = path.join(dir, 'valid-tgz-out')
    await extractArchive(validTgz, tgzOut)

    expect(await readFile(path.join(tgzOut, 'libexec', 'agent-bin'), 'utf8')).toContain('echo ok')
    expect((await lstat(path.join(tgzOut, 'bin', 'agent'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(tgzOut, 'bin', 'agent'))).toBe(
      process.platform === 'win32' ? '..\\libexec\\agent-bin' : '../libexec/agent-bin',
    )
    expect(await readFile(path.join(tgzOut, 'bin', 'agent'), 'utf8')).toContain('echo ok')
    expect(await readFile(path.join(tgzOut, 'lib', 'libdemo.so'), 'utf8')).toBe('so-bytes')
    if (process.platform !== 'win32') {
      expect((await stat(path.join(tgzOut, 'libexec', 'agent-bin'))).mode & 0o777).toBe(0o755)
      expect((await stat(path.join(tgzOut, 'lib', 'libdemo.so.1'))).mode & 0o777).toBe(0o644)
    }

    const validZip = path.join(dir, 'valid.zip')
    await writeFile(
      validZip,
      buildRawZip([
        { name: 'libexec/agent-bin', content: '#!/bin/sh\necho zip\n', unixMode: 0o100755 },
        { name: 'bin/agent', content: '../libexec/agent-bin', unixMode: 0o120777 },
      ]),
    )
    const zipOut = path.join(dir, 'valid-zip-out')
    await extractArchive(validZip, zipOut)

    expect((await lstat(path.join(zipOut, 'bin', 'agent'))).isSymbolicLink()).toBe(true)
    expect(await readFile(path.join(zipOut, 'bin', 'agent'), 'utf8')).toContain('echo zip')
    if (process.platform !== 'win32') {
      expect((await stat(path.join(zipOut, 'libexec', 'agent-bin'))).mode & 0o777).toBe(0o755)
    }
  })

  it('validates NFC/NFD and trailing dot/space collisions, colons, segment byte lengths, Windows names, and symlink targets whole-archive', async () => {
    const dir = await tempDir()

    const expectRejectedClean = async (
      label: string,
      entries: readonly {
        name: string
        content?: string
        type?: '0' | '2' | '5'
        linkname?: string
      }[],
      platform: 'linux' | 'darwin' | 'win32',
    ) => {
      const zipEntries: TestZipEntry[] = entries.map((e) =>
        e.type === '2'
          ? { name: e.name, content: e.linkname ?? '', unixMode: 0o120777 }
          : e.type === '5'
            ? { name: e.name.endsWith('/') ? e.name : `${e.name}/`, unixMode: 0o040755 }
            : { name: e.name, content: e.content ?? 'x' },
      )
      const zipFile = path.join(dir, `${label}-${platform}.zip`)
      const zipOut = path.join(dir, `${label}-${platform}-zip-out`)
      await writeFile(zipFile, buildRawZip(zipEntries))
      await expect(
        extractArchive(zipFile, zipOut, { platform }),
        `zip:${label}:${platform}`,
      ).rejects.toThrow()
      await expect(stat(zipOut), `zip-clean:${label}:${platform}`).rejects.toThrow()

      const tgzFile = path.join(dir, `${label}-${platform}.tar.gz`)
      const tgzOut = path.join(dir, `${label}-${platform}-tgz-out`)
      await writeFile(tgzFile, gzipSync(buildTar(entries)))
      await expect(
        extractArchive(tgzFile, tgzOut, { platform }),
        `tgz:${label}:${platform}`,
      ).rejects.toThrow()
      await expect(stat(tgzOut), `tgz-clean:${label}:${platform}`).rejects.toThrow()
    }

    // NFC/NFD collisions and trailing dot/space collisions are rejected on every platform with zero leftovers.
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      await expectRejectedClean(
        'nfc-nfd',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'caf\u00e9.txt', content: 'nfc' },
          { name: 'cafe\u0301.txt', content: 'nfd' },
        ],
        platform,
      )
      await expectRejectedClean(
        'trailing-dot-pair',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'foo.', content: 'a' },
          { name: 'foo', content: 'b' },
        ],
        platform,
      )
      await expectRejectedClean(
        'trailing-space-pair',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'bar ', content: 'a' },
          { name: 'bar', content: 'b' },
        ],
        platform,
      )
      // Colons anywhere in a segment (NTFS ADS / cross-platform) are rejected everywhere.
      await expectRejectedClean(
        'colon',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'foo:bar.txt', content: 'ads' },
        ],
        platform,
      )
      // Segments exceeding 255 UTF-8 bytes are rejected everywhere without leaving earlier files.
      await expectRejectedClean(
        'overlong-seg',
        [
          { name: 'good.txt', content: 'ok' },
          { name: `${'\u6f22'.repeat(100)}.txt`, content: 'too-long' },
        ],
        platform,
      )
      // Symlink targets with colons or overlong segments are rejected too.
      await expectRejectedClean(
        'sym-colon',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'link', type: '2', linkname: 'foo:bar.txt' },
        ],
        platform,
      )
      await expectRejectedClean(
        'sym-overlong',
        [
          { name: 'good.txt', content: 'ok' },
          { name: 'link', type: '2', linkname: `${'\u6f22'.repeat(100)}.txt` },
        ],
        platform,
      )
    }

    // Windows reserved names, forbidden characters, and trailing dots/spaces are rejected on win32.
    for (const [idx, badName] of [
      'CON.txt',
      'nul',
      'aux .txt',
      'CONIN$',
      'CLOCK$.md',
      'COM\u00b9.txt',
      'COM1/data.txt',
      'bad<name>.txt',
      'what?.txt',
      'trailing.',
      'trailing ',
    ].entries()) {
      await expectRejectedClean(
        `win-bad-${idx}`,
        [
          { name: 'good.txt', content: 'ok' },
          { name: badName, content: 'bad' },
        ],
        'win32',
      )
    }
    await expectRejectedClean(
      'win-sym-reserved',
      [
        { name: 'good.txt', content: 'ok' },
        { name: 'bin/link', type: '2', linkname: '../CON.txt' },
      ],
      'win32',
    )

    // Pre-existing empty output directory (like installArchive's partial dir) is left spotless on mid-stream error.
    const preExistingOut = path.join(dir, 'pre-existing-empty')
    await mkdir(preExistingOut)
    const midFailTgz = path.join(dir, 'mid-fail.tar.gz')
    await writeFile(
      midFailTgz,
      gzipSync(
        buildTar([
          { name: 'good.txt', content: 'ok' },
          { name: 'CON.txt', content: 'bad' },
        ]),
      ),
    )
    await expect(extractArchive(midFailTgz, preExistingOut, { platform: 'win32' })).rejects.toThrow(
      /reserved/i,
    )
    expect(await readdir(preExistingOut)).toEqual([])

    // Valid non-ASCII entries succeed.
    const validUtf8Zip = path.join(dir, 'utf8-ok.zip')
    await writeFile(
      validUtf8Zip,
      buildRawZip([
        { name: '\u8bf4\u660e.txt', content: 'cn' },
        { name: 'caf\u00e9.txt', content: 'nfc' },
      ]),
    )
    const utf8Out = path.join(dir, 'utf8-out')
    await extractArchive(validUtf8Zip, utf8Out, { platform: 'win32' })
    expect(await readFile(path.join(utf8Out, '\u8bf4\u660e.txt'), 'utf8')).toBe('cn')
    expect(await readFile(path.join(utf8Out, 'caf\u00e9.txt'), 'utf8')).toBe('nfc')

    // Linux allows distinct-case entries without false rejection. Test through
    // extractSingleTarGzEntry on every host OS, and full disk extraction on Linux.
    const linuxCaseTgz = path.join(dir, 'linux-case.tar.gz')
    await writeFile(
      linuxCaseTgz,
      gzipSync(
        buildTar([
          { name: 'Bin/agent', content: 'upper' },
          { name: 'bin/agent', content: 'lower' },
        ]),
      ),
    )
    const stagedLinux = path.join(dir, 'staged-agent')
    await expect(
      extractSingleTarGzEntry(linuxCaseTgz, stagedLinux, 'agent', { platform: 'linux' }),
    ).resolves.toBe(true)
    expect(await readFile(stagedLinux, 'utf8')).toBe('upper')
    for (const ciPlatform of ['darwin', 'win32'] as const) {
      await expect(
        extractSingleTarGzEntry(linuxCaseTgz, path.join(dir, `staged-${ciPlatform}`), 'agent', {
          platform: ciPlatform,
        }),
      ).rejects.toThrow(/conflicting|duplicate/i)
    }
    if (process.platform === 'linux') {
      const linuxCaseZip = path.join(dir, 'linux-case.zip')
      await writeFile(
        linuxCaseZip,
        buildRawZip([
          { name: 'Bin/agent', content: 'upper' },
          { name: 'bin/agent', content: 'lower' },
        ]),
      )
      const linuxOut = path.join(dir, 'linux-case-out')
      await extractArchive(linuxCaseZip, linuxOut, { platform: 'linux' })
      expect(await readFile(path.join(linuxOut, 'Bin', 'agent'), 'utf8')).toBe('upper')
      expect(await readFile(path.join(linuxOut, 'bin', 'agent'), 'utf8')).toBe('lower')
    }
  })
})

describe('programPath and bare executable installs', () => {
  it('resolves ./-prefixed bare commands on POSIX and Windows and rejects escapes', () => {
    expect(programPath('/agents/gitlab-duo/10.11.0', './duo-darwin-arm64', 'darwin')).toBe(
      '/agents/gitlab-duo/10.11.0/duo-darwin-arm64',
    )
    expect(
      programPath('C:\\agents\\gitlab-duo\\10.11.0', './duo-windows-x64-baseline.exe', 'win32'),
    ).toBe('C:\\agents\\gitlab-duo\\10.11.0\\duo-windows-x64-baseline.exe')
    expect(() => programPath('/agents/gitlab-duo/10.11.0', '../escape', 'darwin')).toThrow()
    expect(() => programPath('/agents/gitlab-duo/10.11.0', '/usr/bin/duo', 'darwin')).toThrow()
    expect(() =>
      programPath('C:\\agents\\gitlab-duo\\10.11.0', 'C:\\Windows\\duo.exe', 'win32'),
    ).toThrow()
  })

  it('installs a bare ./-prefixed executable with SHA-256 verification and executable mode', async () => {
    const root = await tempDir()
    const payload = Buffer.from('#!/bin/sh\necho duo 10.11.0\n', 'utf8')
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const cmd =
      process.platform === 'win32' ? './duo-windows-x64-baseline.exe' : './duo-darwin-arm64'
    const fakeFetch: typeof fetch = async () => new Response(payload, { status: 200 })

    const installed = await installArchive({
      root,
      agentId: 'gitlab-duo',
      version: '10.11.0',
      url: 'https://gitlab.example.com/duo-darwin-arm64',
      sha256,
      cmd,
      args: ['acp'],
      bare: true,
      platform: process.platform,
      env: {},
      fetch: fakeFetch,
      timeoutMs: 10_000,
    })

    expect(installed.version).toBe('10.11.0')
    expect(installed.bare).toBe(true)
    expect(installed.cmd).toBe(cmd)
    expect(installed.args).toEqual(['acp'])
    expect(installed.sha256).toBe(sha256)

    const binary = programPath(installed.dir, installed.cmd, process.platform)
    expect(await readFile(binary)).toEqual(payload)
    if (process.platform !== 'win32') {
      expect((await stat(binary)).mode & 0o111).not.toBe(0)
    }

    // Hash mismatches fail before placing the version directory.
    await expect(
      installArchive({
        root,
        agentId: 'gitlab-duo',
        version: '10.11.1',
        url: 'https://gitlab.example.com/duo-darwin-arm64',
        sha256: '0'.repeat(64),
        cmd,
        args: ['acp'],
        bare: true,
        platform: process.platform,
        env: {},
        fetch: fakeFetch,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/SHA-256|hash/i)
    expect(await readdir(path.join(root, 'gitlab-duo'))).toEqual(['10.11.0'])
  })

  it('downloads, hashes, places, chmods, and lists a bare Muse executable with ./cmd', async () => {
    const root = await tempDir()
    const payload = Buffer.from('#!/bin/sh\necho muse\n', 'utf8')
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const url =
      'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=muse-aarch64-macos'
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const cmd = platform === 'win32' ? './muse.exe' : './muse'

    expect(programPath('/opt/kettu/agents/muse/1.5.5', './muse', 'darwin')).toBe(
      '/opt/kettu/agents/muse/1.5.5/muse',
    )
    expect(programPath('/opt/kettu/agents/muse/1.5.5', './muse', 'linux')).toBe(
      '/opt/kettu/agents/muse/1.5.5/muse',
    )
    expect(programPath('C:\\kettu\\agents\\muse\\1.5.5', './muse.exe', 'win32')).toBe(
      'C:\\kettu\\agents\\muse\\1.5.5\\muse.exe',
    )

    const installed = await installArchive({
      root,
      agentId: 'muse',
      version: '1.5.5',
      url,
      sha256,
      cmd,
      args: ['acp'],
      bare: true,
      platform,
      env: {},
      fetch: async () => new Response(payload, { status: 200 }),
      timeoutMs: 10_000,
    })

    expect(installed).toMatchObject({
      version: '1.5.5',
      dir: path.join(root, 'muse', '1.5.5'),
      url,
      sha256,
      cmd,
      args: ['acp'],
      bare: true,
    })

    const executable = programPath(installed.dir, installed.cmd, platform)
    expect(executable).toBe(
      path.join(root, 'muse', '1.5.5', platform === 'win32' ? 'muse.exe' : 'muse'),
    )
    expect(await readFile(executable)).toEqual(payload)
    if (platform !== 'win32') {
      const mode = (await stat(executable)).mode & 0o777
      expect(mode).toBe(0o755)
    }

    const listed = await listArchiveInstalls(root, 'muse')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ version: '1.5.5', cmd, args: ['acp'], bare: true, sha256 })
  })
})
