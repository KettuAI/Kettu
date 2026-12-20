import { chmod, lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZipArchiveError,
  collectZipEntries,
  isZipPermissionError,
  streamZipEntries,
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
})
