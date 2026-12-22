import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { prepareEntryImagesForWrite } from './stored-entries'
import { INLINE_MEDIA_LIMIT, type PositionedEntry, type StoredBlob } from '../threads/model'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

function makeImageEntry(id: string, pos: number, base64List: string[]): PositionedEntry {
  const entry: UserEntry = {
    kind: 'user',
    id,
    content: base64List.map((data) => ({
      type: 'ref',
      ref: {
        kind: 'image',
        mimeType: 'image/png',
        data,
      },
    })),
    at: 1_000,
  }
  return { pos, entry }
}

describe('prepareEntryImagesForWrite base64/SHA-256 deduplication', () => {
  it('deduplicates identical base64 images across entries and setAside within one checkpoint', () => {
    const rawBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 1_024, 0x42)
    const base64 = rawBytes.toString('base64')
    const expectedHash = createHash('sha256').update(rawBytes).digest('hex')

    const decodeAndHash = vi.fn((input: string) => {
      const bytes = Buffer.from(input, 'base64')
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
    const decode = vi.fn((input: string) => Buffer.from(input, 'base64'))

    const blobs: StoredBlob[] = []
    const seenData = new Map<string, string>()

    const mainEntries = [
      makeImageEntry('u1', 0, [base64, base64]),
      makeImageEntry('u2', 1, [base64]),
    ]
    const setAsideEntries = [makeImageEntry('u3', 2, [base64])]

    const first = prepareEntryImagesForWrite(mainEntries, blobs, {
      seenData,
      decodeAndHash,
      decode,
    })
    const second = prepareEntryImagesForWrite(setAsideEntries, blobs, {
      seenData,
      decodeAndHash,
      decode,
    })

    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(blobs).toHaveLength(1)
    expect(blobs[0]!.hash).toBe(expectedHash)
    expect(first.downgrades.get('u1')?.get(base64)).toBe(expectedHash)
    expect(first.downgrades.get('u2')?.get(base64)).toBe(expectedHash)
    expect(second.downgrades.get('u3')?.get(base64)).toBe(expectedHash)

    for (const item of [...first.entries, ...second.entries]) {
      const user = item.entry as UserEntry
      for (const part of user.content) {
        expect(part).toEqual({
          type: 'ref',
          ref: { kind: 'image', mimeType: 'image/png', blob: expectedHash },
        })
      }
    }
  })

  it('skips both base64 decode and SHA-256 on checkpoint retries while blobs remain queued, and skips SHA-256 when re-decoding', () => {
    const rawBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 2_048, 0x7a)
    const base64 = rawBytes.toString('base64')
    const expectedHash = createHash('sha256').update(rawBytes).digest('hex')

    const decodeAndHash = vi.fn((input: string) => {
      const bytes = Buffer.from(input, 'base64')
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
    const decode = vi.fn((input: string) => Buffer.from(input, 'base64'))

    const entries = [makeImageEntry('retry-1', 0, [base64])]
    const blobs: StoredBlob[] = []

    // Initial attempt: decodes and hashes once.
    const attempt1 = prepareEntryImagesForWrite(entries, blobs, { decodeAndHash, decode })
    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(blobs).toHaveLength(1)

    // Retry after writeFailed(): live.blobs still carries the stored blob, so neither decode nor hash runs.
    const retryBlobs = [...blobs]
    const attempt2 = prepareEntryImagesForWrite(entries, retryBlobs, { decodeAndHash, decode })
    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(retryBlobs).toHaveLength(1)
    expect(attempt2.downgrades.get('retry-1')?.get(base64)).toBe(expectedHash)

    // Concurrent checkpoint with empty blobs list reuses the WeakMap hash and only decodes bytes.
    const freshBlobs: StoredBlob[] = []
    const attempt3 = prepareEntryImagesForWrite(entries, freshBlobs, { decodeAndHash, decode })
    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(freshBlobs).toHaveLength(1)
    expect(freshBlobs[0]!.hash).toBe(expectedHash)
    expect(attempt3.entries).toEqual(attempt1.entries)
  })
})
