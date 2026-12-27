import { describe, expect, it } from 'vitest'
import {
  COMPRESS_ENTRY_MIN_CHARS,
  decodeStoredEntryJson,
  decodeStoredEntryRow,
  detectStoredEntryFormat,
  encodeLegacyEntryJson,
  encodeStoredEntry,
  entryMentionsText,
  ENTRY_GZIP_PREFIX,
  hasStoredBlobRef,
  isCompressibleEntry,
  storedEntryByteLength,
} from './entry-codec'

function makeIncompressibleUtf8(minBytes: number): string {
  let seed = 0x12345678
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed >>> 0
  }
  const ascii: string[] = []
  for (let c = 0x20; c <= 0x7e; c++) {
    if (c !== 0x22 && c !== 0x5c) ascii.push(String.fromCharCode(c))
  }
  const extended: string[] = []
  for (let c = 0x00a0; c <= 0x024f; c++) extended.push(String.fromCharCode(c))
  let out = ''
  while (Buffer.byteLength(out, 'utf8') < minBytes) {
    out += next() % 100 < 75 ? ascii[next() % ascii.length]! : extended[next() % extended.length]!
  }
  return out
}

describe('entry-codec', () => {
  it('encodes legacy format identically to KTGZ while skipping entries with stored blob refs', () => {
    const bigText = 'TOOL_OUTPUT_LINE_0123456789abcdef\n'.repeat(200)
    const plainTool = {
      kind: 'tool',
      id: 't-plain',
      content: [{ type: 'markdown', markdown: bigText }],
    }
    const blobTool = {
      kind: 'tool',
      id: 't-blob',
      content: [
        { type: 'markdown', markdown: bigText },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'a'.repeat(64) } },
      ],
    }

    const legacyPlain = encodeStoredEntry(plainTool, JSON.stringify(plainTool))
    expect(legacyPlain.jsonZstd).toBeNull()
    expect(legacyPlain.json.startsWith(ENTRY_GZIP_PREFIX)).toBe(true)
    expect(detectStoredEntryFormat(legacyPlain.json, legacyPlain.jsonZstd)).toBe('ktgz')
    expect(decodeStoredEntryRow(legacyPlain.json, legacyPlain.jsonZstd)).toBe(
      JSON.stringify(plainTool),
    )

    const legacyBlob = encodeStoredEntry(blobTool, JSON.stringify(blobTool))
    expect(legacyBlob.jsonZstd).toBeNull()
    expect(legacyBlob.json.startsWith('{')).toBe(true)
    expect(hasStoredBlobRef(blobTool)).toBe(true)
    expect(detectStoredEntryFormat(legacyBlob.json, legacyBlob.jsonZstd)).toBe('plain')
  })

  it('encodes >= 4 KB settled entries (including blob-bearing tool outputs) into binary zstd when enabled', () => {
    const bigText = 'ZSTD_TOOL_OUTPUT_LINE_0123456789abcdef\n'.repeat(200)
    const blobTool = {
      kind: 'tool',
      id: 't-zstd-blob',
      content: [
        { type: 'markdown', markdown: bigText },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'b'.repeat(64) } },
      ],
    }
    const blobJson = JSON.stringify(blobTool)
    const encoded = encodeStoredEntry(blobTool, blobJson, { format: 'zstd' })

    expect(encoded.json).toBe('')
    expect(encoded.jsonZstd).toBeInstanceOf(Uint8Array)
    expect(encoded.jsonZstd!.byteLength).toBeGreaterThan(0)
    expect(encoded.jsonZstd!.byteLength).toBeLessThan(Buffer.byteLength(blobJson, 'utf8') * 0.2)
    expect(detectStoredEntryFormat(encoded.json, encoded.jsonZstd)).toBe('zstd')
    expect(decodeStoredEntryRow(encoded.json, encoded.jsonZstd)).toBe(blobJson)
    expect(storedEntryByteLength(encoded.json, encoded.jsonZstd)).toBe(encoded.jsonZstd!.byteLength)

    // Compare zstd binary size vs KTGZ base64 size on identical payload without blob ref.
    const plainTool = {
      kind: 'tool',
      id: 't-compare',
      content: [{ type: 'markdown', markdown: bigText }],
    }
    const plainJson = JSON.stringify(plainTool)
    const ktgz = encodeLegacyEntryJson(plainTool, plainJson, false)
    const zstd = encodeStoredEntry(plainTool, plainJson, { format: 'zstd' })
    expect(zstd.jsonZstd!.byteLength).toBeLessThan(Buffer.byteLength(ktgz, 'utf8'))
  })

  it('respects >= 4 KB threshold, settled streaming guard, non-compressible kinds, and >= 15% savings guard in zstd mode', () => {
    const smallTool = {
      kind: 'tool',
      id: 't-small',
      content: [{ type: 'markdown', markdown: 'x'.repeat(COMPRESS_ENTRY_MIN_CHARS - 200) }],
    }
    const small = encodeStoredEntry(smallTool, JSON.stringify(smallTool), { format: 'zstd' })
    expect(small.jsonZstd).toBeNull()
    expect(small.json).toBe(JSON.stringify(smallTool))

    const streamingAgent = {
      kind: 'agent',
      id: 'a-stream',
      markdown: 'streaming line\n'.repeat(400),
      streaming: true,
    }
    expect(isCompressibleEntry(streamingAgent)).toBe(false)
    const streaming = encodeStoredEntry(streamingAgent, JSON.stringify(streamingAgent), {
      format: 'zstd',
    })
    expect(streaming.jsonZstd).toBeNull()

    const userEntry = {
      kind: 'user',
      id: 'u-big',
      content: [{ type: 'text', text: 'user prompt line\n'.repeat(400) }],
    }
    expect(isCompressibleEntry(userEntry)).toBe(false)
    const userEnc = encodeStoredEntry(userEntry, JSON.stringify(userEntry), { format: 'zstd' })
    expect(userEnc.jsonZstd).toBeNull()

    const randomTool = {
      kind: 'tool',
      id: 't-random',
      content: [{ type: 'markdown', markdown: makeIncompressibleUtf8(4_500) }],
    }
    const randomJson = JSON.stringify(randomTool)
    const randomEnc = encodeStoredEntry(randomTool, randomJson, { format: 'zstd' })
    expect(randomEnc.jsonZstd).toBeNull()
    expect(randomEnc.json).toBe(randomJson)
  })

  it('returns null cleanly when zstd or KTGZ payloads are corrupt or empty', () => {
    expect(decodeStoredEntryRow('', new Uint8Array([0x01, 0x02, 0x03]))).toBeNull()
    expect(decodeStoredEntryRow('', new Uint8Array(0))).toBeNull()
    expect(detectStoredEntryFormat('', new Uint8Array(0))).toBeNull()
    expect(decodeStoredEntryRow(`${ENTRY_GZIP_PREFIX}not-valid-gzip`)).toBeNull()
    expect(decodeStoredEntryJson(123)).toBeNull()
  })

  it('matches user, agent, and tool text/location/diff mentions consistently in JS', () => {
    const userEntry = {
      kind: 'user',
      id: 'u-1',
      content: [{ type: 'text', text: 'Inspect C:\\shots\\"preview".png please' }],
    }
    const agentEntry = {
      kind: 'agent',
      id: 'a-1',
      markdown: 'Opened /tmp/report.png',
    }
    const toolLocEntry = {
      kind: 'tool',
      id: 't-1',
      toolKind: 'read',
      locations: [{ path: '/repo/src/a.ts' }],
      content: [],
    }
    const toolDiffEntry = {
      kind: 'tool',
      id: 't-2',
      toolKind: 'edit',
      locations: [],
      content: [{ type: 'diff', path: '/repo/src/b.ts', oldText: 'a', newText: 'b' }],
    }
    const toolImageEntry = {
      kind: 'tool',
      id: 't-3',
      toolKind: 'read',
      locations: [{ path: '/repo/src/blocked.png' }],
      content: [
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'c'.repeat(64) } },
      ],
    }

    expect(entryMentionsText(userEntry, 'C:\\shots\\"preview".png')).toBe(true)
    expect(entryMentionsText(userEntry, 'absent')).toBe(false)
    expect(entryMentionsText(agentEntry, '/tmp/report.png')).toBe(true)
    expect(entryMentionsText(toolLocEntry, '/repo/src/a.ts')).toBe(true)
    expect(entryMentionsText(toolDiffEntry, '/repo/src/b.ts')).toBe(true)
    expect(entryMentionsText(toolImageEntry, '/repo/src/blocked.png')).toBe(false)
  })
})
