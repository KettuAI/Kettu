import { execFile } from 'node:child_process'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  copyExportFileAtomic,
  streamExportFileAtomic,
  writeExportFileAtomic,
  type ExportFileHandle,
  type ExportReadHandle,
} from './export-write'

const execFileAsync = promisify(execFile)

function errno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

function wrapWriteHandle(
  raw: ExportFileHandle,
  overrides: Partial<ExportFileHandle>,
): ExportFileHandle {
  return {
    write: overrides.write ?? raw.write.bind(raw),
    chmod: overrides.chmod ?? raw.chmod.bind(raw),
    sync: overrides.sync ?? raw.sync.bind(raw),
    close: overrides.close ?? raw.close.bind(raw),
  }
}

function wrapReadHandle(
  raw: ExportReadHandle,
  overrides: Partial<ExportReadHandle>,
): ExportReadHandle {
  return {
    read: overrides.read ?? raw.read.bind(raw),
    close: overrides.close ?? raw.close.bind(raw),
  }
}

describe('export-write atomic file replacement', () => {
  let dir: string

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-export-write-')))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('writes new UTF-8, empty, and sliced Uint8Array files without leaving temp files', async () => {
    const mdFile = path.join(dir, 'notes.md')
    await writeExportFileAtomic(mdFile, '# Title\n\nBody\n')
    expect(await readFile(mdFile, 'utf8')).toBe('# Title\n\nBody\n')

    const emptyFile = path.join(dir, 'empty.md')
    await writeExportFileAtomic(emptyFile, '')
    expect(await readFile(emptyFile, 'utf8')).toBe('')

    const backing = new Uint8Array([0, 1, 2, 0x50, 0x4b, 0x03, 0x04, 9, 9])
    const slice = backing.subarray(3, 7)
    const zipFile = path.join(dir, 'bot.zip')
    await writeExportFileAtomic(zipFile, slice)
    expect(new Uint8Array(await readFile(zipFile))).toEqual(
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    )

    expect((await readdir(dir)).sort()).toEqual(['bot.zip', 'empty.md', 'notes.md'])
  })

  it('overwrites an existing file atomically without touching a pre-existing .tmp sibling', async () => {
    const target = path.join(dir, 'notes.md')
    const userTmp = path.join(dir, 'notes.md.tmp')
    await writeFile(target, 'original', 'utf8')
    await writeFile(userTmp, 'user-owned-tmp', 'utf8')

    await writeExportFileAtomic(target, 'replacement')

    expect(await readFile(target, 'utf8')).toBe('replacement')
    expect(await readFile(userTmp, 'utf8')).toBe('user-owned-tmp')
    expect((await readdir(dir)).sort()).toEqual(['notes.md', 'notes.md.tmp'])
  })

  it('preserves original content and cleans up temp file when write fails with EFBIG mid-write', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')
    const before = await stat(target)

    const openedTemps: string[] = []
    await expect(
      writeExportFileAtomic(target, 'a'.repeat(8192), {
        openWrite: async (filePath, flags, mode) => {
          openedTemps.push(filePath)
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            write: async (buffer, offset, length, position) => {
              const start = position ?? 0
              if (start >= 4096) throw errno('EFBIG', 'file too large')
              return raw.write(buffer, offset, Math.min(length, 4096 - start), position)
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'EFBIG' })

    expect(openedTemps).toHaveLength(1)
    expect(openedTemps[0]).not.toBe(target)
    expect(path.dirname(openedTemps[0]!)).toBe(dir)
    expect(await readFile(target, 'utf8')).toBe('original')
    expect((await stat(target)).ino).toBe(before.ino)
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it('preserves original content and cleans up temp file on ENOSPC, sync EIO, and close failure', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')

    await expect(
      writeExportFileAtomic(target, 'new-body', {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            write: async () => {
              throw errno('ENOSPC', 'no space left on device')
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['notes.md'])

    await expect(
      writeExportFileAtomic(target, 'new-body', {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            sync: async () => {
              throw errno('EIO', 'i/o error during fsync')
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'EIO' })
    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['notes.md'])

    let closeCalls = 0
    await expect(
      writeExportFileAtomic(target, 'new-body', {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            close: async () => {
              closeCalls++
              await raw.close()
              throw errno('ENOSPC', 'delayed close failure')
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(closeCalls).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it('completes chunked short writes and fails cleanly on zero-progress writes', async () => {
    const target = path.join(dir, 'short.md')
    await writeFile(target, 'original', 'utf8')

    const chunks: number[] = []
    await writeExportFileAtomic(target, 'abcdefgh', {
      openWrite: async (filePath, flags, mode) => {
        const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
        return wrapWriteHandle(raw, {
          write: async (buffer, offset, length, position) => {
            const res = await raw.write(buffer, offset, Math.min(length, 3), position)
            chunks.push(res.bytesWritten)
            return res
          },
        })
      },
    })
    expect(chunks).toEqual([3, 3, 2])
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')

    await expect(
      writeExportFileAtomic(target, 'next-version', {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            write: async () => ({ bytesWritten: 0 }),
          })
        },
      }),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')
    expect(await readdir(dir)).toEqual(['short.md'])
  })

  it('fails closed on cross-device EXDEV rename without truncating existing file or leaving temp', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')

    let renameCalls = 0
    await expect(
      writeExportFileAtomic(target, 'replacement', {
        rename: async () => {
          renameCalls++
          throw errno('EXDEV', 'cross-device link not permitted')
        },
      }),
    ).rejects.toMatchObject({ code: 'EXDEV' })

    expect(renameCalls).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it('retries transient Windows rename locks and cleans up temp if retries are exhausted', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')

    let attempts = 0
    const sleeps: number[] = []
    await writeExportFileAtomic(target, 'updated-on-retry', {
      platform: 'win32',
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      rename: async (from, to) => {
        attempts++
        if (attempts <= 2) throw errno('EBUSY', 'file locked by scanner')
        const { rename: realRename } = await import('node:fs/promises')
        await realRename(from, to)
      },
    })
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([20, 40])
    expect(await readFile(target, 'utf8')).toBe('updated-on-retry')
    expect(await readdir(dir)).toEqual(['notes.md'])

    let exhaustedAttempts = 0
    await expect(
      writeExportFileAtomic(target, 'never-lands', {
        platform: 'win32',
        sleep: async () => {},
        rename: async () => {
          exhaustedAttempts++
          throw errno('EPERM', 'still locked')
        },
      }),
    ).rejects.toMatchObject({ code: 'EPERM' })
    expect(exhaustedAttempts).toBe(6)
    expect(await readFile(target, 'utf8')).toBe('updated-on-retry')
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it('retries temp file creation on EEXIST collision without clobbering existing file', async () => {
    const target = path.join(dir, 'notes.md')
    const colliding = path.join(dir, '.kettu-export-deadbeef.tmp')
    await writeFile(target, 'original', 'utf8')
    await writeFile(colliding, 'do-not-touch', 'utf8')

    const tokens = ['deadbeef', 'cafebabe']
    let idx = 0
    await writeExportFileAtomic(target, 'fresh', {
      randomHex: () => tokens[idx++] ?? '00000000',
    })

    expect(await readFile(target, 'utf8')).toBe('fresh')
    expect(await readFile(colliding, 'utf8')).toBe('do-not-touch')
    expect((await readdir(dir)).sort()).toEqual(['.kettu-export-deadbeef.tmp', 'notes.md'])
  })

  it('preserves hard-linked targets on write failure and replaces atomically on success', async () => {
    const target = path.join(dir, 'notes.md')
    const peer = path.join(dir, 'notes-hardlink.md')
    await writeFile(target, 'original', 'utf8')
    await link(target, peer)

    const beforeStat = await stat(target)
    expect(beforeStat.nlink).toBe(2)

    await expect(
      writeExportFileAtomic(target, 'a'.repeat(8192), {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            write: async (buffer, offset, length, position) => {
              const start = position ?? 0
              if (start >= 4096) throw errno('EFBIG', 'file too large')
              return raw.write(buffer, offset, Math.min(length, 4096 - start), position)
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'EFBIG' })

    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readFile(peer, 'utf8')).toBe('original')
    expect((await stat(target)).ino).toBe(beforeStat.ino)
    expect((await stat(target)).nlink).toBe(2)
    expect((await readdir(dir)).sort()).toEqual(['notes-hardlink.md', 'notes.md'])

    await writeExportFileAtomic(target, 'new-export')

    expect(await readFile(target, 'utf8')).toBe('new-export')
    expect(await readFile(peer, 'utf8')).toBe('original')
    expect((await stat(peer)).ino).toBe(beforeStat.ino)
    expect((await stat(peer)).nlink).toBe(1)
    expect((await stat(target)).nlink).toBe(1)
    expect((await readdir(dir)).sort()).toEqual(['notes-hardlink.md', 'notes.md'])
  })

  it.skipIf(process.platform === 'win32')(
    'follows symlinks to stage the temp file beside the real target and replaces dangling symlinks',
    async () => {
      const linkDir = path.join(dir, 'links')
      const realDir = path.join(dir, 'real')
      await mkdir(linkDir)
      await mkdir(realDir)

      const realFile = path.join(realDir, 'actual.md')
      const symFile = path.join(linkDir, 'notes.md')
      await writeFile(realFile, 'original-real', 'utf8')
      await symlink(realFile, symFile)

      const tempDirs: string[] = []
      await expect(
        writeExportFileAtomic(symFile, 'a'.repeat(8192), {
          openWrite: async (filePath, flags, mode) => {
            tempDirs.push(path.dirname(filePath))
            const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
            return wrapWriteHandle(raw, {
              write: async () => {
                throw errno('EFBIG', 'file too large')
              },
            })
          },
        }),
      ).rejects.toMatchObject({ code: 'EFBIG' })

      expect(tempDirs).toEqual([realDir])
      expect((await lstat(symFile)).isSymbolicLink()).toBe(true)
      expect(await readlink(symFile)).toBe(realFile)
      expect(await readFile(realFile, 'utf8')).toBe('original-real')
      expect(await readdir(realDir)).toEqual(['actual.md'])
      expect(await readdir(linkDir)).toEqual(['notes.md'])

      await writeExportFileAtomic(symFile, 'updated-real')

      expect((await lstat(symFile)).isSymbolicLink()).toBe(true)
      expect(await readFile(realFile, 'utf8')).toBe('updated-real')
      expect(await readFile(symFile, 'utf8')).toBe('updated-real')
      expect(await readdir(realDir)).toEqual(['actual.md'])
      expect(await readdir(linkDir)).toEqual(['notes.md'])

      // Dangling symlink is atomically replaced by a regular file.
      const dangling = path.join(linkDir, 'dangling.md')
      await symlink(path.join(realDir, 'missing.md'), dangling)
      await writeExportFileAtomic(dangling, 'from-dangling')
      expect((await lstat(dangling)).isFile()).toBe(true)
      expect(await readFile(dangling, 'utf8')).toBe('from-dangling')
    },
  )

  it('rejects directory targets with EISDIR before creating a temp file', async () => {
    const folder = path.join(dir, 'notes.md')
    await mkdir(folder)

    let opened = false
    await expect(
      writeExportFileAtomic(folder, 'body', {
        openWrite: async () => {
          opened = true
          throw new Error('should not open temp file for directory target')
        },
      }),
    ).rejects.toMatchObject({ code: 'EISDIR' })
    expect(opened).toBe(false)
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it.skipIf(process.platform === 'win32')(
    'preserves POSIX file mode and tolerates unsupported fchmod filesystems',
    async () => {
      const target = path.join(dir, 'private.md')
      await writeFile(target, 'secret', { encoding: 'utf8', mode: 0o600 })
      await chmod(target, 0o600)

      await writeExportFileAtomic(target, 'updated-secret')
      expect((await stat(target)).mode & 0o777).toBe(0o600)

      // Filesystems such as FAT/SMB/WSL 9P return ENOTSUP or EPERM on fchmod.
      await writeExportFileAtomic(target, 'updated-on-9p', {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            chmod: async () => {
              throw errno('ENOTSUP', 'fchmod unsupported')
            },
          })
        },
      })
      expect(await readFile(target, 'utf8')).toBe('updated-on-9p')

      // Real I/O errors from fchmod still abort and preserve the existing file.
      await expect(
        writeExportFileAtomic(target, 'must-fail', {
          openWrite: async (filePath, flags, mode) => {
            const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
            return wrapWriteHandle(raw, {
              chmod: async () => {
                throw errno('EIO', 'disk error on chmod')
              },
            })
          },
        }),
      ).rejects.toMatchObject({ code: 'EIO' })
      expect(await readFile(target, 'utf8')).toBe('updated-on-9p')
      expect(await readdir(dir)).toEqual(['private.md'])

      // Explicit mode overrides default and existing permissions for private exports.
      const reportOut = path.join(dir, 'report.zip')
      await writeFile(reportOut, 'old', { encoding: 'utf8', mode: 0o644 })
      await chmod(reportOut, 0o644)
      await copyExportFileAtomic(target, reportOut, { mode: 0o600 })
      expect((await stat(reportOut)).mode & 0o777).toBe(0o600)
    },
  )

  it('writes files with long multi-byte UTF-8 names without ENAMETOOLONG on the temp file', async () => {
    // 38 * 6 + 3 = 231 UTF-8 bytes; appending a long suffix directly to the basename would exceed 255 bytes.
    const longName = `${'\u4f1a\u8bdd'.repeat(38)}.md`
    const target = path.join(dir, longName)
    await writeFile(target, 'original', 'utf8')

    await writeExportFileAtomic(target, 'updated-long')

    expect(await readFile(target, 'utf8')).toBe('updated-long')
    expect(await readdir(dir)).toEqual([longName])
  })

  it('keeps concurrent overwrites valid without leftover temp files', async () => {
    const target = path.join(dir, 'concurrent.md')
    await writeFile(target, 'initial', 'utf8')

    const payloadA = 'A'.repeat(32_768)
    const payloadB = 'B'.repeat(32_768)
    await Promise.all([
      writeExportFileAtomic(target, payloadA),
      writeExportFileAtomic(target, payloadB),
    ])

    const finalContent = await readFile(target, 'utf8')
    expect([payloadA, payloadB]).toContain(finalContent)
    expect(await readdir(dir)).toEqual(['concurrent.md'])
  })

  it('copyExportFileAtomic preserves target on mid-copy write or read failure and supports self-copy', async () => {
    const source = path.join(dir, 'source.bin')
    const target = path.join(dir, 'target.bin')
    await writeFile(source, 'S'.repeat(8192), 'utf8')
    await writeFile(target, 'original-target', 'utf8')

    await expect(
      copyExportFileAtomic(source, target, {
        openWrite: async (filePath, flags, mode) => {
          const raw = (await open(filePath, flags, mode)) as unknown as ExportFileHandle
          return wrapWriteHandle(raw, {
            write: async (buffer, offset, length, position) => {
              const start = position ?? 0
              if (start >= 4096) throw errno('EFBIG', 'file too large')
              return raw.write(buffer, offset, Math.min(length, 4096 - start), position)
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(await readFile(target, 'utf8')).toBe('original-target')
    expect((await readdir(dir)).sort()).toEqual(['source.bin', 'target.bin'])

    let readCalls = 0
    await expect(
      copyExportFileAtomic(source, target, {
        openRead: async (filePath) => {
          const raw = (await open(filePath, 'r')) as unknown as ExportReadHandle
          return wrapReadHandle(raw, {
            read: async (buffer, offset, length, position) => {
              readCalls++
              if (readCalls === 2) throw errno('EIO', 'source read failed')
              return raw.read(buffer, offset, Math.min(length, 1024), position)
            },
          })
        },
      }),
    ).rejects.toMatchObject({ code: 'EIO' })
    expect(await readFile(target, 'utf8')).toBe('original-target')
    expect((await readdir(dir)).sort()).toEqual(['source.bin', 'target.bin'])

    await copyExportFileAtomic(source, target)
    expect(await readFile(target, 'utf8')).toBe('S'.repeat(8192))

    // Copying a file onto itself succeeds without truncating its own source data.
    await copyExportFileAtomic(target, target)
    expect(await readFile(target, 'utf8')).toBe('S'.repeat(8192))
    expect((await readdir(dir)).sort()).toEqual(['source.bin', 'target.bin'])
  })

  it('streamExportFileAtomic preserves target and removes temp when chunk producer throws', async () => {
    const target = path.join(dir, 'stream.bin')
    await writeFile(target, 'original-stream', 'utf8')

    await expect(
      streamExportFileAtomic(target, async (writeChunk) => {
        await writeChunk(Buffer.from('part-1'))
        throw new Error('upstream stream aborted')
      }),
    ).rejects.toThrow('upstream stream aborted')

    expect(await readFile(target, 'utf8')).toBe('original-stream')
    expect(await readdir(dir)).toEqual(['stream.bin'])
  })

  it.skipIf(process.platform === 'win32')(
    'reproduces issue #7527 under real kernel RLIMIT_FSIZE (EFBIG) without truncating existing Markdown',
    async () => {
      const target = path.join(dir, 'notes.md')
      await writeFile(target, 'original', 'utf8')

      const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, 'export-write.ts')).href
      const script = [
        "process.on('SIGXFSZ', () => {})",
        'const { writeExportFileAtomic } = await import(process.argv[1])',
        'try {',
        "  await writeExportFileAtomic(process.argv[2], 'a'.repeat(16384))",
        '  console.log(JSON.stringify({ ok: true }))',
        '} catch (error) {',
        "  console.log(JSON.stringify({ ok: false, code: error?.code ?? '' }))",
        '}',
      ].join('\n')

      // `ulimit -f 4` caps file size at 4096 bytes on macOS (1024B blocks) and 2048 bytes on Linux dash (512B blocks).
      const { stdout } = await execFileAsync('/bin/sh', [
        '-c',
        'ulimit -f 4 && exec "$0" --input-type=module -e "$1" "$2" "$3"',
        process.execPath,
        script,
        moduleUrl,
        target,
      ])

      expect(JSON.parse(stdout.trim())).toEqual({ ok: false, code: 'EFBIG' })
      expect(await readFile(target, 'utf8')).toBe('original')
      expect(await readdir(dir)).toEqual(['notes.md'])
    },
  )
})
