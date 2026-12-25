import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { Patch, ThreadEntry } from '@shared/thread'
import {
  batchHasLargeInlineImages,
  extractPatchImages,
  prepareEntryImagesForWrite,
} from './stored-entries'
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

describe('extractPatchImages live patch extraction', () => {
  it('extracts images over INLINE_MEDIA_LIMIT in entry.add and entry.update while preserving small images and sharing WeakMap hashes with checkpoints', () => {
    const largeBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 512, 0x55)
    const largeBase64 = largeBytes.toString('base64')
    const expectedHash = createHash('sha256').update(largeBytes).digest('hex')
    const smallBase64 = Buffer.alloc(128, 0x11).toString('base64')

    const toolAdd: Patch = {
      op: 'entry.add',
      entry: {
        kind: 'tool',
        id: 't:1',
        title: 'Screenshot',
        toolKind: 'other',
        status: 'completed',
        locations: [],
        content: [
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: largeBase64 } },
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: smallBase64 } },
        ],
        permission: null,
        permissionResult: null,
      },
    }
    const agentUpdate: Patch = {
      op: 'entry.update',
      id: 'a:1',
      changes: {
        attachments: [{ kind: 'image', mimeType: 'image/png', data: largeBase64 }],
      },
    }
    const smallOnly: Patch = {
      op: 'entry.update',
      id: 't:2',
      changes: {
        content: [
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: smallBase64 } },
        ],
      },
    }

    expect(batchHasLargeInlineImages([smallOnly])).toBe(false)
    expect(batchHasLargeInlineImages([toolAdd, agentUpdate, smallOnly])).toBe(true)

    const decodeAndHash = vi.fn((input: string) => {
      const bytes = Buffer.from(input, 'base64')
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
    const decode = vi.fn((input: string) => Buffer.from(input, 'base64'))
    const stored = new Map<string, StoredBlob>()

    const extracted = extractPatchImages([toolAdd, agentUpdate, smallOnly], {
      hasBlob: (hash) => stored.has(hash),
      onBlob: (blob) => stored.set(blob.hash, blob),
      decodeAndHash,
      decode,
    })

    expect(extracted.changed).toBe(true)
    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(stored.size).toBe(1)
    expect(Buffer.from(stored.get(expectedHash)!.data).equals(largeBytes)).toBe(true)

    expect(extracted.patches[0]).toMatchObject({
      op: 'entry.add',
      entry: {
        content: [
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: expectedHash } },
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: smallBase64 } },
        ],
      },
    })
    expect(extracted.patches[1]).toEqual({
      op: 'entry.update',
      id: 'a:1',
      changes: {
        attachments: [{ kind: 'image', mimeType: 'image/png', blob: expectedHash }],
      },
    })
    expect(extracted.patches[2]).toBe(smallOnly)

    // Subsequent checkpoint reuses the cached hash without re-hashing or re-decoding when blob is already present.
    const checkpointBlobs = [...stored.values()]
    const prepared = prepareEntryImagesForWrite(
      [{ pos: 0, entry: toolAdd.entry }],
      checkpointBlobs,
      { decodeAndHash, decode },
    )
    expect(decodeAndHash).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(prepared.downgrades.get('t:1')?.get(largeBase64)).toBe(expectedHash)
  })
})
