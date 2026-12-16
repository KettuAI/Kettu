import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRangeHeaders,
  cleanupStaleParts,
  ensurePrivateResumeDir,
  evaluateRangeResponse,
  openResumePartForWrite,
  parseContentRange,
  parseStrongEtag,
  partFilePaths,
  prepareResumePart,
  readPartMeta,
  removePartEntry,
  UnsafeResumePathError,
  writePartMeta,
} from './update-range-resume'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-range-resume-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('update-range-resume primitives (#5804)', () => {
  it('parses RFC 9110 Content-Range and strong ETags strictly', () => {
    expect(parseContentRange('bytes 100-199/500')).toEqual({
      start: 100,
      end: 199,
      total: 500,
      chunkLength: 100,
    })
    expect(parseContentRange('bytes 0-9/*')).toEqual({
      start: 0,
      end: 9,
      total: null,
      chunkLength: 10,
    })
    expect(parseContentRange('bytes 200-100/500')).toBeNull()
    expect(parseContentRange('bytes 0-500/500')).toBeNull()
    expect(parseContentRange('bytes */500')).toBeNull()
    expect(parseContentRange('items 0-10/20')).toBeNull()

    expect(parseStrongEtag('"abc123"')).toBe('"abc123"')
    expect(parseStrongEtag('W/"weak-etag"')).toBeNull()
    expect(parseStrongEtag('unquoted')).toBeNull()
  })

  it('sends If-Range only for strong ETags on the same source URL', () => {
    const meta = {
      version: '0.2.0',
      fileName: 'Kettu-0.2.0-arm64-mac.zip',
      expectedHash: 'a'.repeat(64),
      hashAlgorithm: 'sha256' as const,
      hashEncoding: 'hex' as const,
      totalLength: 1000,
      etag: '"strong-1"',
      sourceUrl: 'https://download.kettu.sh/download/v0.2.0/Kettu-0.2.0-arm64-mac.zip',
      updatedAt: 1000,
    }
    expect(
      buildRangeHeaders({
        offset: 500,
        meta,
        url: 'https://download.kettu.sh/download/v0.2.0/Kettu-0.2.0-arm64-mac.zip',
      }),
    ).toEqual({ Range: 'bytes=500-', 'If-Range': '"strong-1"' })

    expect(
      buildRangeHeaders({
        offset: 500,
        meta,
        url: 'https://github.com/KettuAI/Kettu/releases/download/v0.2.0/Kettu-0.2.0-arm64-mac.zip',
      }),
    ).toEqual({ Range: 'bytes=500-' })
  })

  it('evaluates 206, 200, 416, Content-Range mismatches, and size ceilings accurately', () => {
    expect(
      evaluateRangeResponse({
        status: 206,
        sentRange: true,
        expectedOffset: 100,
        expectedTotal: 500,
        contentRange: 'bytes 100-499/500',
        contentLength: '400',
        etag: '"e1"',
        maxBytes: 1024,
      }),
    ).toEqual({ kind: 'append', total: 500, remainingBytes: 400, etag: '"e1"' })

    expect(
      evaluateRangeResponse({
        status: 206,
        sentRange: true,
        expectedOffset: 100,
        expectedTotal: 500,
        contentRange: 'bytes 90-499/500',
        contentLength: '410',
        etag: null,
        maxBytes: 1024,
      }),
    ).toEqual({ kind: 'retry_from_zero', reason: 'content_range_mismatch' })

    expect(
      evaluateRangeResponse({
        status: 206,
        sentRange: true,
        expectedOffset: 100,
        expectedTotal: 500,
        contentRange: 'bytes 100-599/600',
        contentLength: '500',
        etag: null,
        maxBytes: 1024,
      }),
    ).toEqual({ kind: 'retry_from_zero', reason: 'content_range_mismatch' })

    expect(
      evaluateRangeResponse({
        status: 416,
        sentRange: true,
        expectedOffset: 500,
        expectedTotal: 500,
        contentRange: 'bytes */500',
        contentLength: null,
        etag: null,
        maxBytes: 1024,
      }),
    ).toEqual({ kind: 'retry_from_zero', reason: 'range_not_satisfiable' })

    expect(
      evaluateRangeResponse({
        status: 200,
        sentRange: true,
        expectedOffset: 100,
        expectedTotal: 500,
        contentRange: null,
        contentLength: '500',
        etag: '"e2"',
        maxBytes: 1024,
      }),
    ).toEqual({ kind: 'full', total: 500, etag: '"e2"' })
  })

  it('recognizes already-complete verified parts and cleans cross-version or expired parts', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('complete-update-payload')
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const current = partFilePaths(dir, {
      version: '0.2.0',
      fileName: 'Kettu-0.2.0-arm64-mac.zip',
      expectedHash: sha256,
    })
    const stale = partFilePaths(dir, {
      version: '0.1.9',
      fileName: 'Kettu-0.1.9-arm64-mac.zip',
      expectedHash: '0'.repeat(64),
    })

    await writeFile(current.partPath, payload)
    await writePartMeta(current.metaPath, {
      version: '0.2.0',
      fileName: 'Kettu-0.2.0-arm64-mac.zip',
      expectedHash: sha256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: payload.byteLength,
      etag: '"ok"',
      sourceUrl: null,
      updatedAt: 5000,
    })
    await writeFile(stale.partPath, Buffer.from('stale'))
    await writePartMeta(stale.metaPath, {
      version: '0.1.9',
      fileName: 'Kettu-0.1.9-arm64-mac.zip',
      expectedHash: '0'.repeat(64),
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: 100,
      etag: null,
      sourceUrl: null,
      updatedAt: 5000,
    })

    const prepared = await prepareResumePart(dir, {
      version: '0.2.0',
      fileName: 'Kettu-0.2.0-arm64-mac.zip',
      expectedHash: sha256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      maxBytes: 1024 * 1024,
      now: 6000,
    })
    expect(prepared.alreadyVerified).toBe(true)
    expect(prepared.offset).toBe(payload.byteLength)
    expect(existsSync(stale.partPath)).toBe(false)

    await cleanupStaleParts(dir, { now: 6000, maxVersion: '0.2.0' })
    expect(existsSync(current.partPath)).toBe(false)
  })
})

describe('update-range-resume security boundaries (#6384)', () => {
  const isPosix = process.platform !== 'win32'

  it('refuses pre-existing symlinks at partPath or metaPath without truncating or modifying target', async () => {
    const dir = await makeTempDir()
    const victimDir = await makeTempDir()
    const victimPart = path.join(victimDir, 'victim-bashrc')
    const victimMeta = path.join(victimDir, 'victim-meta')
    await writeFile(victimPart, 'precious-victim-content', 'utf8')
    await writeFile(victimMeta, 'precious-meta-content', 'utf8')

    const expectedHash = 'b'.repeat(64)
    const { partPath, metaPath } = partFilePaths(dir, {
      version: '0.2.0',
      fileName: 'kettu-daemon-linux-x64.tar.gz',
      expectedHash,
    })

    await symlink(victimPart, partPath)
    await expect(
      prepareResumePart(dir, {
        version: '0.2.0',
        fileName: 'kettu-daemon-linux-x64.tar.gz',
        expectedHash,
        hashAlgorithm: 'sha256',
        hashEncoding: 'hex',
        maxBytes: 1024 * 1024,
        now: 10_000,
      }),
    ).rejects.toThrow(UnsafeResumePathError)
    await expect(openResumePartForWrite(partPath, 'truncate')).rejects.toThrow(
      UnsafeResumePathError,
    )
    await expect(openResumePartForWrite(partPath, 'append')).rejects.toThrow(UnsafeResumePathError)
    expect(await readFile(victimPart, 'utf8')).toBe('precious-victim-content')

    await rm(partPath, { force: true })
    await symlink(victimMeta, metaPath)
    await expect(readPartMeta(metaPath)).rejects.toThrow(UnsafeResumePathError)
    await expect(
      writePartMeta(metaPath, {
        version: '0.2.0',
        fileName: 'kettu-daemon-linux-x64.tar.gz',
        expectedHash,
        hashAlgorithm: 'sha256',
        hashEncoding: 'hex',
        totalLength: 100,
        etag: null,
        sourceUrl: null,
        updatedAt: 10_000,
      }),
    ).rejects.toThrow(UnsafeResumePathError)
    await expect(
      prepareResumePart(dir, {
        version: '0.2.0',
        fileName: 'kettu-daemon-linux-x64.tar.gz',
        expectedHash,
        hashAlgorithm: 'sha256',
        hashEncoding: 'hex',
        maxBytes: 1024 * 1024,
        now: 10_000,
      }),
    ).rejects.toThrow(UnsafeResumePathError)
    expect(await readFile(victimMeta, 'utf8')).toBe('precious-meta-content')
  })

  it('rejects symlink, group/world-writable, or foreign-owned resumeDir and tightens 0755 to 0700', async () => {
    const root = await makeTempDir()
    const realTarget = path.join(root, 'target')
    await mkdir(realTarget, { mode: 0o700 })
    const linkDir = path.join(root, 'link-resume')
    await symlink(realTarget, linkDir)

    await expect(ensurePrivateResumeDir(linkDir)).rejects.toThrow(UnsafeResumePathError)

    if (!isPosix) return

    const worldWritable = path.join(root, 'world-writable')
    await mkdir(worldWritable, { mode: 0o777 })
    await chmod(worldWritable, 0o777)
    await expect(ensurePrivateResumeDir(worldWritable)).rejects.toThrow(UnsafeResumePathError)

    const groupWritable = path.join(root, 'group-writable')
    await mkdir(groupWritable, { mode: 0o775 })
    await chmod(groupWritable, 0o775)
    await expect(ensurePrivateResumeDir(groupWritable)).rejects.toThrow(UnsafeResumePathError)

    const ownedDir = path.join(root, 'owned-dir')
    await mkdir(ownedDir, { mode: 0o700 })
    const wrongUid = (process.getuid?.() ?? 0) + 1
    await expect(ensurePrivateResumeDir(ownedDir, { expectedUid: wrongUid })).rejects.toThrow(
      UnsafeResumePathError,
    )

    const legacyDir = path.join(root, 'legacy-0755')
    await mkdir(legacyDir, { mode: 0o755 })
    await chmod(legacyDir, 0o755)
    await ensurePrivateResumeDir(legacyDir)
    const st = await lstat(legacyDir)
    expect(st.mode & 0o777).toBe(0o700)
  })

  it('propagates EACCES/EPERM from removePartEntry instead of swallowing removal failures', async () => {
    if (!isPosix || process.getuid?.() === 0) return

    const root = await makeTempDir()
    const lockedDir = path.join(root, 'locked')
    await mkdir(lockedDir, { mode: 0o700 })
    const { partPath, metaPath } = partFilePaths(lockedDir, {
      version: '0.2.0',
      fileName: 'kettu-daemon-linux-x64.tar.gz',
      expectedHash: 'c'.repeat(64),
    })
    await writeFile(partPath, 'stale')
    await chmod(lockedDir, 0o500)
    try {
      await expect(removePartEntry(partPath, metaPath)).rejects.toMatchObject({
        code: expect.stringMatching(/^E(?:ACCES|PERM)$/),
      })
    } finally {
      await chmod(lockedDir, 0o700)
    }

    // ENOENT is still ignored cleanly.
    const missing = partFilePaths(lockedDir, {
      version: '0.2.1',
      fileName: 'kettu-daemon-linux-x64.tar.gz',
      expectedHash: 'd'.repeat(64),
    })
    await expect(removePartEntry(missing.partPath, missing.metaPath)).resolves.toBeUndefined()
  })
})
