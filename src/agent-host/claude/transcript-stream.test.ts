import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  chainForkedUuids,
  forkCut,
  forkedFromSessions,
  forkedUuids,
  hasDirectRef,
  rewindCut,
  transcriptRecords,
} from './rewind'
import { compactTranscriptRecord, readTranscriptRecords } from './transcript-stream'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function writeTempTranscript(content: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-transcript-stream-'))
  dirs.push(dir)
  const file = path.join(dir, 'session.jsonl')
  await writeFile(file, content, 'utf8')
  return file
}

describe('readTranscriptRecords', () => {
  it('matches legacy transcriptRecords across edge cases: no trailing newline, blank lines, bad lines, CRLF, U+2028/U+2029, and multibyte UTF-8 split across chunks', async () => {
    const rawRecords = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '你好世界 🚀 第一轮\u2028续行' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-think',
        parentUuid: 'u1',
        message: {
          id: 'msg_1',
          content: [
            { type: 'thinking', thinking: 'heavy reasoning '.repeat(20) },
            { type: 'tool_use', id: 'tu1', name: 'Read', input: { body: 'x'.repeat(200) } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'tr1',
        parentUuid: 'a1-think',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'huge output '.repeat(50) },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'tr1',
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: '回复一 ✨\u2029段落' }],
        },
      },
      { type: 'file-history-snapshot', content: { files: { 'a.ts': 'blob'.repeat(100) } } },
      {
        type: 'system',
        subtype: 'local_command',
        uuid: 'lc1',
        parentUuid: 'a1',
        content: '/usage',
      },
      {
        type: 'user',
        uuid: 'lc2',
        parentUuid: 'lc1',
        message: { role: 'user', content: '<local-command-stdout>42%</local-command-stdout>' },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'lc2',
        forkedFrom: { sessionId: 'parent-1', messageUuid: 'orig-u2' },
        message: {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'QUJD'.repeat(200) },
            },
            { type: 'text', text: '第二轮编辑目标 🎯' },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        message: { id: 'msg_2', content: [{ type: 'text', text: 'Done.' }] },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        parentUuid: null,
        logicalParentUuid: 'a2',
      },
      {
        type: 'user',
        uuid: 'cs1',
        parentUuid: 'cb1',
        isCompactSummary: true,
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation.',
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        parentUuid: 'cs1',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a3',
        parentUuid: 'u3',
        message: { id: 'msg_3', content: [{ type: 'text', text: 'Final 结尾' }] },
      },
    ]

    // Mix LF, CRLF, empty/whitespace lines, truncated/malformed lines, non-object JSON, and NO trailing newline.
    const serialized = [
      JSON.stringify(rawRecords[0]) + '\r\n',
      '\r\n',
      '   \n',
      '{"type":"user","uuid":"truncated',
      '\n',
      'null\n',
      '42\n',
      '"plain-string"\n',
      JSON.stringify(rawRecords[1]) + '\n',
      JSON.stringify(rawRecords[2]) + '\r\n',
      JSON.stringify(rawRecords[3]) + '\n',
      JSON.stringify(rawRecords[4]) + '\n',
      JSON.stringify(rawRecords[5]) + '\r\n',
      JSON.stringify(rawRecords[6]) + '\n',
      JSON.stringify(rawRecords[7]) + '\n',
      '\n',
      JSON.stringify(rawRecords[8]) + '\r\n',
      JSON.stringify(rawRecords[9]) + '\n',
      JSON.stringify(rawRecords[10]) + '\n',
      JSON.stringify(rawRecords[11]) + '\n',
      // Last line intentionally omits trailing newline.
      JSON.stringify(rawRecords[12]),
    ].join('')

    const file = await writeTempTranscript(serialized)
    const legacy = transcriptRecords(await readFile(file, 'utf8'))

    // Tiny prime chunk sizes force 3-byte CJK and 4-byte emoji UTF-8 sequences to split across reads.
    for (const highWaterMark of [5, 7, 13, 64]) {
      const streamed = await readTranscriptRecords(file, { highWaterMark })

      expect(rewindCut(streamed, { ref: 'u2', text: '第二轮编辑目标 🎯', occurrence: 1 })).toBe(
        rewindCut(legacy, { ref: 'u2', text: '第二轮编辑目标 🎯', occurrence: 1 }),
      )
      expect(rewindCut(streamed, { ref: 'orig-u2', text: '', occurrence: 1 })).toBe(
        rewindCut(legacy, { ref: 'orig-u2', text: '', occurrence: 1 }),
      )
      expect(rewindCut(streamed, { ref: null, text: '第二轮编辑目标 🎯', occurrence: 1 })).toBe(
        rewindCut(legacy, { ref: null, text: '第二轮编辑目标 🎯', occurrence: 1 }),
      )
      expect(rewindCut(streamed, { ref: null, text: '', occurrence: 3 })).toBe(
        rewindCut(legacy, { ref: null, text: '', occurrence: 3 }),
      )
      expect(
        rewindCut(streamed, { ref: 'u1', text: '你好世界 🚀 第一轮\u2028续行', occurrence: 1 }),
      ).toBe(rewindCut(legacy, { ref: 'u1', text: '你好世界 🚀 第一轮\u2028续行', occurrence: 1 }))

      expect(
        forkCut(streamed, { messageId: 'msg_1', text: '回复一 ✨\u2029段落', occurrence: 1 }),
      ).toBe(forkCut(legacy, { messageId: 'msg_1', text: '回复一 ✨\u2029段落', occurrence: 1 }))
      expect(forkCut(streamed, { messageId: 'msg_2', text: 'Done.', occurrence: 1 })).toBe(
        forkCut(legacy, { messageId: 'msg_2', text: 'Done.', occurrence: 1 }),
      )
      expect(forkCut(streamed, { messageId: 'msg_3', text: 'Final 结尾', occurrence: 1 })).toBe(
        forkCut(legacy, { messageId: 'msg_3', text: 'Final 结尾', occurrence: 1 }),
      )
      expect(
        forkCut(streamed, { messageId: 'acp-legacy', text: '回复一 ✨\u2029段落', occurrence: 1 }),
      ).toBe(
        forkCut(legacy, { messageId: 'acp-legacy', text: '回复一 ✨\u2029段落', occurrence: 1 }),
      )

      expect(forkedUuids(streamed)).toEqual(forkedUuids(legacy))
      expect(forkedFromSessions(streamed)).toEqual(forkedFromSessions(legacy))
      expect(hasDirectRef(streamed, 'orig-u2')).toBe(hasDirectRef(legacy, 'orig-u2'))
      expect(hasDirectRef(streamed, 'a3')).toBe(hasDirectRef(legacy, 'a3'))
      expect(chainForkedUuids({ u2: 'g2' }, streamed)).toEqual(
        chainForkedUuids({ u2: 'g2' }, legacy),
      )

      // Bulky payloads were dropped on parse while keeping semantics intact.
      const dumped = JSON.stringify(streamed)
      expect(dumped).not.toContain('heavy reasoning')
      expect(dumped).not.toContain('huge output')
      expect(dumped).not.toContain('QUJD')
      expect(dumped).not.toContain('file-history-snapshot')
    }
  })

  it('streams files larger than maxLineBytes without allocating a whole-file string and skips single oversized lines safely', async () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: [{ type: 'text', text: 'First' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { id: 'msg_1', content: [{ type: 'text', text: 'Reply 1' }] },
      }),
      // Single oversized line (> maxLineBytes=300) that spans multiple chunks.
      JSON.stringify({
        type: 'progress',
        data: 'z'.repeat(1200),
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        message: { role: 'user', content: [{ type: 'text', text: 'Second' }] },
      }),
      // Trailing oversized line without newline.
      JSON.stringify({
        type: 'progress',
        data: 'q'.repeat(1200),
      }),
    ].join('\n')

    const file = await writeTempTranscript(lines)
    const maxLineBytes = 300
    const decodedSizes: number[] = []

    const records = await readTranscriptRecords(file, {
      highWaterMark: 32,
      maxLineBytes,
      onDecodedLine: (n) => decodedSizes.push(n),
    })

    expect(decodedSizes.length).toBe(3)
    expect(Math.max(...decodedSizes)).toBeLessThanOrEqual(maxLineBytes)
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'a1', 'u2'])
    expect(rewindCut(records, { ref: 'u2', text: 'Second', occurrence: 1 })).toBe('a1')
  })

  it('skips a single oversized line even when it fits inside a single read chunk', async () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: [{ type: 'text', text: 'One' }] },
      }),
      JSON.stringify({ type: 'progress', payload: 'y'.repeat(500) }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'u1',
        message: { role: 'user', content: [{ type: 'text', text: 'Two' }] },
      }),
    ].join('\n')

    const file = await writeTempTranscript(lines)
    const decodedSizes: number[] = []
    const records = await readTranscriptRecords(file, {
      highWaterMark: 8192,
      maxLineBytes: 256,
      onDecodedLine: (n) => decodedSizes.push(n),
    })

    expect(decodedSizes.every((n) => n <= 256)).toBe(true)
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'u2'])
  })

  it('returns empty array for an empty file and propagates ENOENT for a missing file', async () => {
    const empty = await writeTempTranscript('')
    expect(await readTranscriptRecords(empty)).toEqual([])
    await expect(readTranscriptRecords(`${empty}.missing`)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('keeps minimal chain nodes for non-conversational records with uuid while dropping unchained snapshots', () => {
    expect(compactTranscriptRecord({ type: 'file-history-snapshot', files: {} })).toBeNull()
    expect(
      compactTranscriptRecord({
        type: 'progress',
        uuid: 'p1',
        parentUuid: 'a1',
        data: { huge: 'payload' },
      }),
    ).toEqual({
      type: 'progress',
      uuid: 'p1',
      parentUuid: 'a1',
    })
  })
})
