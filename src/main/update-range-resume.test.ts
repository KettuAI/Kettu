import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRangeHeaders,
  cleanupStaleParts,
  evaluateRangeResponse,
  parseContentRange,
  parseStrongEtag,
  partFilePaths,
  prepareResumePart,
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
