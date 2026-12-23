import { execFile } from 'node:child_process'
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { Downloads, chunkStreamSource } from './downloads'
import {
  ZipArchiveError,
  buildCentralHeader,
  buildDataDescriptor,
  buildZipEndRecords,
  buildZipInputTargets,
  collectZipEntries,
  isZipLimitError,
  isZipPermissionError,
  streamZipEntries,
  type ResolvedZipEntry,
} from './zip-stream'

const execFileAsync = promisify(execFile)

describe('zip-stream', () => {
  const temps: string[] = []
  const lockedPaths: { target: string; mode: number }[] = []

  afterEach(async () => {
    for (const { target, mode } of lockedPaths.splice(0).reverse()) {
      await chmod(target, mode).catch(() => {})
    }
    for (const dir of temps.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  const isPosixNonRoot = process.platform !== 'win32' && process.getuid?.() !== 0

  const makeErrno = (code: string, message: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: ${message}`), { code })

  it('streams a valid ZIP archive for nested directories, empty folders, and binary/UTF-8 files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-'))
    temps.push(root)

    const src = path.join(root, 'sample-dir')
    await mkdir(path.join(src, 'nested', 'empty'), { recursive: true })
    await writeFile(path.join(src, 'hello.txt'), 'hello world\n', 'utf8')
    await writeFile(
      path.join(src, 'nested', '中文.bin'),
      Buffer.from([0x00, 0xff, 0x10, 0x20, 0x30]),
    )

    const entries = await collectZipEntries([{ fsPath: src, archiveName: 'sample-dir' }])
    expect(entries.map((e) => e.archivePath)).toEqual([
      'sample-dir/hello.txt',
      'sample-dir/nested/empty/',
      'sample-dir/nested/中文.bin',
    ])

    const chunks: Uint8Array[] = []
    for await (const chunk of streamZipEntries(entries)) {
      chunks.push(chunk)
    }
    const zipBytes = Buffer.concat(chunks)
    const zipPath = path.join(root, 'out.zip')
    await writeFile(zipPath, zipBytes)

    // Verify ZIP signature & Central Directory + EOCD markers.
    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50)
    expect(zipBytes.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true)

    // If system `unzip` is available, verify full extraction & integrity test (`unzip -t`).
    const unzipCheck = await execFileAsync('unzip', ['-t', zipPath]).catch(() => null)
    if (unzipCheck) {
      expect(unzipCheck.stdout).toContain('No errors detected')
    }
  })

  it('packages a genuinely empty root directory as a valid empty directory entry', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-empty-'))
    temps.push(root)

    const emptyDir = path.join(root, 'empty-dir')
    await mkdir(emptyDir)

    const entries = await collectZipEntries([{ fsPath: emptyDir, archiveName: 'empty-dir' }])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ archivePath: 'empty-dir/', fsPath: null })

    const chunks: Uint8Array[] = []
    for await (const chunk of streamZipEntries(entries)) {
      chunks.push(chunk)
    }
    const zipBytes = Buffer.concat(chunks)
    const zipPath = path.join(root, 'empty.zip')
    await writeFile(zipPath, zipBytes)

    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50)
    expect(zipBytes.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true)

    const unzipCheck = await execFileAsync('unzip', ['-t', zipPath]).catch(() => null)
    if (unzipCheck) {
      expect(unzipCheck.stdout).toContain('No errors detected')
    }
  })

  it('fails instead of treating an unreadable root directory as empty (#7523)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-unreadable-root-'))
    temps.push(root)

    const privateDir = path.join(root, 'private')
    await mkdir(privateDir)
    await writeFile(path.join(privateDir, 'notes.txt'), 'secret notes\n', 'utf8')

    // Deterministic cross-platform permission & I/O failures on root readdir and stat.
    for (const errCode of ['EACCES', 'EPERM', 'EIO'] as const) {
      const err = await collectZipEntries(
        [{ fsPath: privateDir, archiveName: 'private' }],
        undefined,
        {
          fs: {
            readdir: async () => {
              throw makeErrno(errCode, 'cannot read directory')
            },
          },
        },
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ZipArchiveError)
      expect(err).toMatchObject({ code: errCode, archivePath: 'private' })
      expect((err as Error).message).toContain('private')
      expect((err as Error).message).toContain(errCode)
      expect(isZipPermissionError(err)).toBe(errCode === 'EACCES' || errCode === 'EPERM')
    }

    await expect(
      collectZipEntries([{ fsPath: privateDir, archiveName: 'private' }], undefined, {
        fs: {
          stat: async () => {
            throw makeErrno('EACCES', 'permission denied')
          },
        },
      }),
    ).rejects.toMatchObject({ name: 'ZipArchiveError', code: 'EACCES', archivePath: 'private' })

    // Missing top-level target (ENOENT) still returns no entries so callers report not_found.
    expect(
      await collectZipEntries([
        { fsPath: path.join(root, 'does-not-exist'), archiveName: 'missing' },
      ]),
    ).toEqual([])

    if (isPosixNonRoot) {
      const emptyLocked = path.join(root, 'empty-locked')
      await mkdir(emptyLocked)
      const noExecDir = path.join(root, 'no-exec')
      await mkdir(noExecDir)
      await writeFile(path.join(noExecDir, 'hidden.txt'), 'cannot stat\n', 'utf8')

      lockedPaths.push(
        { target: privateDir, mode: 0o755 },
        { target: emptyLocked, mode: 0o755 },
        { target: noExecDir, mode: 0o755 },
      )
      await chmod(privateDir, 0o000)
      await chmod(emptyLocked, 0o000)
      await chmod(noExecDir, 0o444)
      try {
        await expect(readdir(privateDir)).rejects.toMatchObject({ code: 'EACCES' })
        await expect(
          collectZipEntries([{ fsPath: privateDir, archiveName: 'private' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'private',
        })
        await expect(
          collectZipEntries([{ fsPath: emptyLocked, archiveName: 'empty-locked' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'empty-locked',
        })
        // Readable but non-searchable (0o444) directory fails on child lstat instead of dropping children.
        await expect(
          collectZipEntries([{ fsPath: noExecDir, archiveName: 'no-exec' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'no-exec/hidden.txt',
        })
      } finally {
        await chmod(privateDir, 0o755)
        await chmod(emptyLocked, 0o755)
        await chmod(noExecDir, 0o755)
      }

      // After restoring permissions, the original files are collected intact.
      const recovered = await collectZipEntries([{ fsPath: privateDir, archiveName: 'private' }])
      expect(recovered.map((e) => e.archivePath)).toEqual(['private/notes.txt'])
    }
  })

  it('fails instead of silently skipping an unreadable nested subdirectory (#7523)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-unreadable-sub-'))
    temps.push(root)

    const bundle = path.join(root, 'bundle')
    const secret = path.join(bundle, 'secret')
    const deepSecret = path.join(bundle, 'nested', 'deep-secret')
    await mkdir(secret, { recursive: true })
    await mkdir(deepSecret, { recursive: true })
    await writeFile(path.join(bundle, 'ok.txt'), 'readable\n', 'utf8')
    await writeFile(path.join(secret, 'hidden.txt'), 'secret\n', 'utf8')
    await writeFile(path.join(deepSecret, 'deep.txt'), 'deep\n', 'utf8')

    // Deterministic cross-platform nested readdir and lstat failures.
    await expect(
      collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }], undefined, {
        fs: {
          readdir: async (fsPath, opts) => {
            if (fsPath === secret) throw makeErrno('EPERM', 'operation not permitted')
            return readdir(fsPath, opts)
          },
        },
      }),
    ).rejects.toMatchObject({
      name: 'ZipArchiveError',
      code: 'EPERM',
      archivePath: 'bundle/secret',
    })

    const hiddenFile = path.join(secret, 'hidden.txt')
    await expect(
      collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }], undefined, {
        fs: {
          lstat: async (fsPath) => {
            if (fsPath === hiddenFile) throw makeErrno('EACCES', 'permission denied')
            return lstat(fsPath)
          },
          stat: (fsPath) => stat(fsPath),
        },
      }),
    ).rejects.toMatchObject({
      name: 'ZipArchiveError',
      code: 'EACCES',
      archivePath: 'bundle/secret/hidden.txt',
    })

    if (isPosixNonRoot) {
      lockedPaths.push({ target: secret, mode: 0o755 }, { target: deepSecret, mode: 0o755 })
      await chmod(secret, 0o000)
      try {
        await expect(
          collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'bundle/secret',
        })
      } finally {
        await chmod(secret, 0o755)
      }

      await chmod(secret, 0o444)
      try {
        await expect(
          collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'bundle/secret/hidden.txt',
        })
      } finally {
        await chmod(secret, 0o755)
      }

      await chmod(deepSecret, 0o000)
      try {
        await expect(
          collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }]),
        ).rejects.toMatchObject({
          name: 'ZipArchiveError',
          code: 'EACCES',
          archivePath: 'bundle/nested/deep-secret',
        })
      } finally {
        await chmod(deepSecret, 0o755)
      }
    }
  })

  it('aborts streamZipEntries with ZipArchiveError without emitting EOCD when a file cannot be opened', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-unreadable-file-'))
    temps.push(root)

    const bundle = path.join(root, 'bundle')
    await mkdir(bundle)
    const okFile = path.join(bundle, 'ok.txt')
    const lockedFile = path.join(bundle, 'locked.txt')
    await writeFile(okFile, 'ok\n', 'utf8')
    await writeFile(lockedFile, 'top secret\n', 'utf8')

    const entries = await collectZipEntries([{ fsPath: bundle, archiveName: 'bundle' }])
    expect(entries.map((e) => e.archivePath)).toEqual(['bundle/locked.txt', 'bundle/ok.txt'])

    if (isPosixNonRoot) {
      lockedPaths.push({ target: lockedFile, mode: 0o644 })
      await chmod(lockedFile, 0o000)
      try {
        const chunks: Uint8Array[] = []
        const err = await (async () => {
          for await (const chunk of streamZipEntries(entries)) {
            chunks.push(chunk)
          }
          return null
        })().catch((e: unknown) => e)

        expect(err).toBeInstanceOf(ZipArchiveError)
        expect(err).toMatchObject({ code: 'EACCES', archivePath: 'bundle/locked.txt' })
        // Failed before yielding the local header for the first entry or any EOCD record.
        expect(chunks).toEqual([])
      } finally {
        await chmod(lockedFile, 0o644)
      }
    }
  })

  it('emits classic EOCD at 65,534 entries and valid ZIP64 EOCD + locator at 65,535 and 65,536 entries (#7226)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip64-'))
    temps.push(root)

    const makeEmptyDirEntries = (count: number): ResolvedZipEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        archivePath: `d${i}/`,
        fsPath: null,
        mtimeMs: 1_700_000_000_000,
        size: 0,
      }))

    const streamToBuffer = async (entries: readonly ResolvedZipEntry[]): Promise<Buffer> => {
      const chunks: Uint8Array[] = []
      for await (const chunk of streamZipEntries(entries)) {
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }

    // 65,534 entries fit inside classic 16-bit EOCD with no ZIP64 trailer.
    const zip65534 = await streamToBuffer(makeEmptyDirEntries(65_534))
    const eocd65534 = zip65534.length - 22
    expect(zip65534.readUInt32LE(eocd65534)).toBe(0x06054b50)
    expect(zip65534.readUInt16LE(eocd65534 + 8)).toBe(65_534)
    expect(zip65534.readUInt16LE(eocd65534 + 10)).toBe(65_534)
    expect(zip65534.readUInt32LE(eocd65534 - 20)).not.toBe(0x07064b50)
    const cdSize65534 = zip65534.readUInt32LE(eocd65534 + 12)
    const cdOffset65534 = zip65534.readUInt32LE(eocd65534 + 16)
    expect(cdOffset65534 + cdSize65534).toBe(eocd65534)
    expect(zip65534.readUInt32LE(cdOffset65534)).toBe(0x02014b50)

    // 65,535 (0xffff sentinel) and 65,536 entries emit ZIP64 EOCD + locator + classic EOCD sentinels.
    for (const count of [65_535, 65_536]) {
      const zipBytes = await streamToBuffer(makeEmptyDirEntries(count))
      const eocdOff = zipBytes.length - 22
      const locOff = eocdOff - 20
      const z64Off = locOff - 56

      // Classic EOCD uses 0xffff sentinel instead of wrapping 65,536 to 0.
      expect(zipBytes.readUInt32LE(eocdOff)).toBe(0x06054b50)
      expect(zipBytes.readUInt16LE(eocdOff + 8)).toBe(0xffff)
      expect(zipBytes.readUInt16LE(eocdOff + 10)).toBe(0xffff)

      // ZIP64 EOCD Locator points cleanly to ZIP64 EOCD.
      expect(zipBytes.readUInt32LE(locOff)).toBe(0x07064b50)
      expect(zipBytes.readUInt32LE(locOff + 4)).toBe(0)
      expect(zipBytes.readBigUInt64LE(locOff + 8)).toBe(BigInt(z64Off))
      expect(zipBytes.readUInt32LE(locOff + 16)).toBe(1)

      // ZIP64 EOCD carries exact 64-bit counts, central directory size/offset, and version 4.5.
      expect(zipBytes.readUInt32LE(z64Off)).toBe(0x06064b50)
      expect(zipBytes.readBigUInt64LE(z64Off + 4)).toBe(44n)
      expect(zipBytes.readUInt16LE(z64Off + 12)).toBe(45)
      expect(zipBytes.readUInt16LE(z64Off + 14)).toBe(45)
      expect(zipBytes.readUInt32LE(z64Off + 16)).toBe(0)
      expect(zipBytes.readUInt32LE(z64Off + 20)).toBe(0)
      expect(zipBytes.readBigUInt64LE(z64Off + 24)).toBe(BigInt(count))
      expect(zipBytes.readBigUInt64LE(z64Off + 32)).toBe(BigInt(count))
      const cdSize = zipBytes.readBigUInt64LE(z64Off + 40)
      const cdOffset = zipBytes.readBigUInt64LE(z64Off + 48)
      expect(cdOffset + cdSize).toBe(BigInt(z64Off))

      const parsed = await JSZip.loadAsync(zipBytes)
      expect(Object.keys(parsed.files)).toHaveLength(count)
      expect(parsed.files['d0/']).toBeDefined()
      expect(parsed.files[`d${count - 1}/`]).toBeDefined()

      if (count === 65_536) {
        const zipPath = path.join(root, 'entries-65536.zip')
        await writeFile(zipPath, zipBytes)
        const unzipCheck = await execFileAsync('unzip', ['-tq', zipPath]).catch(() => null)
        if (unzipCheck) {
          expect(unzipCheck.stdout).toContain('No errors detected')
        }
      }
    }
  }, 30_000)

  it('encodes 64-bit sizes and offsets in ZIP64 descriptors, central headers, and end records (#7226)', () => {
    const bigSize = 0x1_0000_0005
    const bigOffset = 0x1_2345_6789

    // A data descriptor is 16 bytes (32-bit) or 24 bytes (64-bit), as its local header says.
    const smallDesc = Buffer.from(buildDataDescriptor(0x11223344, 0xfffffffe, false))
    expect(smallDesc.byteLength).toBe(16)
    expect(smallDesc.readUInt32LE(0)).toBe(0x08074b50)
    expect(smallDesc.readUInt32LE(8)).toBe(0xfffffffe)

    const bigDesc = Buffer.from(buildDataDescriptor(0x11223344, bigSize, true))
    expect(bigDesc.byteLength).toBe(24)
    expect(bigDesc.readUInt32LE(0)).toBe(0x08074b50)
    expect(bigDesc.readUInt32LE(4)).toBe(0x11223344)
    expect(bigDesc.readBigUInt64LE(8)).toBe(BigInt(bigSize))
    expect(bigDesc.readBigUInt64LE(16)).toBe(BigInt(bigSize))

    // Central header encodes ZIP64 extra field (0x0001) in APPNOTE order: uncomp, comp, offset.
    const nameBytes = new TextEncoder().encode('large.bin')
    const cdBoth = Buffer.from(
      buildCentralHeader({
        nameBytes,
        flags: 0x0808,
        dosTime: 0,
        dosDate: 0,
        crc32: 0xdeadbeef,
        size: bigSize,
        localHeaderOffset: bigOffset,
        isDir: false,
      }),
    )
    expect(cdBoth.readUInt16LE(4)).toBe(45)
    expect(cdBoth.readUInt16LE(6)).toBe(45)
    expect(cdBoth.readUInt32LE(20)).toBe(0xffffffff)
    expect(cdBoth.readUInt32LE(24)).toBe(0xffffffff)
    expect(cdBoth.readUInt16LE(30)).toBe(28)
    expect(cdBoth.readUInt32LE(42)).toBe(0xffffffff)
    const extraOff = 46 + nameBytes.length
    expect(cdBoth.readUInt16LE(extraOff)).toBe(0x0001)
    expect(cdBoth.readUInt16LE(extraOff + 2)).toBe(24)
    expect(cdBoth.readBigUInt64LE(extraOff + 4)).toBe(BigInt(bigSize))
    expect(cdBoth.readBigUInt64LE(extraOff + 12)).toBe(BigInt(bigSize))
    expect(cdBoth.readBigUInt64LE(extraOff + 20)).toBe(BigInt(bigOffset))

    // Offset-only ZIP64 extra field omits sizes and carries only the 8-byte header offset.
    const cdOffsetOnly = Buffer.from(
      buildCentralHeader({
        nameBytes,
        flags: 0x0808,
        dosTime: 0,
        dosDate: 0,
        crc32: 1,
        size: 128,
        localHeaderOffset: bigOffset,
        isDir: false,
      }),
    )
    expect(cdOffsetOnly.readUInt32LE(20)).toBe(128)
    expect(cdOffsetOnly.readUInt32LE(24)).toBe(128)
    expect(cdOffsetOnly.readUInt16LE(30)).toBe(12)
    expect(cdOffsetOnly.readUInt32LE(42)).toBe(0xffffffff)
    expect(cdOffsetOnly.readUInt16LE(extraOff)).toBe(0x0001)
    expect(cdOffsetOnly.readUInt16LE(extraOff + 2)).toBe(8)
    expect(cdOffsetOnly.readBigUInt64LE(extraOff + 4)).toBe(BigInt(bigOffset))

    // End records emit ZIP64 EOCD + locator when centralOffset or centralSize reaches 0xffffffff.
    const trailer = Buffer.from(buildZipEndRecords(3, 0x1_0000_0010, bigOffset))
    expect(trailer.byteLength).toBe(98)
    expect(trailer.readUInt32LE(0)).toBe(0x06064b50)
    expect(trailer.readBigUInt64LE(24)).toBe(3n)
    expect(trailer.readBigUInt64LE(40)).toBe(0x1_0000_0010n)
    expect(trailer.readBigUInt64LE(48)).toBe(BigInt(bigOffset))
    expect(trailer.readUInt32LE(56)).toBe(0x07064b50)
    expect(trailer.readBigUInt64LE(64)).toBe(BigInt(bigOffset) + 0x1_0000_0010n)
    expect(trailer.readUInt32LE(76)).toBe(0x06054b50)
    expect(trailer.readUInt16LE(84)).toBe(3)
    expect(trailer.readUInt32LE(88)).toBe(0xffffffff)
    expect(trailer.readUInt32LE(92)).toBe(0xffffffff)
  })

  it('archives depth-64 files cleanly and fails explicitly on depth-65 entries (#7225)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-depth-'))
    temps.push(root)

    const deep = path.join(root, 'deep')
    await mkdir(deep)
    await writeFile(path.join(deep, 'top.txt'), 'top\n', 'utf8')

    // Build 64 nested `d` subdirectories beneath `deep` (selected root is depth 0).
    let cur = deep
    let d63 = deep
    for (let level = 1; level <= 64; level++) {
      cur = path.join(cur, 'd')
      await mkdir(cur)
      if (level === 63) d63 = cur
    }
    const d64 = cur
    await writeFile(path.join(d63, 'ok.txt'), 'ok-at-64\n', 'utf8')

    // Depth 64 succeeds: top.txt (depth 1), ok.txt (depth 64), and empty d64 dir (depth 64).
    const okEntries = await collectZipEntries([{ fsPath: deep, archiveName: 'deep' }])
    const expectedOkPath = `deep/${'d/'.repeat(63)}ok.txt`
    const expectedD64Path = `deep/${'d/'.repeat(64)}`
    expect(okEntries.map((e) => e.archivePath)).toEqual([
      expectedD64Path,
      expectedOkPath,
      'deep/top.txt',
    ])

    // Adding a file inside the 64th subdir (depth 65) fails explicitly instead of omitting it.
    const lostFile = path.join(d64, 'lost.txt')
    await writeFile(lostFile, 'lost-at-65\n', 'utf8')
    const depthErr = await collectZipEntries([{ fsPath: deep, archiveName: 'deep' }]).catch(
      (e: unknown) => e,
    )
    expect(depthErr).toBeInstanceOf(ZipArchiveError)
    expect(isZipLimitError(depthErr)).toBe(true)
    expect(isZipPermissionError(depthErr)).toBe(false)
    expect(depthErr).toMatchObject({
      code: 'DEPTH_LIMIT',
      archivePath: `deep/${'d/'.repeat(64)}lost.txt`,
    })
    expect((depthErr as Error).message).toMatch(/depth.*64/i)

    // An empty subdirectory at depth 65 also triggers the explicit depth-limit error.
    await rm(lostFile)
    const d65 = path.join(d64, 'd')
    await mkdir(d65)
    await expect(collectZipEntries([{ fsPath: deep, archiveName: 'deep' }])).rejects.toMatchObject({
      name: 'ZipArchiveError',
      code: 'DEPTH_LIMIT',
      archivePath: `deep/${'d/'.repeat(65).slice(0, -1)}`,
    })
  })

  it('preserves distinguishing relative paths across multi-selected folders and never drops colliding entries (#7223)', async () => {
    // 1. Single selections and same-folder multi-selections keep clean basenames.
    expect(
      buildZipInputTargets([{ fsPath: '/proj/a/b/foo.txt', resolvedPath: '/proj/a/b/foo.txt' }], {
        pathApi: path.posix,
      }),
    ).toEqual([{ fsPath: '/proj/a/b/foo.txt', archiveName: 'foo.txt' }])

    expect(
      buildZipInputTargets(
        [
          { fsPath: '/proj/a/x.txt', resolvedPath: '/proj/a/x.txt' },
          { fsPath: '/proj/a/y.txt', resolvedPath: '/proj/a/y.txt' },
        ],
        { pathApi: path.posix },
      ),
    ).toEqual([
      { fsPath: '/proj/a/x.txt', archiveName: 'x.txt' },
      { fsPath: '/proj/a/y.txt', archiveName: 'y.txt' },
    ])

    // 2. Cross-directory selections preserve relative paths from their lowest common ancestor.
    expect(
      buildZipInputTargets(
        [
          { fsPath: '/proj/A/note.txt', resolvedPath: '/proj/A/note.txt' },
          { fsPath: '/proj/B/note.txt', resolvedPath: '/proj/B/note.txt' },
        ],
        { pathApi: path.posix },
      ),
    ).toEqual([
      { fsPath: '/proj/A/note.txt', archiveName: 'A/note.txt' },
      { fsPath: '/proj/B/note.txt', archiveName: 'B/note.txt' },
    ])

    expect(
      buildZipInputTargets(
        [
          { fsPath: '/proj/A/note.txt', resolvedPath: '/proj/A/note.txt' },
          { fsPath: '/proj/A/sub/note.txt', resolvedPath: '/proj/A/sub/note.txt' },
        ],
        { pathApi: path.posix },
      ),
    ).toEqual([
      { fsPath: '/proj/A/note.txt', archiveName: 'note.txt' },
      { fsPath: '/proj/A/sub/note.txt', archiveName: 'sub/note.txt' },
    ])

    expect(
      buildZipInputTargets(
        [
          { fsPath: '/proj/A/sub', resolvedPath: '/proj/A/sub' },
          { fsPath: '/proj/B/sub', resolvedPath: '/proj/B/sub' },
        ],
        { pathApi: path.posix },
      ),
    ).toEqual([
      { fsPath: '/proj/A/sub', archiveName: 'A/sub' },
      { fsPath: '/proj/B/sub', archiveName: 'B/sub' },
    ])

    // 3. Windows case-insensitive same-drive and cross-drive selections remain collision-free.
    expect(
      buildZipInputTargets(
        [
          { fsPath: 'C:\\proj\\A\\note.txt', resolvedPath: 'C:\\proj\\A\\note.txt' },
          { fsPath: 'c:\\proj\\B\\note.txt', resolvedPath: 'c:\\proj\\B\\note.txt' },
        ],
        { pathApi: path.win32 },
      ),
    ).toEqual([
      { fsPath: 'C:\\proj\\A\\note.txt', archiveName: 'A/note.txt' },
      { fsPath: 'c:\\proj\\B\\note.txt', archiveName: 'B/note.txt' },
    ])

    expect(
      buildZipInputTargets(
        [
          { fsPath: 'C:\\work\\A\\note.txt', resolvedPath: 'C:\\work\\A\\note.txt' },
          { fsPath: 'C:\\work\\B\\note.txt', resolvedPath: 'C:\\work\\B\\note.txt' },
          { fsPath: 'D:\\work\\note.txt', resolvedPath: 'D:\\work\\note.txt' },
        ],
        { pathApi: path.win32 },
      ),
    ).toEqual([
      { fsPath: 'C:\\work\\A\\note.txt', archiveName: 'C/A/note.txt' },
      { fsPath: 'C:\\work\\B\\note.txt', archiveName: 'C/B/note.txt' },
      { fsPath: 'D:\\work\\note.txt', archiveName: 'D/note.txt' },
    ])

    // 4. Direct collectZipEntries fallback disambiguates distinct files with identical archiveName
    // while still deduplicating identical disk sources (e.g. selecting both folder A and A/note.txt).
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-collision-'))
    temps.push(root)
    const dirA = path.join(root, 'A')
    const dirB = path.join(root, 'B')
    const emptyA = path.join(dirA, 'empty')
    const emptyB = path.join(dirB, 'empty')
    await mkdir(emptyA, { recursive: true })
    await mkdir(emptyB, { recursive: true })
    const noteA = path.join(dirA, 'note.txt')
    const noteB = path.join(dirB, 'note.txt')
    const dotA = path.join(dirA, '.env')
    const dotB = path.join(dirB, '.env')
    await writeFile(noteA, 'AAA', 'utf8')
    await writeFile(noteB, 'BBB', 'utf8')
    await writeFile(dotA, 'ENV_A', 'utf8')
    await writeFile(dotB, 'ENV_B', 'utf8')

    const disambiguated = await collectZipEntries([
      { fsPath: noteA, archiveName: 'note.txt' },
      { fsPath: noteB, archiveName: 'note.txt' },
      { fsPath: dotA, archiveName: '.env' },
      { fsPath: dotB, archiveName: '.env' },
      { fsPath: emptyA, archiveName: 'empty' },
      { fsPath: emptyB, archiveName: 'empty' },
    ])
    expect(disambiguated.map((e) => e.archivePath)).toEqual([
      'note.txt',
      'note (2).txt',
      '.env',
      '.env (2)',
      'empty/',
      'empty (2)/',
    ])

    // Selecting both directory A and file A/note.txt (in either order) deduplicates the same file.
    const overlapTargets = buildZipInputTargets([
      { fsPath: dirA, resolvedPath: dirA },
      { fsPath: noteA, resolvedPath: noteA },
    ])
    const overlapEntries = await collectZipEntries(overlapTargets)
    expect(overlapEntries.map((e) => e.archivePath)).toEqual(['A/.env', 'A/empty/', 'A/note.txt'])

    const reverseOverlapTargets = buildZipInputTargets([
      { fsPath: noteA, resolvedPath: noteA },
      { fsPath: dirA, resolvedPath: dirA },
    ])
    const reverseOverlapEntries = await collectZipEntries(reverseOverlapTargets)
    expect(reverseOverlapEntries.map((e) => e.archivePath).sort()).toEqual([
      'A/.env',
      'A/empty/',
      'A/note.txt',
    ])
  })

  describe('files of 4 GiB and more (#10299)', () => {
    const LIMIT = 0xffffffff

    const collectBytes = async (stream: AsyncIterable<Uint8Array>): Promise<Buffer> => {
      const chunks: Uint8Array[] = []
      for await (const chunk of stream) chunks.push(chunk)
      return Buffer.concat(chunks)
    }

    /** Reads the archive from the front, as `ditto` does: only local headers and descriptors. */
    const readInOrder = (zip: Buffer, sizes: readonly number[]) => {
      let at = 0
      const files = sizes.map((size) => {
        expect(zip.readUInt32LE(at)).toBe(0x04034b50)
        const nameLength = zip.readUInt16LE(at + 26)
        const extraLength = zip.readUInt16LE(at + 28)
        const name = zip.toString('utf8', at + 30, at + 30 + nameLength)
        const extra = at + 30 + nameLength
        const zip64 = extraLength > 0
        expect(zip.readUInt16LE(at + 4)).toBe(zip64 ? 45 : 20)
        expect(zip.readUInt32LE(at + 18)).toBe(zip64 ? LIMIT : 0)
        expect(zip.readUInt32LE(at + 22)).toBe(zip64 ? LIMIT : 0)
        if (zip64) {
          expect(extraLength).toBe(20)
          expect(zip.readUInt16LE(extra)).toBe(0x0001)
          expect(zip.readUInt16LE(extra + 2)).toBe(16)
        }
        const data = extra + extraLength
        const descriptor = data + size
        expect(zip.readUInt32LE(descriptor)).toBe(0x08074b50)
        const read = (offset: number): number =>
          zip64
            ? Number(zip.readBigUInt64LE(descriptor + offset))
            : zip.readUInt32LE(descriptor + offset)
        expect(read(8)).toBe(size)
        expect(read(zip64 ? 16 : 12)).toBe(size)
        at = descriptor + (zip64 ? 24 : 16)
        return { name, zip64, text: zip.toString('utf8', data, descriptor) }
      })
      expect(zip.readUInt32LE(at)).toBe(0x02014b50)
      return files
    }

    it('gives a file collected at the limit a ZIP64 local header, also when it shrank since', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-large-'))
      temps.push(root)
      const src = path.join(root, 'src')
      await mkdir(src)
      const sizes: Record<string, number> = {
        'a-below': LIMIT - 1,
        'b-minus-one': 0x1_0000_0000 - 1,
        'c-exact': 0x1_0000_0000,
        'd-plus-one': 0x1_0000_0000 + 1,
        'e-small': 5,
      }
      for (const name of Object.keys(sizes)) await writeFile(path.join(src, name), 'hello')

      // The sizes are made up: the files hold 5 bytes, as if they shrank after they were collected.
      const sized = async (fsPath: string) =>
        Object.assign(await lstat(fsPath), { size: sizes[path.basename(fsPath)] ?? 5 })
      const entries = [
        ...(await collectZipEntries([{ fsPath: src, archiveName: 'src' }], undefined, {
          fs: { lstat: sized },
        })),
        // A file picked by itself is sized by stat() instead.
        ...(await collectZipEntries(
          [{ fsPath: path.join(src, 'c-exact'), archiveName: 'picked' }],
          undefined,
          { fs: { stat: sized } },
        )),
      ]
      const zip = await collectBytes(streamZipEntries(entries))

      expect(readInOrder(zip, [5, 5, 5, 5, 5, 5])).toEqual([
        { name: 'src/a-below', zip64: false, text: 'hello' },
        { name: 'src/b-minus-one', zip64: true, text: 'hello' },
        { name: 'src/c-exact', zip64: true, text: 'hello' },
        { name: 'src/d-plus-one', zip64: true, text: 'hello' },
        { name: 'src/e-small', zip64: false, text: 'hello' },
        { name: 'picked', zip64: true, text: 'hello' },
      ])

      // Readers that go by the central directory find the real, small sizes.
      const parsed = await JSZip.loadAsync(zip, { checkCRC32: true })
      expect(await parsed.file('src/c-exact')!.async('string')).toBe('hello')
      const zipPath = path.join(root, 'out.zip')
      await writeFile(zipPath, zip)
      const unzipCheck = await execFileAsync('unzip', ['-t', zipPath]).catch(() => null)
      if (unzipCheck) expect(unzipCheck.stdout).toContain('No errors detected')
    })

    it('fails when a file without a ZIP64 header reaches the limit while it is packed', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-grew-'))
      temps.push(root)
      const file = path.join(root, 'app.log')
      await writeFile(file, 'x'.repeat(50))
      const entries = await collectZipEntries([{ fsPath: file, archiveName: 'app.log' }])
      const small = { sizeLimit: 100 }

      // One byte under the limit still fits the 32-bit descriptor.
      await appendFile(file, 'x'.repeat(49))
      const zip = await collectBytes(streamZipEntries(entries, undefined, small))
      expect(readInOrder(zip, [99])).toMatchObject([{ name: 'app.log', zip64: false }])

      await appendFile(file, 'x')
      const chunks: Uint8Array[] = []
      const error = await (async () => {
        for await (const chunk of streamZipEntries(entries, undefined, small)) chunks.push(chunk)
        return null
      })().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ZipArchiveError)
      expect(error).toMatchObject({ code: 'FILE_GREW', archivePath: 'app.log' })
      expect((error as Error).message).toContain('4 GiB')
      // Only the local header went out: no descriptor, central directory or end record.
      expect(chunks).toHaveLength(1)

      // Collected again at its new size, the same file packs.
      const again = await collectZipEntries([{ fsPath: file, archiveName: 'app.log' }])
      const packed = await collectBytes(streamZipEntries(again, undefined, small))
      expect(readInOrder(packed, [100])).toMatchObject([{ name: 'app.log', zip64: true }])
    })

    it('tells a device why the download stopped', async () => {
      const sent: unknown[] = []
      const logged: string[] = []
      const downloads = new Downloads({
        channel: { send: async () => {} },
        transport: { buffered: () => 0, drained: async () => {} },
        send: (message) => sent.push(message),
        failed: (reason) => logged.push(reason),
      })
      const grew = new ZipArchiveError('grew', { code: 'FILE_GREW', archivePath: 'secret.log' })
      const { stream, finished } = downloads.open(
        chunkStreamSource(
          (async function* () {
            yield new Uint8Array(1)
            throw grew
          })(),
        ),
      )
      downloads.start(stream)
      await finished
      expect(sent).toEqual([
        {
          type: 'stream.cancel',
          stream,
          error: { code: 'internal', message: expect.stringContaining('4 GiB') },
        },
      ])
      expect(logged.join()).not.toContain('secret.log')
    })
  })
})
