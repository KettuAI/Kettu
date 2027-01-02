import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryWords } from '@shared/search-fold'
import type { ThreadEntry } from '@shared/thread'
import { ThreadDb } from '../threads/db'
import { INLINE_MEDIA_LIMIT, type ThreadHead, type ThreadWrite } from '../threads/model'
import { INDEX_FILE, SearchIndex } from './index'
import { Indexer } from './indexer'
import { IndexReads } from './reads'

const dirs: string[] = []
const head: ThreadHead = { agentId: 'claude-code', acpSessionId: 'acp-1' }

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempPaths(): { threadFile: string; indexFile: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-indexer-'))
  dirs.push(dir)
  return {
    threadFile: path.join(dir, 'threads.db'),
    indexFile: path.join(dir, INDEX_FILE),
  }
}

const user = (id: string, text: string): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})

const agent = (id: string, markdown: string, streaming: boolean): ThreadEntry => ({
  kind: 'agent',
  id,
  markdown,
  attachments: [],
  streaming,
})

const thought = (id: string, markdown: string, streaming: boolean): ThreadEntry => ({
  kind: 'thought',
  id,
  markdown,
  streaming,
})

const tool = (
  id: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  output: string,
): ThreadEntry => ({
  kind: 'tool',
  id,
  title: 'Run shell command',
  toolKind: 'execute',
  status,
  content: [{ type: 'markdown', markdown: output }],
  locations: [],
  permission: null,
  permissionResult: null,
})

function commitWrite(db: ThreadDb, indexer: Indexer, sessionId: string, change: ThreadWrite): void {
  const before = db.threadState(sessionId)?.updatedAt ?? null
  db.write(sessionId, change)
  indexer.written(sessionId, change, before)
}

function installWriteAudit(indexFile: string): void {
  const probe = new DatabaseSync(indexFile)
  probe.exec(`
    CREATE TABLE write_audit (
      msg_inserts INTEGER NOT NULL,
      msg_updates INTEGER NOT NULL,
      msg_deletes INTEGER NOT NULL,
      src_writes  INTEGER NOT NULL
    );
    INSERT INTO write_audit VALUES (0, 0, 0, 0);
    CREATE TRIGGER audit_msg_ins AFTER INSERT ON message BEGIN
      UPDATE write_audit SET msg_inserts = msg_inserts + 1;
    END;
    CREATE TRIGGER audit_msg_upd AFTER UPDATE ON message BEGIN
      UPDATE write_audit SET msg_updates = msg_updates + 1;
    END;
    CREATE TRIGGER audit_msg_del AFTER DELETE ON message BEGIN
      UPDATE write_audit SET msg_deletes = msg_deletes + 1;
    END;
    CREATE TRIGGER audit_src_ins AFTER INSERT ON source BEGIN
      UPDATE write_audit SET src_writes = src_writes + 1;
    END;
    CREATE TRIGGER audit_src_upd AFTER UPDATE ON source BEGIN
      UPDATE write_audit SET src_writes = src_writes + 1;
    END;
  `)
  probe.close()
}

function readWriteAudit(indexFile: string): {
  msgInserts: number
  msgUpdates: number
  msgDeletes: number
  srcWrites: number
} {
  const probe = new DatabaseSync(indexFile)
  const row = probe
    .prepare('SELECT msg_inserts, msg_updates, msg_deletes, src_writes FROM write_audit')
    .get()!
  probe.close()
  return {
    msgInserts: Number(row.msg_inserts),
    msgUpdates: Number(row.msg_updates),
    msgDeletes: Number(row.msg_deletes),
    srcWrites: Number(row.src_writes),
  }
}

describe('Indexer streaming deferral and crash recovery', () => {
  it('defers streaming agent, thought, and running tool checkpoints without FTS churn and settles cleanly', async () => {
    const { threadFile, indexFile } = tempPaths()
    let now = 1_000
    const db = ThreadDb.open(
      threadFile,
      () => {},
      () => now,
    )
    SearchIndex.open(indexFile, () => {}).close()
    installWriteAudit(indexFile)

    let idleCount = 0
    let resolveIdle: (() => void) | null = null
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 5,
      sliceRestMs: 0,
      onIdle: () => {
        idleCount++
        resolveIdle?.()
      },
    })

    try {
      // Seed a settled user prompt first.
      commitWrite(db, indexer, 's1', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'Initial prompt question') }],
      })
      const baseMark = db.threadState('s1')!.updatedAt
      expect(index.mark('s1')).toBe(baseMark)
      const afterUser = readWriteAudit(indexFile)
      expect(afterUser).toEqual({ msgInserts: 1, msgUpdates: 0, msgDeletes: 0, srcWrites: 1 })

      // Simulate 20 periodic checkpoints while thought, tool, and agent reply stream.
      let replyText = ''
      for (let step = 1; step <= 20; step++) {
        now += 2_000
        replyText += `Streaming delta chunk ${step} with UNIQUE_STREAM_${step}.\n`
        commitWrite(db, indexer, 's1', {
          head,
          entries: [
            { pos: 1, entry: thought('th1', `Thinking step ${step}`, true) },
            { pos: 2, entry: tool('tl1', 'in_progress', `Running output line ${step}`) },
            { pos: 3, entry: agent('a1', replyText, true) },
          ],
        })
      }

      // Zero rows written or updated in search-3.db during all 20 streaming checkpoints.
      expect(readWriteAudit(indexFile)).toEqual(afterUser)
      // source.updated_at stays behind threads.updated_at so a crash mid-stream is detectable.
      expect(index.mark('s1')).toBe(baseMark)
      expect(db.threadState('s1')!.updatedAt).toBeGreaterThan(baseMark)
      expect(index.find(queryWords('UNIQUE_STREAM_20'))).toEqual([])

      // Starting reconcile while s1 is actively streaming must not clear or rescan s1.
      const firstIdle = new Promise<void>((resolve) => {
        resolveIdle = resolve
      })
      indexer.start()
      await firstIdle
      expect(idleCount).toBe(1)
      expect(readWriteAudit(indexFile)).toEqual(afterUser)
      expect(index.mark('s1')).toBe(baseMark)

      // Settle all three entries in the final write.
      now += 2_000
      const finalReply = `${replyText}FINAL_SETTLED_MARKER`
      commitWrite(db, indexer, 's1', {
        head,
        entries: [
          { pos: 1, entry: thought('th1', 'Final thought summary', false) },
          { pos: 2, entry: tool('tl1', 'completed', 'Final tool output DONE_TOKEN') },
          { pos: 3, entry: agent('a1', finalReply, false) },
        ],
      })

      // Immediately searchable and caught up to threads.updated_at with 1 insert per entry and 0 updates.
      expect(
        index.find(queryWords('FINAL_SETTLED_MARKER')).map((c) => [c.sessionId, c.pos]),
      ).toEqual([['s1', 3]])
      expect(index.findIn('s1', queryWords('DONE_TOKEN'), 10).matches.map((m) => m.pos)).toEqual([
        2,
      ])
      expect(
        index.findIn('s1', queryWords('Final thought summary'), 10).matches.map((m) => m.pos),
      ).toEqual([1])
      expect(index.mark('s1')).toBe(db.threadState('s1')!.updatedAt)
      expect(readWriteAudit(indexFile)).toEqual({
        msgInserts: 4,
        msgUpdates: 0,
        msgDeletes: 0,
        srcWrites: 2,
      })
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('keeps settled entries searchable on a new session while other entries stream, and advances mark once all settle', () => {
    const { threadFile, indexFile } = tempPaths()
    let now = 10_000
    const db = ThreadDb.open(
      threadFile,
      () => {},
      () => now,
    )
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {})

    try {
      // Write 1 creates a brand-new session containing a settled user message plus streaming agent + running tool.
      commitWrite(db, indexer, 's-new', {
        head,
        entries: [
          { pos: 0, entry: user('u0', 'BRAND_NEW_QUESTION') },
          { pos: 1, entry: agent('a1', 'Draft reply', true) },
          { pos: 2, entry: tool('tl1', 'in_progress', 'Running build') },
        ],
      })
      const write1Mark = db.threadState('s-new')!.updatedAt
      // Settled user prompt is immediately discoverable globally, while source mark stays stale.
      expect(index.find(queryWords('BRAND_NEW_QUESTION')).map((c) => c.sessionId)).toEqual([
        's-new',
      ])
      expect(index.mark('s-new')).toBe(write1Mark - 1)

      // Write 2 settles the agent reply while the tool is still running.
      now += 1_000
      commitWrite(db, indexer, 's-new', {
        head,
        entries: [{ pos: 1, entry: agent('a1', 'SETTLED_AGENT_ANSWER', false) }],
      })
      expect(
        index.find(queryWords('SETTLED_AGENT_ANSWER')).map((c) => [c.sessionId, c.pos]),
      ).toEqual([['s-new', 1]])
      // Mark still stays behind until pos 2 settles.
      expect(index.mark('s-new')).toBe(write1Mark - 1)

      // Write 3 settles the running tool; source.updated_at now catches up cleanly.
      now += 1_000
      commitWrite(db, indexer, 's-new', {
        head,
        entries: [{ pos: 2, entry: tool('tl1', 'completed', 'BUILD_SUCCEEDED') }],
      })
      expect(
        index.findIn('s-new', queryWords('BUILD_SUCCEEDED'), 10).matches.map((m) => m.pos),
      ).toEqual([2])
      expect(index.mark('s-new')).toBe(db.threadState('s-new')!.updatedAt)
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('recovers partial streaming entries after a mid-stream crash via reconcile on reopen (even with frozen clock)', async () => {
    const { threadFile, indexFile } = tempPaths()
    // Frozen clock verifies monotonic threads.updated_at prevents same-ms mark collisions.
    const frozenClock = () => 50_000
    const db1 = ThreadDb.open(threadFile, () => {}, frozenClock)
    const index1 = SearchIndex.open(indexFile, () => {})
    const indexer1 = new Indexer(db1, index1, indexFile, () => {})

    commitWrite(db1, indexer1, 's-crash', {
      head,
      entries: [{ pos: 0, entry: user('u0', 'Before crash prompt') }],
    })
    const settledMark = db1.threadState('s-crash')!.updatedAt
    expect(index1.mark('s-crash')).toBe(settledMark)

    // Write streaming partial entries and simulate an abrupt process exit before settlement.
    commitWrite(db1, indexer1, 's-crash', {
      head,
      entries: [
        { pos: 1, entry: thought('th1', 'CRASH_THOUGHT_PARTIAL', true) },
        { pos: 2, entry: agent('a1', 'CRASH_REPLY_PARTIAL', true) },
      ],
    })
    expect(db1.threadState('s-crash')!.updatedAt).toBeGreaterThan(settledMark)
    expect(index1.mark('s-crash')).toBe(settledMark)
    expect(index1.find(queryWords('CRASH_REPLY_PARTIAL'))).toEqual([])
    indexer1.stop()
    db1.close()

    // Reopen fresh worker state and allow reconcile() to run.
    const db2 = ThreadDb.open(threadFile, () => {}, frozenClock)
    const index2 = SearchIndex.open(indexFile, () => {})
    let onIdleResolve: () => void = () => {}
    const idle = new Promise<void>((resolve) => {
      onIdleResolve = resolve
    })
    const indexer2 = new Indexer(db2, index2, indexFile, () => {}, {
      startDelayMs: 0,
      sliceRestMs: 0,
      onIdle: onIdleResolve,
    })
    try {
      indexer2.start()
      await idle
      expect(
        index2.find(queryWords('CRASH_REPLY_PARTIAL')).map((c) => [c.sessionId, c.pos]),
      ).toEqual([['s-crash', 2]])
      expect(
        index2.findIn('s-crash', queryWords('CRASH_THOUGHT_PARTIAL'), 10).matches.map((m) => m.pos),
      ).toEqual([1])
      expect(index2.mark('s-crash')).toBe(db2.threadState('s-crash')!.updatedAt)
    } finally {
      indexer2.stop()
      db2.close()
    }
  })

  it('handles cut, replace with streaming entries, and empty settlement without losing mark sync', () => {
    const { threadFile, indexFile } = tempPaths()
    let now = 20_000
    const db = ThreadDb.open(
      threadFile,
      () => {},
      () => now,
    )
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {})

    try {
      // 1) Cut drops a deferred streaming entry cleanly and advances source.updated_at.
      commitWrite(db, indexer, 's-cut', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'Keep prompt') }],
      })
      now += 1_000
      commitWrite(db, indexer, 's-cut', {
        head,
        entries: [{ pos: 1, entry: agent('a1', 'Will be cut while streaming', true) }],
      })
      expect(index.mark('s-cut')).not.toBe(db.threadState('s-cut')!.updatedAt)
      now += 1_000
      commitWrite(db, indexer, 's-cut', {
        head,
        cut: 1,
        setAside: [{ pos: 1, entry: agent('a1', 'Will be cut while streaming', true) }],
        entries: [{ pos: 1, entry: user('u1', 'EDITED_AFTER_CUT') }],
      })
      expect(index.mark('s-cut')).toBe(db.threadState('s-cut')!.updatedAt)
      expect(index.find(queryWords('EDITED_AFTER_CUT')).map((c) => [c.sessionId, c.pos])).toEqual([
        ['s-cut', 1],
      ])

      // 2) Replace write containing a streaming entry uses a stale mark until settled.
      now += 1_000
      commitWrite(db, indexer, 's-rep', {
        head,
        replace: true,
        entries: [
          { pos: 0, entry: user('u0', 'REPLACED_USER_PROMPT') },
          { pos: 1, entry: agent('a1', 'Still streaming after replace', true) },
        ],
      })
      expect(index.find(queryWords('REPLACED_USER_PROMPT')).map((c) => c.sessionId)).toEqual([
        's-rep',
      ])
      expect(index.mark('s-rep')).toBe(db.threadState('s-rep')!.updatedAt - 1)

      // Settling to whitespace-only removes the deferred position and syncs source.updated_at.
      now += 1_000
      commitWrite(db, indexer, 's-rep', {
        head,
        entries: [{ pos: 1, entry: agent('a1', '   ', false) }],
      })
      expect(index.mark('s-rep')).toBe(db.threadState('s-rep')!.updatedAt)
      expect(index.findIn('s-rep', queryWords('streaming'), 10).matches).toEqual([])
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('removes stale indexed rows when a position is overwritten by a non-searchable entry and checkpoints durable writes', () => {
    const { threadFile, indexFile } = tempPaths()
    let now = 30_000
    const db = ThreadDb.open(
      threadFile,
      () => {},
      () => now,
    )
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {})

    try {
      commitWrite(db, indexer, 's-sync', {
        head,
        entries: [
          { pos: 0, entry: user('u0', 'Sync question') },
          { pos: 1, entry: agent('a1', 'STALE_AGENT_PHANTOM', false) },
        ],
        checkpoint: true,
      })
      expect(
        index.find(queryWords('STALE_AGENT_PHANTOM')).map((c) => [c.sessionId, c.pos]),
      ).toEqual([['s-sync', 1]])

      // Overwrite pos 1 with a non-searchable notice via cut + durable checkpoint.
      now += 1_000
      const notice: ThreadEntry = {
        kind: 'notice',
        id: 'n1',
        severity: 'error',
        title: 'OpenCode stopped',
        cause: 'agent_stopped',
      }
      commitWrite(db, indexer, 's-sync', {
        head,
        cut: 1,
        entries: [{ pos: 1, entry: notice }],
        checkpoint: true,
      })
      expect(index.find(queryWords('STALE_AGENT_PHANTOM'))).toEqual([])
      expect(index.mark('s-sync')).toBe(db.threadState('s-sync')!.updatedAt)

      // Direct non-cut write placing a non-searchable entry at an already-indexed position must
      // also drop any stale row in search-3.db so search never outpaces committed entries.
      now += 1_000
      commitWrite(db, indexer, 's-sync', {
        head,
        entries: [{ pos: 2, entry: agent('a2', 'OVERWRITTEN_BY_NOTICE', false) }],
      })
      expect(index.find(queryWords('OVERWRITTEN_BY_NOTICE'))).toHaveLength(1)
      indexer.written(
        's-sync',
        {
          head,
          entries: [{ pos: 2, entry: { ...notice, id: 'n2' } }],
        },
        db.threadState('s-sync')!.updatedAt,
      )
      expect(index.find(queryWords('OVERWRITTEN_BY_NOTICE'))).toEqual([])
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('drops excluded sessions on exclude/setExcluded, ignores writes, skips them on rebuild, and re-indexes on include', async () => {
    const { threadFile, indexFile } = tempPaths()
    let now = 40_000
    const db = ThreadDb.open(
      threadFile,
      () => {},
      () => now,
    )
    let resolveIdle: (() => void) | null = null
    const nextIdle = (): Promise<void> =>
      new Promise((resolve) => {
        resolveIdle = resolve
      })
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 0,
      sliceRestMs: 0,
      onIdle: () => resolveIdle?.(),
    })

    try {
      commitWrite(db, indexer, 'user-keep', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'COMMON_EXCLUSION_TOKEN user session') }],
      })
      commitWrite(db, indexer, 'bot-work-1', {
        head,
        entries: [{ pos: 0, entry: user('bw0', 'COMMON_EXCLUSION_TOKEN bot work session') }],
      })
      commitWrite(db, indexer, 'bot-work-2', {
        head,
        entries: [{ pos: 0, entry: user('bw1', 'COMMON_EXCLUSION_TOKEN legacy indexed work') }],
      })

      expect(
        index
          .find(queryWords('COMMON_EXCLUSION_TOKEN'))
          .map((c) => c.sessionId)
          .sort(),
      ).toEqual(['bot-work-1', 'bot-work-2', 'user-keep'])

      // Live archive excludes bot-work-1 immediately and ignores subsequent writes.
      indexer.exclude(['bot-work-1'])
      expect(index.mark('bot-work-1')).toBeNull()
      expect(
        index
          .find(queryWords('COMMON_EXCLUSION_TOKEN'))
          .map((c) => c.sessionId)
          .sort(),
      ).toEqual(['bot-work-2', 'user-keep'])

      now += 1_000
      commitWrite(db, indexer, 'bot-work-1', {
        head,
        entries: [{ pos: 1, entry: agent('a1', 'LATE_EXCLUDED_WRITE_TOKEN', false) }],
      })
      expect(index.find(queryWords('LATE_EXCLUDED_WRITE_TOKEN'))).toEqual([])
      expect(index.mark('bot-work-1')).toBeNull()

      // Startup setExcluded drops legacy already-indexed bot-work-2 and starts deferred reconcile.
      const afterSetExcluded = nextIdle()
      indexer.setExcluded(['bot-work-1', 'bot-work-2'], true)
      await afterSetExcluded
      expect(index.find(queryWords('COMMON_EXCLUSION_TOKEN')).map((c) => c.sessionId)).toEqual([
        'user-keep',
      ])
      expect(index.mark('bot-work-2')).toBeNull()

      // Rebuild skips excluded sessions while rebuilding user-keep.
      await indexer.rebuild(['bot-work-1', 'bot-work-2'])
      expect(
        indexer
          .current()!
          .find(queryWords('COMMON_EXCLUSION_TOKEN'))
          .map((c) => c.sessionId),
      ).toEqual(['user-keep'])

      // Re-including bot-work-1 schedules reconcile and restores it to FTS.
      const afterInclude = nextIdle()
      indexer.include(['bot-work-1'])
      await afterInclude
      expect(
        indexer
          .current()!
          .find(queryWords('LATE_EXCLUDED_WRITE_TOKEN'))
          .map((c) => c.sessionId),
      ).toEqual(['bot-work-1'])
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('indexes >32 KB audio and video blob-ref messages in Indexer.read() and finds them via IndexReads.findInThreadDb()', async () => {
    const { threadFile, indexFile } = tempPaths()
    const db = ThreadDb.open(threadFile, () => {})
    const audioBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 64, 0x51)
    const audioBase64 = audioBytes.toString('base64')
    const videoBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 64, 0x62)
    const videoBase64 = videoBytes.toString('base64')

    const makeMediaEntries = (prefix: string) => [
      {
        pos: 0,
        entry: {
          kind: 'user' as const,
          id: `${prefix}-u-audio`,
          content: [
            { type: 'text' as const, text: `${prefix}_AUDIO_TOKEN summarize voice note` },
            {
              type: 'ref' as const,
              ref: {
                kind: 'audio' as const,
                mimeType: 'audio/wav',
                data: audioBase64,
                size: audioBytes.byteLength,
                name: 'memo.wav',
              },
            },
          ],
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'agent' as const,
          id: `${prefix}-a-video`,
          markdown: `${prefix}_VIDEO_TOKEN walkthrough reply`,
          attachments: [
            {
              kind: 'video' as const,
              mimeType: 'video/mp4',
              data: videoBase64,
              size: videoBytes.byteLength,
              name: 'walkthrough.mp4',
            },
          ],
          streaming: false,
        },
      },
      {
        pos: 2,
        entry: {
          kind: 'tool' as const,
          id: `${prefix}-t-media`,
          title: 'Record media',
          toolKind: 'execute' as const,
          status: 'completed' as const,
          content: [
            { type: 'markdown' as const, markdown: `${prefix}_TOOL_MEDIA_TOKEN captured output` },
            {
              type: 'ref' as const,
              ref: {
                kind: 'audio' as const,
                mimeType: 'audio/ogg',
                data: audioBase64,
                size: audioBytes.byteLength,
                name: `${prefix}_AUDIO_NAME_TOKEN.ogg`,
              },
            },
            {
              type: 'ref' as const,
              ref: {
                kind: 'video' as const,
                mimeType: 'video/webm',
                data: videoBase64,
                size: videoBytes.byteLength,
                name: `${prefix}_VIDEO_NAME_TOKEN.webm`,
              },
            },
          ],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      },
    ]

    // Write both sessions directly into threads.db (without live indexer.written()) so
    // s-media-idx is indexed via Indexer.read() and s-media-excluded uses findInThreadDb().
    db.write('s-media-idx', { head, entries: makeMediaEntries('REINDEX') })
    db.write('s-media-excluded', { head, entries: makeMediaEntries('FALLBACK') })

    let resolveIdle: (() => void) | null = null
    const nextIdle = (): Promise<void> =>
      new Promise((resolve) => {
        resolveIdle = resolve
      })
    const index = SearchIndex.open(indexFile, () => {})
    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 0,
      sliceRestMs: 0,
      excludedSessionIds: ['s-media-excluded'],
      onIdle: () => resolveIdle?.(),
    })
    const reads = new IndexReads(indexFile, db, () => {}, indexer)

    try {
      const initialIdle = nextIdle()
      indexer.start()
      await initialIdle

      const assertIndexedHits = () => {
        const current = indexer.current()!
        expect(
          current.find(queryWords('REINDEX_AUDIO_TOKEN')).map((c) => [c.sessionId, c.pos]),
        ).toEqual([['s-media-idx', 0]])
        expect(
          current.find(queryWords('REINDEX_VIDEO_TOKEN')).map((c) => [c.sessionId, c.pos]),
        ).toEqual([['s-media-idx', 1]])
        expect(
          current
            .findIn('s-media-idx', queryWords('REINDEX_TOOL_MEDIA_TOKEN'), 10)
            .matches.map((m) => m.pos),
        ).toEqual([2])
        expect(
          current
            .findIn('s-media-idx', queryWords('REINDEX_AUDIO_NAME_TOKEN'), 10)
            .matches.map((m) => m.pos),
        ).toEqual([2])
        expect(
          current
            .findIn('s-media-idx', queryWords('REINDEX_VIDEO_NAME_TOKEN'), 10)
            .matches.map((m) => m.pos),
        ).toEqual([2])
      }

      // 1) Startup reconcile via Indexer.read() indexes all stored blob-ref messages.
      assertIndexedHits()

      // 2) Full rebuild via Indexer.read() preserves all stored blob-ref messages.
      await indexer.rebuild(['s-media-excluded'])
      assertIndexedHits()

      // 3) Excluded session is absent from search-*.db, so IndexReads.findIn() falls back to
      // IndexReads.findInThreadDb() -> ThreadDb.messagesIn().
      expect(indexer.current()!.mark('s-media-excluded')).toBeNull()
      expect(indexer.current()!.find(queryWords('FALLBACK_AUDIO_TOKEN'))).toEqual([])
      expect(
        reads.findIn('s-media-excluded', queryWords('FALLBACK_AUDIO_TOKEN'), 10).matches,
      ).toEqual([{ pos: 0, entryId: 'FALLBACK-u-audio', role: 'user', occurrences: 1 }])
      expect(
        reads.findIn('s-media-excluded', queryWords('FALLBACK_VIDEO_TOKEN'), 10).matches,
      ).toEqual([{ pos: 1, entryId: 'FALLBACK-a-video', role: 'agent', occurrences: 1 }])
      expect(
        reads.findIn('s-media-excluded', queryWords('FALLBACK_TOOL_MEDIA_TOKEN'), 10).matches,
      ).toEqual([{ pos: 2, entryId: 'FALLBACK-t-media', role: 'agent', occurrences: 1 }])
      expect(
        reads.findIn('s-media-excluded', queryWords('FALLBACK_VIDEO_NAME_TOKEN'), 10).matches,
      ).toEqual([{ pos: 2, entryId: 'FALLBACK-t-media', role: 'agent', occurrences: 1 }])

      // Messages alone: a later tool call takes no place under the limit, indexed or not.
      for (const [id, prefix] of [
        ['s-media-idx', 'REINDEX'],
        ['s-media-excluded', 'FALLBACK'],
      ] as const) {
        const words = queryWords(prefix)
        expect(reads.findIn(id, words, 1).matches.map((m) => m.pos)).toEqual([2])
        const found = reads.findIn(id, words, 1, true)
        expect(found).toMatchObject({ matches: [{ pos: 1 }], capped: true })
        expect(reads.findIn(id, words, 2, true)).toMatchObject({
          matches: [{ pos: 0 }, { pos: 1 }],
          capped: false,
        })
      }
    } finally {
      reads.close()
      indexer.stop()
      db.close()
    }
  })

  it('keeps a thread that was first written while it looks for those that fell behind', async () => {
    const { threadFile, indexFile } = tempPaths()
    const db = ThreadDb.open(threadFile, () => {})
    const index = SearchIndex.open(indexFile, () => {})
    const idle = Promise.withResolvers<void>()
    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 0,
      sliceRestMs: 0,
      onIdle: idle.resolve,
    })
    try {
      commitWrite(db, indexer, 's-removed', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'Removed meanwhile') }],
      })
      // It takes the row of a thread removed after that row was read.
      const read = db.threadMarks.bind(db)
      vi.spyOn(db, 'threadMarks').mockImplementationOnce((after, limit) => {
        const marks = read(after, limit)
        db.remove(['s-removed'])
        indexer.removed(['s-removed'])
        commitWrite(db, indexer, 's-written', {
          head,
          entries: [{ pos: 0, entry: user('u1', 'Written meanwhile') }],
        })
        return marks
      })
      indexer.start()
      await idle.promise
      expect(index.find(queryWords('meanwhile')).map((c) => c.sessionId)).toEqual(['s-written'])
      expect(index.mark('s-written')).toBe(db.threadState('s-written')!.updatedAt)
    } finally {
      indexer.stop()
      db.close()
    }
  })

  it('recovers from remove failure during damaged-index rebuild without getting stuck on a closed handle (#11753)', async () => {
    const { threadFile, indexFile } = tempPaths()
    const db = ThreadDb.open(threadFile, () => {})
    const index = SearchIndex.open(indexFile, () => {})
    const logs: Array<{ level: string; message: string }> = []
    let resolveIdle: (() => void) | null = null
    const nextIdle = (): Promise<void> =>
      new Promise((resolve) => {
        resolveIdle = resolve
      })

    const indexer = new Indexer(
      db,
      index,
      indexFile,
      (level, message) => {
        logs.push({ level, message })
      },
      {
        startDelayMs: 60_000,
        retryMs: 25,
        sliceRestMs: 0,
        onIdle: () => resolveIdle?.(),
      },
    )
    const reads = new IndexReads(indexFile, db, () => {}, indexer)

    try {
      commitWrite(db, indexer, 's-existing', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'EXISTING_BEFORE_CORRUPTION') }],
      })

      // Simulate transient file-lock failure on the first two remove attempts.
      const realRemove = SearchIndex.remove.bind(SearchIndex)
      let removeCalls = 0
      vi.spyOn(SearchIndex, 'remove').mockImplementation((file: string) => {
        removeCalls++
        if (removeCalls <= 2) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        realRemove(file)
      })

      // Trigger corruption during a live write.
      vi.spyOn(index, 'apply').mockImplementationOnce(() => {
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 })
      })

      const recovered = nextIdle()
      commitWrite(db, indexer, 's-new', {
        head,
        entries: [{ pos: 0, entry: user('u1', 'WRITTEN_AT_CORRUPTION') }],
      })

      // While rebuild is pending after the lock failure, reads must not throw on a closed handle.
      expect(() => reads.find(queryWords('EXISTING_BEFORE_CORRUPTION'))).not.toThrow()
      expect(reads.find(queryWords('EXISTING_BEFORE_CORRUPTION')).candidates).toEqual([])
      expect(
        reads.findIn('s-existing', queryWords('EXISTING_BEFORE_CORRUPTION'), 10).matches,
      ).toEqual([])
      expect(
        reads.snippets(queryWords('EXISTING_BEFORE_CORRUPTION'), [
          { sessionId: 's-existing', pos: 0 },
        ]),
      ).toEqual([])

      // Additional writes while waiting for retry must not fail or touch the closed handle.
      commitWrite(db, indexer, 's-during', {
        head,
        entries: [{ pos: 0, entry: user('u2', 'WRITTEN_DURING_LOCK') }],
      })

      // Wait for the scheduled retries to succeed once the lock clears.
      await vi.waitFor(() => expect(removeCalls).toBeGreaterThanOrEqual(3), { timeout: 2_000 })
      await recovered

      expect(
        reads.find(queryWords('EXISTING_BEFORE_CORRUPTION')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-existing'])
      expect(
        reads.find(queryWords('WRITTEN_AT_CORRUPTION')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-new'])
      expect(
        reads.find(queryWords('WRITTEN_DURING_LOCK')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-during'])

      // Identical rebuild-failure log must not repeat across consecutive failed retries.
      const rebuildErrors = logs.filter(
        (entry) => entry.level === 'error' && entry.message.includes('EBUSY'),
      )
      expect(rebuildErrors).toHaveLength(1)
    } finally {
      reads.close()
      indexer.stop()
      db.close()
    }
  })

  it('recovers via scheduled retry when manual rebuild() fails after closing the old index (#11753)', async () => {
    const { threadFile, indexFile } = tempPaths()
    const db = ThreadDb.open(threadFile, () => {})
    const index = SearchIndex.open(indexFile, () => {})
    let resolveIdle: (() => void) | null = null
    const nextIdle = (): Promise<void> =>
      new Promise((resolve) => {
        resolveIdle = resolve
      })

    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 60_000,
      retryMs: 25,
      sliceRestMs: 0,
      onIdle: () => resolveIdle?.(),
    })
    const reads = new IndexReads(indexFile, db, () => {}, indexer)

    try {
      commitWrite(db, indexer, 's-manual', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'MANUAL_REBUILD_TOKEN') }],
      })

      const realRemove = SearchIndex.remove.bind(SearchIndex)
      let removeCalls = 0
      vi.spyOn(SearchIndex, 'remove').mockImplementation((file: string) => {
        removeCalls++
        if (removeCalls === 1) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        realRemove(file)
      })

      const recovered = nextIdle()
      await expect(indexer.rebuild()).rejects.toThrow('EBUSY')

      // Reads during recovery wait must not throw on a closed handle.
      expect(() => reads.find(queryWords('MANUAL_REBUILD_TOKEN'))).not.toThrow()
      expect(reads.find(queryWords('MANUAL_REBUILD_TOKEN')).candidates).toEqual([])

      await vi.waitFor(() => expect(removeCalls).toBeGreaterThanOrEqual(2), { timeout: 2_000 })
      await recovered

      expect(
        reads.find(queryWords('MANUAL_REBUILD_TOKEN')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-manual'])
    } finally {
      reads.close()
      indexer.stop()
      db.close()
    }
  })

  it('releases a read-only IndexReads before removing the index, keeps reads safe during open failure, and reopens after recovery (#11753)', async () => {
    const { threadFile, indexFile } = tempPaths()
    const db = ThreadDb.open(threadFile, () => {})
    const index = SearchIndex.open(indexFile, () => {})
    const readerDb = ThreadDb.openReader(threadFile, () => {})
    const readerReads = new IndexReads(indexFile, readerDb, () => {}, null)
    const order: string[] = []
    let resolveIdle: (() => void) | null = null
    const nextIdle = (): Promise<void> =>
      new Promise((resolve) => {
        resolveIdle = resolve
      })

    const indexer = new Indexer(db, index, indexFile, () => {}, {
      startDelayMs: 60_000,
      retryMs: 25,
      sliceRestMs: 0,
      beforeRebuild: () => {
        order.push('suspend-reader')
        readerReads.suspend()
      },
      afterRebuild: () => {
        order.push('resume-reader')
        readerReads.resume()
      },
      onIdle: () => resolveIdle?.(),
    })

    try {
      commitWrite(db, indexer, 's-ro', {
        head,
        entries: [{ pos: 0, entry: user('u0', 'READER_RELEASE_TOKEN') }],
      })

      // Open the read-only handle on the index first.
      expect(
        readerReads.find(queryWords('READER_RELEASE_TOKEN')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-ro'])

      const openReaderSpy = vi.spyOn(SearchIndex, 'openReader')
      const realRemove = SearchIndex.remove.bind(SearchIndex)
      vi.spyOn(SearchIndex, 'remove').mockImplementation((file: string) => {
        order.push('remove')
        realRemove(file)
      })
      const realOpen = SearchIndex.open.bind(SearchIndex)
      let openAttempts = 0
      vi.spyOn(SearchIndex, 'open').mockImplementation((file, log, options) => {
        openAttempts++
        order.push(`open:${openAttempts}`)
        if (openAttempts === 1) {
          throw Object.assign(new Error('EBUSY: cannot open while locked'), { code: 'EBUSY' })
        }
        return realOpen(file, log, options)
      })

      vi.spyOn(index, 'apply').mockImplementationOnce(() => {
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 })
      })

      const recovered = nextIdle()
      commitWrite(db, indexer, 's-ro', {
        head,
        entries: [{ pos: 1, entry: agent('a1', 'READER_RECOVERED_TOKEN', false) }],
      })

      // Wait until the first failed open attempt has run, then verify reader stays closed & safe.
      await vi.waitFor(() => expect(openAttempts).toBeGreaterThanOrEqual(1), { timeout: 2_000 })
      const opensBefore = openReaderSpy.mock.calls.length
      if (openAttempts === 1) {
        const during = readerReads.find(queryWords('READER_RELEASE_TOKEN'))
        expect(during.candidates).toEqual([])
        expect(during.indexing).toEqual({ done: 0, total: 1 })
        expect(openReaderSpy.mock.calls.length).toBe(opensBefore)
      }

      await vi.waitFor(() => expect(openAttempts).toBeGreaterThanOrEqual(2), { timeout: 2_000 })
      await recovered

      expect(order.indexOf('suspend-reader')).toBeLessThan(order.indexOf('remove'))
      expect(order.indexOf('open:2')).toBeLessThan(order.indexOf('resume-reader'))

      expect(
        readerReads.find(queryWords('READER_RECOVERED_TOKEN')).candidates.map((c) => c.sessionId),
      ).toEqual(['s-ro'])
    } finally {
      readerReads.close()
      readerDb.close()
      indexer.stop()
      db.close()
    }
  })
})
