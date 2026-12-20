import { describe, expect, it } from 'vitest'
import {
  FILE_CHANGED_ERROR,
  fileVersionOf,
  hasFileChanged,
  PART_BYTES,
  respondMedia,
  type MediaTransferReport,
  type Part,
} from './media-ranges'

function makeBytes(length: number, fill: number): ArrayBuffer {
  const view = new Uint8Array(length)
  view.fill(fill)
  return view.buffer
}

async function readAllBytes(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

describe('file version comparison for chunked media transfers', () => {
  it('detects size, mtimeMs, version, and etag divergence while tolerating legacy hosts', () => {
    const base = fileVersionOf({ size: 2048, mtimeMs: 1000, version: 'v1', etag: '"e1"' })
    expect(
      hasFileChanged(
        base,
        fileVersionOf({ size: 2048, mtimeMs: 1000, version: 'v1', etag: '"e1"' }),
      ),
    ).toBe(false)
    expect(
      hasFileChanged(
        base,
        fileVersionOf({ size: 2048, mtimeMs: 2000, version: 'v1', etag: '"e1"' }),
      ),
    ).toBe(true)
    expect(
      hasFileChanged(
        base,
        fileVersionOf({ size: 2048, mtimeMs: 1000, version: 'v2', etag: '"e1"' }),
      ),
    ).toBe(true)
    expect(
      hasFileChanged(
        base,
        fileVersionOf({ size: 2048, mtimeMs: 1000, version: 'v1', etag: '"e2"' }),
      ),
    ).toBe(true)
    expect(
      hasFileChanged(
        base,
        fileVersionOf({ size: 1024, mtimeMs: 1000, version: 'v1', etag: '"e1"' }),
      ),
    ).toBe(true)
    expect(hasFileChanged(base, fileVersionOf({ size: 2048 }))).toBe(true)

    const legacyBase = fileVersionOf({ size: 2048, mtimeMs: Number.NaN })
    expect(legacyBase).toEqual({ size: 2048 })
    expect(hasFileChanged(legacyBase, fileVersionOf({ size: 2048 }))).toBe(false)
    expect(hasFileChanged(legacyBase, fileVersionOf({ size: 4096 }))).toBe(true)
  })
})

describe('respondMedia consistency checks (#7229, #7230)', () => {
  it('aborts stream on equal-length rewrite when mtimeMs changes between chunks', async () => {
    const totalSize = PART_BYTES * 2
    const reports: MediaTransferReport[] = []
    const { response, done } = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/file.bin?save'),
      async (offset, length): Promise<Part> => {
        if (length === 0) {
          return {
            kind: 'granted',
            name: 'file.bin',
            mimeType: 'application/octet-stream',
            size: totalSize,
            mtimeMs: 1000,
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        if (offset === 0) {
          return {
            kind: 'granted',
            name: 'file.bin',
            mimeType: 'application/octet-stream',
            size: totalSize,
            mtimeMs: 1000,
            offset: 0,
            length: PART_BYTES,
            bytes: makeBytes(PART_BYTES, 0x41),
          }
        }
        return {
          kind: 'granted',
          name: 'file.bin',
          mimeType: 'application/octet-stream',
          size: totalSize,
          mtimeMs: 2000,
          offset,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x42),
        }
      },
      true,
      (update) => reports.push(update),
    )

    expect(response.status).toBe(200)
    const received: Uint8Array[] = []
    const reader = response.body!.getReader()
    const firstRead = await reader.read()
    expect(firstRead.done).toBe(false)
    received.push(firstRead.value!)
    await expect(reader.read()).rejects.toThrow(FILE_CHANGED_ERROR)
    await done

    expect(received).toHaveLength(1)
    expect(received[0]!.every((b) => b === 0x41)).toBe(true)
    expect(reports.some((r) => r.state === 'done')).toBe(false)
    expect(reports.at(-1)).toEqual({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('aborts stream when version or etag changes mid-stream even if size and mtimeMs match', async () => {
    const totalSize = PART_BYTES * 2
    const reports: MediaTransferReport[] = []
    const { response, done } = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/clip.mp4?save'),
      async (offset, length): Promise<Part> => {
        if (length === 0) {
          return {
            kind: 'granted',
            name: 'clip.mp4',
            mimeType: 'video/mp4',
            size: totalSize,
            mtimeMs: 1000,
            version: 'v1',
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        return {
          kind: 'granted',
          name: 'clip.mp4',
          mimeType: 'video/mp4',
          size: totalSize,
          mtimeMs: 1000,
          version: offset === 0 ? 'v1' : 'v2',
          offset,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, offset === 0 ? 1 : 2),
        }
      },
      true,
      (update) => reports.push(update),
    )

    await expect(readAllBytes(response)).rejects.toThrow(FILE_CHANGED_ERROR)
    await done
    expect(reports.at(-1)).toEqual({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('aborts stream when file size shrinks or grows mid-download even if mtimeMs is unchanged', async () => {
    const initialSize = PART_BYTES * 3
    const shrunkSize = Math.floor(PART_BYTES * 1.5)
    const shrinkReports: MediaTransferReport[] = []
    const shrunk = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/shrink.bin?save'),
      async (offset, length): Promise<Part> => {
        if (length === 0) {
          return {
            kind: 'granted',
            name: 'shrink.bin',
            mimeType: 'application/octet-stream',
            size: initialSize,
            mtimeMs: 1000,
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        if (offset === 0) {
          return {
            kind: 'granted',
            name: 'shrink.bin',
            mimeType: 'application/octet-stream',
            size: initialSize,
            mtimeMs: 1000,
            offset: 0,
            length: PART_BYTES,
            bytes: makeBytes(PART_BYTES, 1),
          }
        }
        const remaining = shrunkSize - offset
        return {
          kind: 'granted',
          name: 'shrink.bin',
          mimeType: 'application/octet-stream',
          size: shrunkSize,
          mtimeMs: 1000,
          offset,
          length: remaining,
          bytes: makeBytes(remaining, 2),
        }
      },
      true,
      (update) => shrinkReports.push(update),
    )

    await expect(readAllBytes(shrunk.response)).rejects.toThrow(FILE_CHANGED_ERROR)
    await shrunk.done
    expect(shrinkReports.at(-1)).toEqual({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: initialSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('rejects non-zero range request with 502 when file version changed since initial probe', async () => {
    const totalSize = PART_BYTES * 2
    const reports: MediaTransferReport[] = []
    const { response, done } = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/video.mp4', {
        headers: { Range: `bytes=${PART_BYTES}-${totalSize - 1}` },
      }),
      async (offset, length): Promise<Part> => {
        if (length === 0) {
          return {
            kind: 'granted',
            name: 'video.mp4',
            mimeType: 'video/mp4',
            size: totalSize,
            mtimeMs: 1000,
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        return {
          kind: 'granted',
          name: 'video.mp4',
          mimeType: 'video/mp4',
          size: totalSize,
          mtimeMs: 2000,
          offset,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x42),
        }
      },
      false,
      (update) => reports.push(update),
    )

    await done
    expect(response.status).toBe(502)
    expect(reports.at(-1)).toEqual({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('allows multi-chunk downloads from legacy hosts omitting mtimeMs and genuine 0-byte files', async () => {
    const totalSize = PART_BYTES + 256
    const legacyReports: MediaTransferReport[] = []
    const legacy = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/legacy.bin?save'),
      async (offset, length): Promise<Part> => {
        if (length === 0) {
          return {
            kind: 'granted',
            name: 'legacy.bin',
            mimeType: 'application/octet-stream',
            size: totalSize,
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        const chunkLen = Math.min(length, totalSize - offset)
        return {
          kind: 'granted',
          name: 'legacy.bin',
          mimeType: 'application/octet-stream',
          size: totalSize,
          offset,
          length: chunkLen,
          bytes: makeBytes(chunkLen, offset === 0 ? 1 : 2),
        }
      },
      true,
      (update) => legacyReports.push(update),
    )

    const bytes = await readAllBytes(legacy.response)
    await legacy.done
    expect(bytes.byteLength).toBe(totalSize)
    expect(bytes[0]).toBe(1)
    expect(bytes[PART_BYTES]).toBe(2)
    expect(legacyReports.at(-1)).toEqual({
      state: 'done',
      bytesDone: totalSize,
      bytesTotal: totalSize,
    })

    const emptyReports: MediaTransferReport[] = []
    const empty = await respondMedia(
      new Request('https://kettu.test/media/abcdefghijklmnop/empty.txt?save'),
      async (): Promise<Part> => ({
        kind: 'granted',
        name: 'empty.txt',
        mimeType: 'application/octet-stream',
        size: 0,
        mtimeMs: 1000,
        offset: 0,
        length: 0,
        bytes: new ArrayBuffer(0),
      }),
      true,
      (update) => emptyReports.push(update),
    )
    expect(empty.response.status).toBe(200)
    expect(empty.response.headers.get('content-length')).toBe('0')
    expect((await readAllBytes(empty.response)).byteLength).toBe(0)
    await empty.done
    expect(emptyReports).toEqual([{ state: 'done', bytesDone: 0, bytesTotal: 0 }])
  })
})
