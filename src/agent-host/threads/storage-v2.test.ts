import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { applyReverseHunks, hunksOfDiff } from '@shared/diff-hunks'
import type { ContentRef, ThreadEntry } from '@shared/thread'
import { INDEX_FILE, SearchIndex } from '../search/index'
import { IndexReads } from '../search/reads'
import { inThreadWorker } from '../testing/thread-worker'
import { blobFilePath, blobHash, blobsDirForDb, writeExternalBlobFile } from './blob-store'
import { ThreadDb, type ThreadStorageOptions } from './db'
import { schemaAt, SCHEMA_VERSION } from './schema'
import {
  DIFF_COMPACTION_STATE_KEY,
  DiffCompactor,
  KTGZ_BACKFILL_STATE_KEY,
  parseDiffCompactionState,
  parseKtgzBackfillState,
} from './diff-compactor'
import { INLINE_MEDIA_LIMIT, type PositionedEntry, type ThreadHead } from './model'
import { ThreadStore } from './store'

const dirs: string[] = []
const stores: ThreadStore[] = []
const head: ThreadHead = { agentId: 'fake-agent', acpSessionId: 'acp-v2' }
const LEGACY: ThreadStorageOptions = { entryFormat: 'legacy', externalBlobs: false }

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'kettu-storage-v2-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function zstdJson(value: unknown): Uint8Array {
  const raw = Buffer.from(JSON.stringify(value), 'utf8')
  const compressed = zstdCompressSync(raw, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
  })
  return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength)
}

function makeTool(
  id: string,
  content: Extract<ThreadEntry, { kind: 'tool' }>['content'],
  options?: {
    toolKind?: Extract<ThreadEntry, { kind: 'tool' }>['toolKind']
    locations?: Extract<ThreadEntry, { kind: 'tool' }>['locations']
  },
): Extract<ThreadEntry, { kind: 'tool' }> {
  return {
    kind: 'tool',
    id,
    title: `Tool ${id}`,
    toolKind: options?.toolKind ?? 'execute',
    status: 'completed',
    content,
    locations: options?.locations ?? [],
    permission: null,
    permissionResult: null,
  }
}

describe('Schema v19 -> v20 migration and the formats rows are stored in', () => {
  it('migrates v19 databases cleanly to v20 while preserving legacy entries and blobs', () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(19)} PRAGMA user_version = 19; COMMIT;`)
    const legacyBlobBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 128, 0x41)
    const legacyHash = blobHash(legacyBlobBytes)
    const legacyUser: ThreadEntry = {
      kind: 'user',
      id: 'u-v19',
      content: [{ type: 'text', text: 'Legacy v19 message' }],
    }
    const legacyAgent: ThreadEntry = {
      kind: 'agent',
      id: 'a-v19',
      markdown: 'Legacy reply referencing https://github.com/KettuAI/Kettu/issues/13073',
      attachments: [{ kind: 'image', mimeType: 'image/png', blob: legacyHash }],
      streaming: false,
    }
    raw
      .prepare(
        `INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at)
         VALUES ('s-v19', 'fake-agent', 'acp-19', ?, 2, 100)`,
      )
      .run(
        JSON.stringify({
          title: 'v19',
          config: [],
          commands: [],
          usage: null,
          subagent: null,
          context: null,
          sideChat: null,
          speed: null,
          lastRequest: null,
          turnCache: null,
        }),
      )
    raw
      .prepare(
        'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('s-v19', 0, 0, 'u-v19', 'user', JSON.stringify(legacyUser))
    raw
      .prepare(
        'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('s-v19', 1, 0, 'a-v19', 'agent', JSON.stringify(legacyAgent))
    raw
      .prepare('INSERT INTO blobs (session_id, hash, mime, data) VALUES (?, ?, ?, ?)')
      .run('s-v19', legacyHash, 'image/png', legacyBlobBytes)
    raw.close()

    const db = ThreadDb.open(file, () => {})
    try {
      expect(db.status).toBe('ok')
      expect(db.page('s-v19', null)?.entries).toEqual([legacyUser, legacyAgent])
      expect(db.hasBlob('s-v19', legacyHash)).toBe(true)
      expect(db.blob('s-v19', legacyHash)).toEqual({
        hash: legacyHash,
        mime: 'image/png',
        data: new Uint8Array(legacyBlobBytes),
      })

      // Reader opens v20 cleanly and sees legacy blobs & entries.
      const reader = ThreadDb.openReader(file, () => {})
      try {
        expect(reader.page('s-v19', null)?.entries).toEqual([legacyUser, legacyAgent])
        expect(reader.hasBlob('s-v19', legacyHash)).toBe(true)
        expect(reader.blob('s-v19', legacyHash)?.data).toEqual(new Uint8Array(legacyBlobBytes))
      } finally {
        reader.close()
      }
    } finally {
      db.close()
    }

    const check = new DatabaseSync(file)
    try {
      expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
      expect(SCHEMA_VERSION).toBe(20)
      const cols = check
        .prepare("SELECT name FROM pragma_table_info('entries')")
        .all()
        .map((r) => String(r.name))
      expect(cols).toContain('json_zstd')
      expect(
        check.prepare("SELECT json_zstd FROM entries WHERE entry_id = 'u-v19'").get()!.json_zstd,
      ).toBeNull()
      const tables = check
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name))
      expect(tables).toContain('blob_refs')
      expect(tables).toContain('blobs')
      const indexes = check
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => String(r.name))
      expect(indexes).toContain('blob_refs_by_hash')
    } finally {
      check.close()
    }
  })

  it('writes binary zstd rows and media files by default, and the older format when asked', () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const bigText = 'DEFAULT_WRITE_LINE_0123456789\n'.repeat(200)
    const imgBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 512, 0x22)
    const imgHash = blobHash(imgBytes)

    const write = (sessionId: string, storage?: ThreadStorageOptions): void => {
      const db = ThreadDb.open(file, () => {}, Date.now, null, storage)
      try {
        db.write(sessionId, {
          head,
          entries: [
            {
              pos: 0,
              entry: makeTool('t-big', [{ type: 'markdown', markdown: bigText }]),
            },
            {
              pos: 1,
              entry: makeTool('t-img', [
                { type: 'markdown', markdown: bigText },
                {
                  type: 'ref',
                  ref: { kind: 'image', mimeType: 'image/png', data: imgBytes.toString('base64') },
                },
              ]),
            },
          ],
        })
      } finally {
        db.close()
      }
    }
    const stored = (raw: DatabaseSync, sessionId: string, entryId: string) =>
      raw
        .prepare('SELECT json, json_zstd FROM entries WHERE session_id = ? AND entry_id = ?')
        .get(sessionId, entryId)!

    write('s-old', LEGACY)
    expect(existsSync(blobsDirForDb(file))).toBe(false)
    write('s-new')
    expect(existsSync(blobFilePath(blobsDirForDb(file), imgHash))).toBe(true)

    const raw = new DatabaseSync(file)
    try {
      expect(String(stored(raw, 's-old', 't-big').json).startsWith('KTGZ:')).toBe(true)
      expect(stored(raw, 's-old', 't-big').json_zstd).toBeNull()
      expect(String(stored(raw, 's-old', 't-img').json).startsWith('{')).toBe(true)
      expect(stored(raw, 's-old', 't-img').json_zstd).toBeNull()
      for (const id of ['t-big', 't-img']) {
        expect(stored(raw, 's-new', id).json).toBe('')
        expect(stored(raw, 's-new', id).json_zstd).toBeInstanceOf(Uint8Array)
      }
      expect(raw.prepare('SELECT session_id, hash FROM blobs').all()).toEqual([
        { session_id: 's-old', hash: imgHash },
      ])
      expect(raw.prepare('SELECT session_id, hash FROM blob_refs').all()).toEqual([
        { session_id: 's-new', hash: imgHash },
      ])
    } finally {
      raw.close()
    }

    const db = ThreadDb.open(file, () => {})
    try {
      expect(db.page('s-new', null)?.entries).toEqual(db.page('s-old', null)?.entries)
      expect(db.blob('s-new', imgHash)).toEqual(db.blob('s-old', imgHash))
      // What a crash leaves between writing a file and its row.
      const lost = Buffer.from('written, never named')
      writeExternalBlobFile(blobsDirForDb(file), blobHash(lost), lost)
      expect(db.sweepBlobs()).toBe(1)
      expect(db.hasBlob('s-new', imgHash)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('serves mixed plaintext, KTGZ, and json_zstd rows identically across all read, search, mention, outline, output, sentRefs, and diff-compactor paths', () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const sentHash = 'ab'.repeat(32)
    const imgBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 1024, 0x33)
    const imgHash = blobHash(imgBytes)

    // 1. Seed plaintext + KTGZ rows via default legacy writer.
    const legacyDb = ThreadDb.open(file, () => {}, Date.now, null, LEGACY)
    const plainUser: ThreadEntry = {
      kind: 'user',
      id: 'u-plain',
      at: 1000,
      content: [{ type: 'text', text: 'PLAIN_USER_NEEDLE check C:\\plain\\"shot".png' }],
    }
    const ktgzAgent: ThreadEntry = {
      kind: 'agent',
      id: 'a-ktgz',
      markdown:
        `${'KTGZ_AGENT_NEEDLE repeated line.\n'.repeat(200)}` +
        'Linked https://github.com/KettuAI/Kettu/pull/1001 and C:\\ktgz\\"shot".png',
      attachments: [],
      streaming: false,
    }
    const ktgzTool: ThreadEntry = makeTool(
      't-ktgz',
      [{ type: 'markdown', markdown: 'KTGZ_TOOL_NEEDLE line\n'.repeat(220) }],
      { toolKind: 'read', locations: [{ path: '/repo/ktgz-file.ts' }] },
    )
    const plainTurnEnd: ThreadEntry = {
      kind: 'turn_end',
      id: 'end-0',
      stopReason: 'end_turn',
      durationMs: 1200,
      usage: {
        models: [
          {
            model: 'test-model',
            input: 10,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 0.25,
          },
        ],
        costUsd: 0.25,
      },
    }
    legacyDb.write('s-mix', {
      head,
      entries: [
        { pos: 0, entry: plainUser },
        { pos: 1, entry: ktgzAgent },
        { pos: 2, entry: ktgzTool },
        { pos: 3, entry: plainTurnEnd },
      ],
    })
    legacyDb.close()

    // 2. Append zstd rows (including a large tool entry with a stored blob ref!) via zstd + external writer.
    const zstdDb = ThreadDb.open(file, () => {}, Date.now, null, {
      entryFormat: 'zstd',
      externalBlobs: true,
    })
    const zstdToolWithBlob: ThreadEntry = makeTool(
      't-zstd-blob',
      [
        { type: 'markdown', markdown: 'ZSTD_BLOB_TOOL_NEEDLE line\n'.repeat(240) },
        {
          type: 'ref',
          ref: { kind: 'image', mimeType: 'image/png', data: imgBytes.toString('base64') },
        },
      ],
      { toolKind: 'execute' },
    )
    const zstdToolPath: ThreadEntry = makeTool(
      't-zstd-path',
      [
        {
          type: 'diff',
          path: 'C:\\zstd\\"diff".ts',
          oldText: 'old\n',
          newText: 'ZSTD_DIFF_NEEDLE\n'.repeat(300),
        },
      ],
      { toolKind: 'edit', locations: [{ path: '/repo/zstd-loc.ts' }] },
    )
    const zstdThought: ThreadEntry = {
      kind: 'thought',
      id: 'th-zstd',
      markdown: 'ZSTD_THOUGHT_NEEDLE reasoning step\n'.repeat(220),
      streaming: false,
    }
    const zstdAgent: ThreadEntry = {
      kind: 'agent',
      id: 'a-zstd',
      markdown:
        `${'ZSTD_AGENT_NEEDLE final summary line.\n'.repeat(200)}` +
        'See https://github.com/KettuAI/Kettu/issues/2002 and C:\\zstd\\"preview".png',
      attachments: [],
      streaming: false,
    }
    zstdDb.write('s-mix', {
      head,
      entries: [
        { pos: 4, entry: zstdToolWithBlob },
        { pos: 5, entry: zstdToolPath },
        { pos: 6, entry: zstdThought },
        { pos: 7, entry: zstdAgent },
      ],
    })
    zstdDb.close()

    // 3. Also inject zstd-encoded user, artifact, and turn_end rows directly to verify SQL guards
    //    never fail with malformed JSON even if non-default kinds ever carry `json_zstd`.
    const zstdUser: ThreadEntry = {
      kind: 'user',
      id: 'u-zstd',
      at: 2000,
      content: [
        {
          type: 'text',
          text: `ZSTD_USER_NEEDLE inspect attachments/sent/${sentHash}.png and C:\\zstd-user\\"pic".png`,
        },
      ],
    }
    const zstdArtifact: ThreadEntry = {
      kind: 'artifact',
      id: 'art-zstd',
      artifactId: 'art_zstd_1',
      title: 'Zstd Report',
      action: 'create',
      version: 1,
      writes: 1,
      after: null,
    }
    const zstdTurnEnd: ThreadEntry = {
      kind: 'turn_end',
      id: 'end-1',
      stopReason: 'end_turn',
      durationMs: 3450,
      usage: {
        models: [
          {
            model: 'test-model',
            input: 5,
            output: 15,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 0.75,
          },
        ],
        costUsd: 0.75,
      },
    }
    const raw = new DatabaseSync(file)
    try {
      // Confirm all three formats coexist in the same session.
      expect(
        String(
          raw.prepare("SELECT json FROM entries WHERE entry_id = 'u-plain'").get()!.json,
        ).startsWith('{'),
      ).toBe(true)
      expect(
        String(
          raw.prepare("SELECT json FROM entries WHERE entry_id = 'a-ktgz'").get()!.json,
        ).startsWith('KTGZ:'),
      ).toBe(true)
      const zstdRow = raw
        .prepare("SELECT json, json_zstd FROM entries WHERE entry_id = 't-zstd-blob'")
        .get()!
      expect(zstdRow.json).toBe('')
      expect(zstdRow.json_zstd).toBeInstanceOf(Uint8Array)

      const insertZstd = raw.prepare(
        'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json, json_zstd) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      insertZstd.run('s-mix', 8, 8, 'u-zstd', 'user', '', zstdJson(zstdUser))
      insertZstd.run('s-mix', 9, 8, 'art-zstd', 'artifact', '', zstdJson(zstdArtifact))
      insertZstd.run('s-mix', 10, 8, 'end-1', 'turn_end', '', zstdJson(zstdTurnEnd))
      raw.prepare("UPDATE threads SET next_pos = 11 WHERE session_id = 's-mix'").run()
    } finally {
      raw.close()
    }

    // 4. Every format reads the same.
    const expectedBlobRefTool: ThreadEntry = makeTool(
      't-zstd-blob',
      [
        { type: 'markdown', markdown: 'ZSTD_BLOB_TOOL_NEEDLE line\n'.repeat(240) },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: imgHash } },
      ],
      { toolKind: 'execute' },
    )
    const expectedAll: ThreadEntry[] = [
      plainUser,
      ktgzAgent,
      ktgzTool,
      plainTurnEnd,
      expectedBlobRefTool,
      zstdToolPath,
      zstdThought,
      zstdAgent,
      zstdUser,
      zstdArtifact,
      zstdTurnEnd,
    ]

    const db = ThreadDb.open(file, () => {})
    const reader = ThreadDb.openReader(file, () => {})
    const searchIndex = SearchIndex.open(path.join(dir, INDEX_FILE), () => {})
    try {
      for (const conn of [db, reader]) {
        expect(conn.page('s-mix', null)?.entries).toEqual(expectedAll)
        expect(conn.page('s-mix', 8)?.entries).toEqual(expectedAll.slice(0, 8))
        expect(
          conn.pageWindow('s-mix', 11, { from: 4, alignTurn: false })?.entries.map((e) => e.id),
        ).toContain('t-zstd-blob')
        expect(conn.tail('s-mix', 4)?.entries).toEqual(expectedAll.slice(4))
        expect(conn.entry('s-mix', 't-zstd-blob')?.entry).toEqual(expectedBlobRefTool)
        expect(conn.entry('s-mix', 't-zstd-blob', 'inline')?.entry).toEqual(zstdToolWithBlob)
        expect(conn.load('s-mix')?.entries.map((e) => e.entry)).toEqual(expectedAll)

        // loadEncoded + windowEncoded decode zstd rows and validate blob refs on zstd rows.
        const encoded = conn.loadEncoded('s-mix')
        expect(encoded?.kind).toBe('raw')
        if (encoded?.kind === 'raw') {
          const dec = new TextDecoder()
          const restored = encoded.payload.entryChunks.flatMap(
            (chunk) => JSON.parse(dec.decode(chunk)) as PositionedEntry[],
          )
          expect(restored.map((item) => item.entry)).toEqual(expectedAll)
        }
        const windowed = conn.windowEncoded('s-mix', true)
        expect(windowed?.kind).toBe('raw')
        if (windowed?.kind === 'raw') {
          const dec = new TextDecoder()
          const restored = windowed.payload.entryChunks.flatMap(
            (chunk) => JSON.parse(dec.decode(chunk)) as PositionedEntry[],
          )
          expect(restored.map((item) => item.entry)).toEqual(expectedAll)
        }

        // Outline, outputs (linkingReplies, lastReply, artifactWrites, turnMs), usages, titleEntries, latestTurnReply.
        expect(conn.outline('s-mix')?.entries.map((r) => r.entryId)).toEqual(['u-plain', 'u-zstd'])
        const outputs = conn.outputs('s-mix')
        expect(outputs?.outputs.artifacts).toEqual([{ id: 'art_zstd_1', title: 'Zstd Report' }])
        expect(outputs?.outputs.references).toEqual([
          'https://github.com/KettuAI/Kettu/issues/2002',
          'https://github.com/KettuAI/Kettu/pull/1001',
        ])
        expect(outputs?.outputs.reply?.startsWith('ZSTD_AGENT_NEEDLE')).toBe(true)
        expect(outputs?.outputs.turnMs).toBe(3450)

        expect(conn.usages(['s-mix'])['s-mix']?.cost?.amount).toBeCloseTo(1.0, 6)
        expect(conn.titleEntries('s-mix')?.entries.map((e) => e.id)).toEqual([
          'u-plain',
          'a-ktgz',
          'a-zstd',
          'u-zstd',
        ])
        expect(conn.latestTurnReply('s-mix')?.reply).toBeNull()
        expect(conn.byKind('s-mix', 'thought')?.entries.map((e) => e.entry.id)).toEqual(['th-zstd'])
        expect(conn.history('s-mix', null, 1)?.entries.map((e) => e.entry.id)).toEqual([
          'u-zstd',
          'art-zstd',
          'end-1',
        ])

        // Mentions across all 3 formats (both JSON-literal-safe and escaped Windows paths).
        expect(conn.mentions('s-mix', 'PLAIN_USER_NEEDLE')).toBe(true)
        expect(conn.mentions('s-mix', 'C:\\plain\\"shot".png')).toBe(true)
        expect(conn.mentions('s-mix', 'C:\\ktgz\\"shot".png')).toBe(true)
        expect(conn.mentions('s-mix', '/repo/ktgz-file.ts')).toBe(true)
        expect(conn.mentions('s-mix', 'C:\\zstd\\"preview".png')).toBe(true)
        expect(conn.mentions('s-mix', 'C:\\zstd\\"diff".ts')).toBe(true)
        expect(conn.mentions('s-mix', '/repo/zstd-loc.ts')).toBe(true)
        expect(conn.mentions('s-mix', 'C:\\zstd-user\\"pic".png')).toBe(true)
        expect(conn.mentions('s-mix', '/repo/nonexistent.ts')).toBe(false)

        // sentRefs detects attachment hashes inside zstd user rows.
        expect(conn.sentRefs(null).hashes).toContain(sentHash)

        // messagesIn + IndexReads fallback scan over threads.db (when session is unindexed).
        const indexed = conn.messagesIn('s-mix', 0, 20)
        expect(indexed.map((m) => m.entryId)).toEqual([
          'u-plain',
          'a-ktgz',
          't-ktgz',
          't-zstd-blob',
          't-zstd-path',
          'th-zstd',
          'a-zstd',
          'u-zstd',
        ])
      }

      // Direct search/reads.ts fallback scan over threads.db finds plaintext, KTGZ, and zstd rows.
      const reads = new IndexReads(path.join(dir, INDEX_FILE), db, () => {}, null)
      try {
        expect(
          reads.findIn('s-mix', ['plain_user_needle'], 10).matches.map((m) => m.entryId),
        ).toEqual(['u-plain'])
        expect(
          reads.findIn('s-mix', ['ktgz_agent_needle'], 10).matches.map((m) => m.entryId),
        ).toEqual(['a-ktgz'])
        expect(
          reads.findIn('s-mix', ['zstd_blob_tool_needle'], 10).matches.map((m) => m.entryId),
        ).toEqual(['t-zstd-blob'])
        expect(
          reads.findIn('s-mix', ['zstd_agent_needle'], 10).matches.map((m) => m.entryId),
        ).toEqual(['a-zstd'])
        expect(
          reads.findIn('s-mix', ['zstd_user_needle'], 10).matches.map((m) => m.entryId),
        ).toEqual(['u-zstd'])
      } finally {
        reads.close()
      }
    } finally {
      searchIndex.close()
      reader.close()
      db.close()
    }
  })

  it('keeps diff-compactor lossless on zstd tool diffs and skips zstd rows during KTGZ backfill', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const oldLines = Array.from({ length: 1200 }, (_, i) => `const line_${i} = 'original_${i}';`)
    const newLines = [...oldLines]
    newLines[600] = "const line_600 = 'edited_600';"
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const zstdDb = ThreadDb.open(file, () => {}, Date.now, null, { entryFormat: 'zstd' })
    const editTool = makeTool(
      't-zstd-edit',
      [{ type: 'diff', path: '/repo/big.ts', oldText, newText }],
      { toolKind: 'edit' },
    )
    const nonDiffZstd = makeTool('t-zstd-keep', [
      { type: 'markdown', markdown: 'NON_DIFF_ZSTD_LINE\n'.repeat(300) },
    ])
    zstdDb.write('s-compact', {
      head,
      entries: [
        { pos: 0, entry: editTool },
        { pos: 1, entry: nonDiffZstd },
      ],
    })
    await new Promise<void>((resolve) => {
      const compactor = new DiffCompactor(zstdDb, () => {}, {
        startDelayMs: 0,
        sliceRestMs: 0,
        batchSize: 4,
        onIdle: () => {
          compactor.stop()
          resolve()
        },
      })
      compactor.start()
    })

    const diffState = parseDiffCompactionState(
      zstdDb.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    const backfillState = parseKtgzBackfillState(
      zstdDb.maintenanceGet(KTGZ_BACKFILL_STATE_KEY)?.value ?? null,
    )
    expect(diffState.status).toBe('done')
    expect(diffState.compacted).toBe(1)
    expect(backfillState.status).toBe('done')
    expect(backfillState.compressed).toBe(0)

    const compacted = zstdDb.entry('s-compact', 't-zstd-edit')?.entry
    expect(compacted?.kind).toBe('tool')
    if (compacted?.kind === 'tool') {
      const diff = compacted.content[0]
      expect(diff?.type).toBe('diff')
      if (diff?.type === 'diff') {
        const hunks = hunksOfDiff(diff)
        expect(diff.oldText).not.toBeNull()
        expect(diff.oldText!.length).toBeLessThan(oldText.length)
        expect(diff.newText.length).toBeLessThan(newText.length)
        expect(hunks?.length).toBeGreaterThan(0)
        expect(applyReverseHunks(newText, hunks!)).toEqual({ ok: true, text: oldText })
      }
    }
    expect(zstdDb.entry('s-compact', 't-zstd-keep')?.entry).toEqual(nonDiffZstd)
    zstdDb.close()

    // Non-diff zstd row must remain zstd (never overwritten by KTGZ backfill).
    const raw = new DatabaseSync(file)
    try {
      const row = raw
        .prepare("SELECT json, json_zstd FROM entries WHERE entry_id = 't-zstd-keep'")
        .get()!
      expect(row.json).toBe('')
      expect(row.json_zstd).toBeInstanceOf(Uint8Array)
    } finally {
      raw.close()
    }
  })

  it('protects blobs referenced by zstd entries when clearing set_aside and deduplicates/prunes external blobs across sessions', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'threads.db')
    const blobsDir = blobsDirForDb(file)

    const legacyBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 256, 0x11)
    const legacyHash = blobHash(legacyBytes)
    const sharedBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 512, 0x44)
    const sharedHash = blobHash(sharedBytes)
    const asideOnlyBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 384, 0x55)
    const asideOnlyHash = blobHash(asideOnlyBytes)

    // Write one legacy blob into s1 first.
    const legacyDb = ThreadDb.open(file, () => {}, Date.now, null, LEGACY)
    const legacyImgRef: ContentRef = {
      kind: 'image',
      mimeType: 'image/png',
      data: legacyBytes.toString('base64'),
    }
    legacyDb.write('s1', {
      head,
      entries: [{ pos: 0, entry: makeTool('t-legacy-blob', [{ type: 'ref', ref: legacyImgRef }]) }],
    })
    legacyDb.close()

    // Now write external blobs + zstd entries into s1 and s2 sharing `sharedHash`.
    const db = ThreadDb.open(file, () => {}, Date.now, null, {
      entryFormat: 'zstd',
      externalBlobs: true,
    })
    const bigToolWithSharedBlob = makeTool('t-zstd-shared', [
      { type: 'markdown', markdown: 'BIG_TOOL_KEEPING_BLOB\n'.repeat(250) },
      {
        type: 'ref',
        ref: { kind: 'image', mimeType: 'image/png', data: sharedBytes.toString('base64') },
      },
    ])
    const asideWithBoth = makeTool('t-aside', [
      {
        type: 'ref',
        ref: { kind: 'image', mimeType: 'image/png', data: sharedBytes.toString('base64') },
      },
      {
        type: 'ref',
        ref: { kind: 'image', mimeType: 'image/png', data: asideOnlyBytes.toString('base64') },
      },
    ])

    db.write('s1', {
      head,
      entries: [{ pos: 1, entry: bigToolWithSharedBlob }],
      setAside: [{ pos: 2, entry: asideWithBoth }],
    })
    db.write('s2', {
      head,
      entries: [
        {
          pos: 0,
          entry: makeTool('t-s2-shared', [
            {
              type: 'ref',
              ref: { kind: 'image', mimeType: 'image/png', data: sharedBytes.toString('base64') },
            },
          ]),
        },
      ],
    })

    // Same session reads BOTH legacy SQLite blob and external state/blobs file seamlessly.
    expect(db.hasBlob('s1', legacyHash)).toBe(true)
    expect(db.hasBlob('s1', sharedHash)).toBe(true)
    expect(db.hasBlob('s1', asideOnlyHash)).toBe(true)
    expect(db.blob('s1', legacyHash)?.data).toEqual(new Uint8Array(legacyBytes))
    expect(db.blob('s1', sharedHash)?.data).toEqual(new Uint8Array(sharedBytes))
    expect(existsSync(blobFilePath(blobsDir, sharedHash))).toBe(true)
    expect(existsSync(blobFilePath(blobsDir, asideOnlyHash))).toBe(true)

    // Clearing set_aside MUST keep `sharedHash` (still referenced inside zstd entry `t-zstd-shared`)
    // and delete `asideOnlyHash` (no longer referenced anywhere).
    db.write('s1', { head, entries: [], setAside: [] })
    expect(db.hasBlob('s1', sharedHash)).toBe(true)
    expect(existsSync(blobFilePath(blobsDir, sharedHash))).toBe(true)
    expect(db.hasBlob('s1', asideOnlyHash)).toBe(false)
    expect(existsSync(blobFilePath(blobsDir, asideOnlyHash))).toBe(false)

    // Removing s1 leaves s2's reference intact, so the deduplicated external file stays on disk.
    db.remove(['s1'])
    expect(db.hasBlob('s1', sharedHash)).toBe(false)
    expect(db.hasBlob('s2', sharedHash)).toBe(true)
    expect(existsSync(blobFilePath(blobsDir, sharedHash))).toBe(true)

    // Failed write (conflict) rolls back cleanly without leaking newly written external blob files.
    const rollbackBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 128, 0x66)
    const rollbackHash = blobHash(rollbackBytes)
    expect(() =>
      db.write('s2', {
        head,
        blobs: [{ hash: rollbackHash, mime: 'image/png', data: new Uint8Array(rollbackBytes) }],
        entries: [
          {
            pos: 5,
            entry: makeTool('t-s2-shared', [{ type: 'markdown', markdown: 'wrong pos conflict' }]),
          },
        ],
      }),
    ).toThrow(/stored at 0, not 5/)
    expect(db.hasBlob('s2', rollbackHash)).toBe(false)
    expect(existsSync(blobFilePath(blobsDir, rollbackHash))).toBe(false)

    // Removing s2 brings refcount to 0 and removes the external file.
    db.remove(['s2'])
    expect(existsSync(blobFilePath(blobsDir, sharedHash))).toBe(false)
    db.close()

    // End-to-end check through ThreadStore (writer + reader workers) with zstd + externalBlobs.
    mkdirSync(dir, { recursive: true })
    const storeFile = path.join(dir, 'store-threads.db')
    const store = new ThreadStore({
      file: storeFile,
      storage: { entryFormat: 'zstd', externalBlobs: true },
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 60_000, sliceRestMs: 0 }),
      log: () => {},
    })
    stores.push(store)
    await store.ready
    const storeBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 1024, 0x77)
    const storeHash = createHash('sha256').update(storeBytes).digest('hex')
    await store.write('s-worker', {
      head,
      entries: [
        {
          pos: 0,
          entry: makeTool('t-worker', [
            { type: 'markdown', markdown: 'WORKER_ZSTD_LINE\n'.repeat(240) },
            {
              type: 'ref',
              ref: { kind: 'image', mimeType: 'image/png', data: storeBytes.toString('base64') },
            },
          ]),
        },
      ],
    })
    const page = await store.page('s-worker', null)
    expect(page?.entries[0]?.id).toBe('t-worker')
    const blob = await store.blob('s-worker', storeHash)
    expect(blob?.data).toEqual(new Uint8Array(storeBytes))
    expect(existsSync(blobFilePath(blobsDirForDb(storeFile), storeHash))).toBe(true)
  })
})
