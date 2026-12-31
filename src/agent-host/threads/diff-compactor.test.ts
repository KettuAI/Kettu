import { mkdtempSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyReverseHunks, hunksOfDiff, structuredDiffToPatch } from '@shared/diff-hunks'
import { isThreadEntry, type DiffContent, type ThreadEntry, type ToolEntry } from '@shared/thread'
import { reverseFileOps } from '../turn-undo'
import { ThreadDb } from './db'
import {
  compactStoredToolEntry,
  DIFF_COMPACTION_STATE_KEY,
  DiffCompactor,
  KTGZ_BACKFILL_STATE_KEY,
  parseDiffCompactionState,
  parseKtgzBackfillState,
} from './diff-compactor'
import { INLINE_MEDIA_LIMIT, type ThreadHead } from './model'
import { startThreadService } from './service'

const HEAD: ThreadHead = { agentId: 'claude-code', acpSessionId: 'acp-1' }
const dirs: string[] = []

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-diff-compactor-'))
  dirs.push(dir)
  return path.join(dir, 'threads.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeLargeFile(lineCount: number, salt = ''): string {
  const lines = Array.from(
    { length: lineCount },
    (_, i) => `export const entry_${salt}_${i + 1} = "${salt}_payload_${i + 1}";`,
  )
  return `${lines.join('\n')}\n`
}

function editLines(text: string, edits: Record<number, string>): string {
  const lines = text.split('\n')
  for (const [lineNo, value] of Object.entries(edits)) {
    lines[Number(lineNo) - 1] = value
  }
  return lines.join('\n')
}

function makeTool(
  id: string,
  content: ToolEntry['content'],
  toolKind: ToolEntry['toolKind'] = 'edit',
): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: `Edit ${id}`,
    toolKind,
    status: 'completed',
    content,
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

function runCompactorToIdle(
  db: ThreadDb,
  logs: { level: string; message: string }[],
  options: { batchSize?: number; vacuumPages?: number } = {},
): Promise<void> {
  return new Promise((resolve) => {
    const compactor = new DiffCompactor(db, (level, message) => logs.push({ level, message }), {
      startDelayMs: 0,
      sliceRestMs: 0,
      batchSize: options.batchSize ?? 2,
      vacuumPages: options.vacuumPages ?? 50,
      onIdle: () => {
        compactor.stop()
        resolve()
      },
    })
    compactor.start()
  })
}

describe('compactStoredToolEntry', () => {
  it('compacts large diffs while preserving non-diff items and stored blob refs untouched', () => {
    const before = makeLargeFile(600, 'blob')
    const after = editLines(before, { 300: 'export const entry_blob_300 = "changed";' })
    const raw = JSON.stringify({
      kind: 'tool',
      id: 't:blob-mix',
      title: 'Edit with media',
      toolKind: 'edit',
      status: 'completed',
      content: [
        { type: 'diff', path: '/repo/a.ts', oldText: before, newText: after },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'a'.repeat(64) } },
        {
          type: 'ref',
          ref: {
            kind: 'audio',
            mimeType: 'audio/mpeg',
            blob: 'b'.repeat(64),
            size: 123,
            name: 'x.mp3',
          },
        },
      ],
      locations: [],
      permission: null,
      permissionResult: null,
    })

    const compactedJson = compactStoredToolEntry(raw)
    expect(compactedJson).not.toBeNull()
    const parsed = JSON.parse(compactedJson!) as { content: unknown[] }
    const diff = parsed.content[0] as DiffContent
    expect(diff.oldStart).toBeGreaterThan(290)
    expect(applyReverseHunks(after, hunksOfDiff(diff)!)).toEqual({ ok: true, text: before })
    expect(parsed.content[1]).toEqual({
      type: 'ref',
      ref: { kind: 'image', mimeType: 'image/png', blob: 'a'.repeat(64) },
    })
    expect(parsed.content[2]).toEqual({
      type: 'ref',
      ref: {
        kind: 'audio',
        mimeType: 'audio/mpeg',
        blob: 'b'.repeat(64),
        size: 123,
        name: 'x.mp3',
      },
    })
  })

  it('returns null for delete tools, creations, small edits, non-tool entries, and invalid JSON', () => {
    const before = makeLargeFile(600, 'skip')
    const after = editLines(before, { 10: 'changed' })
    expect(compactStoredToolEntry('not json')).toBeNull()
    expect(
      compactStoredToolEntry(JSON.stringify({ kind: 'agent', id: 'a1', markdown: 'hi' })),
    ).toBeNull()
    expect(
      compactStoredToolEntry(
        JSON.stringify(
          makeTool(
            't:del',
            [{ type: 'diff', path: '/repo/del.ts', oldText: before, newText: after }],
            'delete',
          ),
        ),
      ),
    ).toBeNull()
    expect(
      compactStoredToolEntry(
        JSON.stringify(
          makeTool('t:new', [
            { type: 'diff', path: '/repo/new.ts', oldText: null, newText: before },
          ]),
        ),
      ),
    ).toBeNull()
    expect(
      compactStoredToolEntry(
        JSON.stringify(
          makeTool('t:small', [
            { type: 'diff', path: '/repo/s.ts', oldText: 'a\n', newText: 'b\n' },
          ]),
        ),
      ),
    ).toBeNull()
  })
})

describe('DiffCompactor background incremental migration', () => {
  it('compacts both KTGZ and legacy plaintext large diffs across sessions, preserves undo and blobs, and shrinks threads.db', async () => {
    const file = tempFile()
    const logs: { level: string; message: string }[] = []
    const db = ThreadDb.open(file, (level, message) => logs.push({ level, message }))

    const fileA = makeLargeFile(1_200, 'alpha')
    const fileAAfter = editLines(fileA, { 600: 'export const entry_alpha_600 = "MODIFIED";' })
    const fileB = makeLargeFile(1_200, 'beta')
    const fileBAfter = editLines(fileB, {
      100: 'export const entry_beta_100 = "FIRST";',
      1_100: 'export const entry_beta_1100 = "SECOND";',
    })
    const fileC = makeLargeFile(1_200, 'gamma')
    const fileCAfter = editLines(fileC, { 900: 'export const entry_gamma_900 = "PLAIN";' })
    const bigImageBase64 = Buffer.alloc(INLINE_MEDIA_LIMIT + 1024, 0x41).toString('base64')

    // Session 1: KTGZ-compressed single-hunk + multi-hunk + delete tool + image blob mixed with diff.
    db.write('s1', {
      head: HEAD,
      entries: [
        {
          pos: 0,
          entry: makeTool('t:single', [
            { type: 'diff', path: '/repo/a.ts', oldText: fileA, newText: fileAAfter },
          ]),
        },
        {
          pos: 1,
          entry: makeTool('t:multi', [
            { type: 'diff', path: '/repo/b.ts', oldText: fileB, newText: fileBAfter },
          ]),
        },
        {
          pos: 2,
          entry: makeTool(
            't:delete',
            [{ type: 'diff', path: '/repo/del.ts', oldText: fileA, newText: '' }],
            'delete',
          ),
        },
        {
          pos: 3,
          entry: makeTool('t:create', [
            { type: 'diff', path: '/repo/new.ts', oldText: null, newText: fileA },
          ]),
        },
        {
          pos: 4,
          entry: makeTool('t:with-blob', [
            { type: 'diff', path: '/repo/c.ts', oldText: fileC, newText: fileCAfter },
            { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: bigImageBase64 } },
          ]),
        },
      ],
    })

    // Session 2: Simulate pre-KTGZ legacy uncompressed plaintext large rows directly in SQLite.
    db.write('s2', {
      head: HEAD,
      entries: [
        {
          pos: 0,
          entry: makeTool('t:legacy-0', [
            { type: 'diff', path: '/repo/p0.ts', oldText: 'a\n', newText: 'b\n' },
          ]),
        },
        {
          pos: 1,
          entry: makeTool('t:legacy-1', [
            { type: 'diff', path: '/repo/p1.ts', oldText: 'a\n', newText: 'b\n' },
          ]),
        },
        {
          pos: 2,
          entry: makeTool('t:legacy-2', [
            { type: 'diff', path: '/repo/p2.ts', oldText: 'a\n', newText: 'b\n' },
          ]),
        },
      ],
    })
    db.close()

    // Inject multi-hundred-KB plaintext JSON rows directly to simulate legacy pre-KTGZ bloat.
    const raw = new DatabaseSync(file)
    for (let i = 0; i < 3; i++) {
      const legacyEntry = makeTool(`t:legacy-${i}`, [
        { type: 'diff', path: `/repo/p${i}.ts`, oldText: fileC, newText: fileCAfter },
      ])
      raw
        .prepare('UPDATE entries SET json = ? WHERE session_id = ? AND pos = ?')
        .run(JSON.stringify(legacyEntry), 's2', i)
    }
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    raw.close()
    const sizeBefore = statSync(file).size

    const db2 = ThreadDb.open(file, (level, message) => logs.push({ level, message }))
    await runCompactorToIdle(db2, logs, { batchSize: 2, vacuumPages: 100 })

    // Verify maintenance_state recorded completion and compaction counts.
    const state = parseDiffCompactionState(
      db2.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    expect(state.status).toBe('done')
    expect(state.compacted).toBe(6) // s1: t:single, t:multi, t:with-blob; s2: t:legacy-0..2
    expect(state.rawBytesSaved).toBeGreaterThan(200_000)

    // Verify every compacted entry passes protocol validation, preserves line numbers, and reverses byte-for-byte.
    const single = db2.entry('s1', 't:single')!.entry as ToolEntry
    expect(isThreadEntry(single)).toBe(true)
    const singleDiff = single.content[0] as DiffContent
    expect(singleDiff.oldStart).toBeGreaterThan(590)
    expect(structuredDiffToPatch(singleDiff)).toContain(`@@ -${singleDiff.oldStart},`)
    expect(
      reverseFileOps({ exists: true, text: fileAAfter }, [
        {
          kind: 'edit',
          oldText: singleDiff.oldText!,
          newText: singleDiff.newText,
          hunks: hunksOfDiff(singleDiff)!,
        },
      ]),
    ).toEqual({ ok: true, action: 'revert', afterExists: true, afterText: fileA })

    const multi = db2.entry('s1', 't:multi')!.entry as ToolEntry
    expect(isThreadEntry(multi)).toBe(true)
    const multiDiff = multi.content[0] as DiffContent
    expect(multiDiff.oldText).toBe('')
    expect(multiDiff.newText).toBe('')
    expect(multiDiff.hunks).toHaveLength(2)
    expect(
      reverseFileOps({ exists: true, text: fileBAfter }, [
        { kind: 'edit', oldText: '', newText: '', hunks: hunksOfDiff(multiDiff)! },
      ]),
    ).toEqual({ ok: true, action: 'revert', afterExists: true, afterText: fileB })

    // Delete and create tools stay completely uncompacted.
    const delEntry = db2.entry('s1', 't:delete')!.entry as ToolEntry
    expect(delEntry.content).toEqual([
      { type: 'diff', path: '/repo/del.ts', oldText: fileA, newText: '' },
    ])
    const createEntry = db2.entry('s1', 't:create')!.entry as ToolEntry
    expect(createEntry.content).toEqual([
      { type: 'diff', path: '/repo/new.ts', oldText: null, newText: fileA },
    ])

    // Entry with media blob preserves the blob reference and restores inline bytes cleanly.
    const blobEntry = db2.entry('s1', 't:with-blob', 'inline')!.entry as ToolEntry
    expect(blobEntry.content[1]).toEqual({
      type: 'ref',
      ref: { kind: 'image', mimeType: 'image/png', data: bigImageBase64 },
    })
    const blobDiff = blobEntry.content[0] as DiffContent
    expect(applyReverseHunks(fileCAfter, hunksOfDiff(blobDiff)!)).toEqual({ ok: true, text: fileC })

    // Session 2 legacy plaintext rows were compacted too.
    for (let i = 0; i < 3; i++) {
      const legacy = db2.entry('s2', `t:legacy-${i}`)!.entry as ToolEntry
      const d = legacy.content[0] as DiffContent
      expect(d.oldStart).toBeGreaterThan(890)
      expect(applyReverseHunks(fileCAfter, hunksOfDiff(d)!)).toEqual({ ok: true, text: fileC })
    }

    db2.close()
    const sizeAfter = statSync(file).size
    // Incremental vacuum + WAL truncation physically shrunk the database significantly.
    expect(sizeAfter).toBeLessThan(sizeBefore * 0.6)
  })

  it('resumes cleanly from a persisted maintenance_state cursor and skips rescanning once done', async () => {
    const file = tempFile()
    const logs: { level: string; message: string }[] = []
    const db = ThreadDb.open(file, (level, message) => logs.push({ level, message }))

    const before = makeLargeFile(600, 'resume')
    const after = editLines(before, { 300: 'export const entry_resume_300 = "CHANGED";' })
    db.write('s-a', {
      head: HEAD,
      entries: [
        {
          pos: 0,
          entry: makeTool('t:a0', [
            { type: 'diff', path: '/repo/a0.ts', oldText: before, newText: after },
          ]),
        },
      ],
    })
    db.write('s-b', {
      head: HEAD,
      entries: [
        {
          pos: 0,
          entry: makeTool('t:b0', [
            { type: 'diff', path: '/repo/b0.ts', oldText: before, newText: after },
          ]),
        },
      ],
    })

    // Seed an interrupted cursor pointing right after s-a so only s-b should be compacted on resume.
    db.maintenanceSet(
      DIFF_COMPACTION_STATE_KEY,
      JSON.stringify({
        status: 'running',
        sessionId: null,
        pos: -1,
        lastSessionId: 's-a',
        scanned: 1,
        compacted: 1,
        rawBytesSaved: 1000,
        storedBytesSaved: 500,
      }),
    )

    await runCompactorToIdle(db, logs, { batchSize: 4 })

    // s-a was before cursor so stayed untouched; s-b was compacted.
    const aDiff = (db.entry('s-a', 't:a0')!.entry as ToolEntry).content[0] as DiffContent
    const bDiff = (db.entry('s-b', 't:b0')!.entry as ToolEntry).content[0] as DiffContent
    expect(aDiff.oldStart).toBeUndefined()
    expect(bDiff.oldStart).toBeGreaterThan(290)

    const doneState = parseDiffCompactionState(
      db.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    expect(doneState.status).toBe('done')
    expect(doneState.compacted).toBe(2)

    // Starting a second compactor when status is already 'done' fires onIdle immediately without scanning.
    let immediateIdle = false
    const second = new DiffCompactor(db, () => {}, {
      startDelayMs: 60_000,
      onIdle: () => {
        immediateIdle = true
      },
    })
    second.start()
    second.stop()
    expect(immediateIdle).toBe(true)

    db.close()
  })

  it('starts automatically in startThreadService for writer workers and never writes on readers', async () => {
    const file = tempFile()
    const before = makeLargeFile(600, 'svc')
    const after = editLines(before, { 250: 'export const entry_svc_250 = "UPDATED";' })

    // Pre-populate a legacy uncompacted diff.
    const seed = ThreadDb.open(file, () => {})
    seed.write('s1', {
      head: HEAD,
      entries: [
        {
          pos: 0,
          entry: makeTool('t:svc', [
            { type: 'diff', path: '/repo/svc.ts', oldText: before, newText: after },
          ]),
        },
      ],
    })
    seed.close()

    // Reader service must NOT compact or write.
    let readerIdle = false
    const readerHandle = startThreadService(
      { file, contentDir: null, reader: true },
      () => {},
      undefined,
      { startDelayMs: 60_000 },
      {
        startDelayMs: 0,
        sliceRestMs: 0,
        onIdle: () => {
          readerIdle = true
        },
      },
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(readerIdle).toBe(false)
    readerHandle({ id: 1, op: 'close' })

    // Writer service runs DiffCompactor in the background and compacts the legacy entry.
    let resolveIdle!: () => void
    const idlePromise = new Promise<void>((resolve) => {
      resolveIdle = resolve
    })
    const replies: { id?: number; value?: unknown }[] = []
    const writerHandle = startThreadService(
      { file, contentDir: null },
      (msg) => {
        if (msg.type === 'result') replies.push({ id: msg.id, value: msg.value })
      },
      undefined,
      { startDelayMs: 60_000 },
      {
        startDelayMs: 0,
        sliceRestMs: 0,
        onIdle: () => resolveIdle(),
      },
    )
    await idlePromise

    writerHandle({ id: 42, op: 'entry', sessionId: 's1', entryId: 't:svc' })
    const entryReply = replies.find((r) => r.id === 42)?.value as { entry: ThreadEntry } | undefined
    expect(entryReply?.entry.kind).toBe('tool')
    if (entryReply?.entry.kind === 'tool') {
      const diff = entryReply.entry.content[0] as DiffContent
      expect(diff.oldStart).toBeGreaterThan(240)
      expect(applyReverseHunks(after, hunksOfDiff(diff)!)).toEqual({ ok: true, text: before })
    }
    writerHandle({ id: 43, op: 'close' })
  })

  it('backfills legacy >=4 KB uncompressed rows under ktgz_backfill_v1 even after diff_compaction_v1 is done while preserving guards (#6539)', async () => {
    const file = tempFile()
    const logs: { level: string; message: string }[] = []
    const db = ThreadDb.open(
      file,
      (level, message) => logs.push({ level, message }),
      Date.now,
      null,
      { entryFormat: 'legacy', externalBlobs: false },
    )

    const mediumPayload = 'LEGACY_UNCOMPRESSED_4KB_TO_16KB_ROW_CONTENT\n'.repeat(160) // ~7 KB
    const largeNonDiffPayload = 'LEGACY_PRE_KTGZ_24KB_NON_DIFF_TOOL_OUTPUT\n'.repeat(600) // ~25 KB
    const blobHash = 'b'.repeat(64)

    db.write('s-legacy', {
      head: HEAD,
      blobs: [{ hash: blobHash, mime: 'image/png', data: new Uint8Array([1, 2, 3]) }],
      entries: [
        { pos: 0, entry: makeTool('t:small', [{ type: 'markdown', markdown: 'tiny' }], 'execute') },
        {
          pos: 1,
          entry: makeTool('t:6k', [{ type: 'markdown', markdown: 'placeholder' }], 'execute'),
        },
        {
          pos: 2,
          entry: makeTool('t:25k', [{ type: 'markdown', markdown: 'placeholder' }], 'execute'),
        },
        {
          pos: 3,
          entry: { kind: 'thought', id: 'th:6k', markdown: 'placeholder', streaming: false },
        },
        {
          pos: 4,
          entry: {
            kind: 'agent',
            id: 'ag:6k',
            markdown: 'placeholder',
            attachments: [],
            streaming: false,
          },
        },
        {
          pos: 5,
          entry: {
            kind: 'agent',
            id: 'ag:streaming',
            markdown: mediumPayload,
            attachments: [],
            streaming: true,
          },
        },
        {
          pos: 6,
          entry: {
            ...makeTool('t:with-blob', [{ type: 'markdown', markdown: mediumPayload }], 'execute'),
            content: [
              { type: 'markdown', markdown: mediumPayload },
              { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: blobHash } },
            ],
          },
        },
      ],
    })
    // Simulate a production DB where diff_compaction_v1 already completed before #6539.
    db.maintenanceSet(
      DIFF_COMPACTION_STATE_KEY,
      JSON.stringify({
        status: 'done',
        sessionId: null,
        pos: -1,
        lastSessionId: 's-legacy',
        scanned: 0,
        compacted: 0,
        rawBytesSaved: 0,
        storedBytesSaved: 0,
      }),
    )
    db.close()

    // Inject uncompressed legacy JSON rows directly into SQLite (4–16 KB and >= 16 KB non-diff).
    const legacyTool6k = makeTool(
      't:6k',
      [{ type: 'markdown', markdown: mediumPayload }],
      'execute',
    )
    const legacyTool25k = makeTool(
      't:25k',
      [{ type: 'markdown', markdown: largeNonDiffPayload }],
      'execute',
    )
    const legacyThought6k: ThreadEntry = {
      kind: 'thought',
      id: 'th:6k',
      markdown: mediumPayload,
      streaming: false,
    }
    const legacyAgent6k: ThreadEntry = {
      kind: 'agent',
      id: 'ag:6k',
      markdown: mediumPayload,
      attachments: [],
      streaming: false,
    }

    const rawSeed = new DatabaseSync(file)
    const updateRaw = rawSeed.prepare(
      'UPDATE entries SET json = ? WHERE session_id = ? AND pos = ?',
    )
    updateRaw.run(JSON.stringify(legacyTool6k), 's-legacy', 1)
    updateRaw.run(JSON.stringify(legacyTool25k), 's-legacy', 2)
    updateRaw.run(JSON.stringify(legacyThought6k), 's-legacy', 3)
    updateRaw.run(JSON.stringify(legacyAgent6k), 's-legacy', 4)
    rawSeed.close()

    const db2 = ThreadDb.open(file, (level, message) => logs.push({ level, message }))
    await runCompactorToIdle(db2, logs, { batchSize: 2, vacuumPages: 50 })

    // Verify ktgz_backfill_v1 ran independently and did NOT touch diff_compaction_v1.
    const diffState = parseDiffCompactionState(
      db2.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    expect(diffState.status).toBe('done')
    expect(diffState.compacted).toBe(0)

    const backfillState = parseKtgzBackfillState(
      db2.maintenanceGet(KTGZ_BACKFILL_STATE_KEY)?.value ?? null,
    )
    expect(backfillState.status).toBe('done')
    expect(backfillState.compressed).toBe(4) // t:6k, t:25k, th:6k, ag:6k
    expect(backfillState.storedBytesSaved).toBeGreaterThan(20_000)

    // Lossless readback for every backfilled and skipped row.
    expect(db2.entry('s-legacy', 't:6k')?.entry).toEqual(legacyTool6k)
    expect(db2.entry('s-legacy', 't:25k')?.entry).toEqual(legacyTool25k)
    expect(db2.entry('s-legacy', 'th:6k')?.entry).toEqual(legacyThought6k)
    expect(db2.entry('s-legacy', 'ag:6k')?.entry).toEqual(legacyAgent6k)
    db2.close()

    const rawAfter = new DatabaseSync(file)
    const rawOf = (id: string): string =>
      String(rawAfter.prepare('SELECT json FROM entries WHERE entry_id = ?').get(id)!.json)
    expect(rawOf('t:6k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('t:25k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('th:6k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('ag:6k').startsWith('KTGZ:')).toBe(true)
    // Guards preserved: <4 KB, streaming: true, and stored blob refs stay uncompressed plaintext.
    expect(rawOf('t:small').startsWith('{')).toBe(true)
    expect(rawOf('ag:streaming').startsWith('{')).toBe(true)
    expect(rawOf('t:with-blob').startsWith('{')).toBe(true)
    rawAfter.close()
  })
})
