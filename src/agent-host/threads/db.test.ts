import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isPending } from '@shared/artifact-comments'
import type { ContextBreakdown } from '@shared/context'
import type { LastRequest } from '@shared/model-requests'
import type { OutputSpeed } from '@shared/output-speed'
import { RECENT_RUNS, RUN_DIGEST_OUTPUT_CHARS, type RoutineRun } from '@shared/routines'
import type { ContentRef, SessionView, ThreadEntry } from '@shared/thread'
import { WORKFLOW_SOURCES } from '@shared/workflow'
import { contentHash, contentPath } from '../artifacts/content'
import { ThreadDb, ThreadDbError, type ThreadStorageOptions } from './db'
import { schemaAt, SCHEMA_VERSION } from './schema'
import {
  changesStored,
  EMPTY_SESSION,
  imageBlobs,
  INLINE_MEDIA_LIMIT,
  LEFT_KINDS,
  PAGE_ENTRIES,
  PAGE_LIMIT,
  storedBlobs,
  storedSession,
  type PositionedEntry,
  type StoredSession,
  type StoredWindow,
  type ThreadHead,
  WINDOW_TURNS,
} from './model'
import { decodeThreadLoad } from './store'

const head: ThreadHead = { agentId: 'claude-code', acpSessionId: 'acp-1' }
const dirs: string[] = []
const logs: { level: string; message: string }[] = []

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-threads-'))
  dirs.push(dir)
  return path.join(dir, 'state', 'threads.db')
}

/** The rows and images the versions before 0.1.112 wrote, which every version still reads. */
const LEGACY: ThreadStorageOptions = { entryFormat: 'legacy', externalBlobs: false }

function open(file = tempFile(), storage?: ThreadStorageOptions): ThreadDb {
  return ThreadDb.open(
    file,
    (level, message) => logs.push({ level, message }),
    () => 0,
    null,
    storage,
  )
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  logs.length = 0
})

const user = (id: string, steered?: boolean): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text: id }],
  ...(steered ? { steered } : {}),
})
const agent = (id: string): ThreadEntry => ({
  kind: 'agent',
  id,
  markdown: id,
  attachments: [],
  streaming: false,
})
const tool = (id: string): ThreadEntry => ({
  kind: 'tool',
  id,
  title: id,
  toolKind: 'read',
  status: 'completed',
  content: [],
  locations: [],
  permission: null,
  permissionResult: null,
})
const turnEnd = (id: string): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason: 'end_turn',
  durationMs: 1,
})

/** Turns of a prompt, `tools` tool calls, an answer and a turn end, positioned from 0. */
function turns(count: number, tools: number): PositionedEntry[] {
  const out: PositionedEntry[] = []
  for (let t = 0; t < count; t++) {
    out.push({ pos: out.length, entry: user(`u${t}`) })
    for (let i = 0; i < tools; i++) out.push({ pos: out.length, entry: tool(`t${t}.${i}`) })
    out.push({ pos: out.length, entry: agent(`a${t}`) })
    out.push({ pos: out.length, entry: turnEnd(`end${t}`) })
  }
  return out
}

const ids = (entries: readonly ThreadEntry[]): string[] => entries.map((e) => e.id)

const breakdown: ContextBreakdown = {
  model: 'claude-opus-4-5',
  used: 42_000,
  size: 200_000,
  categories: [
    { name: 'Messages', tokens: 30_000, share: 0.15 },
    { name: 'Free space', tokens: 158_000, share: 0.79 },
  ],
  lists: [{ name: 'Memory Files', items: [{ name: 'CLAUDE.md', detail: null, tokens: '1.2k' }] }],
  observedAt: 1_700_000_000_000,
}

const view = (changes: Partial<SessionView>): SessionView => ({
  id: 's1',
  agentId: 'claude-code',
  projectPath: '/p',
  acpSessionId: 'acp-1',
  status: 'closed',
  title: null,
  config: [],
  commands: [],
  usage: null,
  error: null,
  turnStartedAt: null,
  turnStartUsed: null,
  createdAt: 0,
  updatedAt: 0,
  parentId: null,
  origin: 'user',
  subagent: null,
  routine: null,
  queue: [],
  queuePaused: false,
  ...changes,
})

describe('the thread database', () => {
  it('creates its schema once and keeps threads across a reopen', () => {
    const file = tempFile()
    const db = open(file)
    expect(db.status).toBe('created')
    db.write('s1', { head, session: { ...EMPTY_SESSION, title: 'Hi' }, entries: turns(1, 1) })
    db.close()

    const again = open(file)
    expect(again.status).toBe('ok')
    const page = again.page('s1', null)!
    expect(page.head).toEqual(head)
    expect(page.session.title).toBe('Hi')
    expect(ids(page.entries)).toEqual(['u0', 't0.0', 'a0', 'end0'])
    expect(page).toMatchObject({ from: 0, older: null, plan: null })
    again.close()
  })

  it('answers null for a session with no thread', () => {
    const db = open()
    expect(db.page('nope', null)).toBeNull()
    expect(db.tail('nope', 0)).toBeNull()
    expect(db.load('nope')).toBeNull()
    db.close()
  })

  it('reads the latest page back to the start of its turn, then the pages before it', () => {
    const db = open()
    const all = turns(40, 5) // 8 entries a turn, 320 in all
    db.write('s1', { head, entries: all })

    const latest = db.page('s1', null)!
    expect(latest.entries.length).toBeGreaterThanOrEqual(PAGE_ENTRIES)
    expect(latest.entries[0]!.kind).toBe('user')
    expect(latest.entries.at(-1)!.id).toBe('end39')
    expect(latest.from).toBe(all.length - latest.entries.length)
    expect(latest.older).toBe(latest.from)

    // Walking back covers every entry once, in order, and every page starts a turn.
    const seen: ThreadEntry[] = [...latest.entries]
    let cursor = latest.older
    while (cursor !== null) {
      const page = db.page('s1', cursor)!
      expect(page.entries[0]!.kind).toBe('user')
      expect(page.from + page.entries.length).toBe(cursor)
      seen.unshift(...page.entries)
      cursor = page.older
    }
    expect(ids(seen)).toEqual(ids(all.map((p) => p.entry)))
    db.close()
  })

  it('cuts a turn longer than the page limit', () => {
    const db = open()
    const all = turns(1, PAGE_LIMIT + 100)
    db.write('s1', { head, entries: all })
    const latest = db.page('s1', null)!
    expect(latest.entries).toHaveLength(PAGE_LIMIT)
    expect(latest.older).toBe(all.length - PAGE_LIMIT)
    expect(ids(db.page('s1', latest.older)!.entries)).toEqual(
      ids(all.slice(0, all.length - PAGE_LIMIT).map((p) => p.entry)),
    )
    db.close()
  })

  it('caps page(..., reach) at PAGE_LIMIT so jumping across thousands of entries never skips pagination', () => {
    const db = open()
    // 180 turns * 8 entries = 1440 entries.
    const all = turns(180, 5)
    db.write('s1', { head, entries: all })

    const latest = db.page('s1', null)!
    expect(latest.older).not.toBeNull()

    // Requesting reach = 0 from latest.older must stay bounded by PAGE_LIMIT and preserve cursor continuity.
    const chunk = db.page('s1', latest.older, 0)!
    expect(chunk.entries).toHaveLength(PAGE_LIMIT)
    expect(chunk.from).toBe(latest.older! - PAGE_LIMIT)
    expect(chunk.older).toBe(latest.older! - PAGE_LIMIT)
    expect(chunk.entries.at(-1)!.id).toBe(all[latest.older! - 1]!.entry.id)

    // Walking backward with reach = 0 covers every entry before latest.older without loss.
    const seen: ThreadEntry[] = [...chunk.entries]
    let cursor = chunk.older
    while (cursor !== null) {
      const next = db.page('s1', cursor, 0)!
      expect(next.entries.length).toBeLessThanOrEqual(PAGE_LIMIT)
      seen.unshift(...next.entries)
      cursor = next.older
    }
    expect(ids(seen)).toEqual(ids(all.slice(0, latest.older!).map((p) => p.entry)))
    db.close()
  })

  it('pageWindow loads a bounded window around early, mid-thread, giant-turn, and entryId targets and advances gaps cleanly', () => {
    const db = open()
    // 180 turns * 8 entries = 1440 entries.
    const all = turns(180, 5)
    db.write('s1', { head, entries: all })
    const latest = db.page('s1', null)!
    const bound = latest.older!

    // 1. Jumping to pos 0 loads a bounded prefix around turn 0 with older=null and newer pointing to the gap.
    const atStart = db.pageWindow('s1', bound, { from: 0, alignTurn: true })!
    expect(atStart.entries[0]!.id).toBe('u0')
    expect(atStart.entries.length).toBeGreaterThanOrEqual(PAGE_ENTRIES)
    expect(atStart.entries.length).toBeLessThanOrEqual(PAGE_LIMIT)
    expect(atStart.older).toBeNull()
    expect(atStart.newer).toBe(atStart.entries.length)

    // 2. Advancing forward through the gap with alignTurn=false covers the entire intervening span in order.
    const collected: ThreadEntry[] = [...atStart.entries]
    let newer = atStart.newer
    while (newer !== null) {
      const step = db.pageWindow('s1', bound, { from: newer, alignTurn: false })!
      expect(step.entries.length).toBeGreaterThan(0)
      expect(step.entries.length).toBeLessThanOrEqual(PAGE_LIMIT)
      collected.push(...step.entries)
      newer = step.newer
    }
    expect(ids(collected)).toEqual(ids(all.slice(0, bound).map((p) => p.entry)))

    // 3. Jumping by entryId to an entry mid-turn aligns to its turn start and returns both older and newer cursors.
    const midWindow = db.pageWindow('s1', bound, { entryId: 'a50', alignTurn: true })!
    expect(midWindow.entries[0]!.id).toBe('u50')
    expect(midWindow.entries.some((e) => e.id === 'a50')).toBe(true)
    expect(midWindow.older).toBe(50 * 8)
    expect(midWindow.newer).not.toBeNull()

    // 4. Target deep inside a giant turn (> PAGE_LIMIT) clamps turn start so the target stays inside the window.
    const giant = turns(1, PAGE_LIMIT + 300)
    db.write('s-giant', { head, entries: giant })
    const deepPos = PAGE_LIMIT + 150
    const deepId = giant[deepPos]!.entry.id
    const giantWin = db.pageWindow('s-giant', giant.length, { from: deepPos, alignTurn: true })!
    expect(giantWin.entries.length).toBeLessThanOrEqual(PAGE_LIMIT)
    expect(giantWin.entries.some((e) => e.id === deepId)).toBe(true)
    expect(giantWin.older).not.toBeNull()
    expect(giantWin.newer).not.toBeNull()

    // 5. Missing entryId or out-of-range position returns an empty window without failing.
    const missing = db.pageWindow('s1', bound, { entryId: 'no-such-entry', alignTurn: true })!
    expect(missing.entries).toEqual([])
    expect(missing.newer).toBeNull()

    // 6. Sparse positions (gaps in pos numbering) still skip directly to existing rows.
    const sparse = [
      { pos: 0, entry: user('su0') },
      { pos: 1, entry: agent('sa0') },
      { pos: 500, entry: user('su1') },
      { pos: 501, entry: agent('sa1') },
    ]
    db.write('s-sparse', { head, entries: sparse })
    const sparseWin = db.pageWindow('s-sparse', 502, { from: 0, alignTurn: true })!
    expect(ids(sparseWin.entries)).toEqual(['su0', 'sa0', 'su1', 'sa1'])
    expect(sparseWin.older).toBeNull()
    expect(sparseWin.newer).toBeNull()

    db.close()
  })

  it('starts turns at prompts of their own and after a turn ends', () => {
    const db = open()
    const notice: ThreadEntry = { kind: 'notice', id: 'n', severity: 'info', title: 'n' }
    const entries: ThreadEntry[] = [
      notice, // 0: before any prompt, turn 0
      user('u0'), // 1: opens turn 1
      user('steer', true), // 2: steered into turn 1
      agent('a0'), // 3
      turnEnd('end0'), // 4
      { kind: 'session_message', id: 'sm', senderId: null, content: [] }, // 5: opens turn 5
      agent('a1'), // 6
    ]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    db.close()
    const raw = new DatabaseSync(path.join(dirs[0]!, 'state', 'threads.db'))
    const rows = raw.prepare('SELECT pos, turn FROM entries ORDER BY pos').all()
    raw.close()
    expect(rows.map((r) => Number(r.turn))).toEqual([0, 1, 1, 1, 1, 5, 5])
  })

  it('updates an entry in place and appends new ones after it', () => {
    const db = open()
    db.write('s1', { head, entries: turns(1, 1) })
    const changed = { ...agent('a0'), markdown: 'longer answer' } as ThreadEntry
    db.write('s1', {
      head,
      entries: [
        { pos: 2, entry: changed },
        { pos: 4, entry: user('u1') },
      ],
    })
    const thread = db.load('s1')!
    expect(thread.entries.map((p) => [p.pos, p.entry.id])).toEqual([
      [0, 'u0'],
      [1, 't0.0'],
      [2, 'a0'],
      [3, 'end0'],
      [4, 'u1'],
    ])
    expect(thread.entries[2]!.entry).toEqual(changed)
    db.close()
  })

  it('refuses a write that moves an entry, and keeps what was stored', () => {
    const db = open()
    db.write('s1', { head, entries: turns(1, 1) })
    const write = (): void =>
      db.write('s1', {
        head,
        session: { ...EMPTY_SESSION, title: 'changed' },
        entries: [{ pos: 7, entry: user('u0') }],
      })
    expect(write).toThrow(ThreadDbError)
    expect(write).toThrow(expect.objectContaining({ code: 'conflict' }))
    // A new entry on a taken position conflicts too.
    expect(() => db.write('s1', { head, entries: [{ pos: 1, entry: user('other') }] })).toThrow(
      expect.objectContaining({ code: 'conflict' }),
    )
    const page = db.page('s1', null)!
    expect(page.session.title).toBeNull()
    expect(ids(page.entries)).toEqual(['u0', 't0.0', 'a0', 'end0'])
    db.close()
  })

  it('replaces a whole thread, as after a replay', () => {
    const db = open()
    db.write('s1', { head, entries: turns(3, 2) })
    db.write('s1', {
      head: { ...head, acpSessionId: 'acp-2' },
      replace: true,
      entries: [{ pos: 0, entry: user('fresh') }],
    })
    const page = db.page('s1', null)!
    expect(page.head.acpSessionId).toBe('acp-2')
    expect(ids(page.entries)).toEqual(['fresh'])
    db.close()
  })

  it('keeps the session view until a write brings a new one', () => {
    const db = open()
    const session = { ...EMPTY_SESSION, title: 'T', commands: [{ name: 'x', description: 'y' }] }
    db.write('s1', { head, session, entries: [] })
    db.write('s1', { head, entries: [{ pos: 0, entry: user('u0') }] })
    expect(db.page('s1', null)!.session).toEqual(session)
    db.close()
  })

  it('keeps the last context breakdown with the session view across a reopen', () => {
    const file = tempFile()
    const db = open(file)
    db.write('s1', { head, session: { ...EMPTY_SESSION, context: breakdown }, entries: [] })
    db.close()
    const again = open(file)
    expect(again.page('s1', null)!.session.context).toEqual(breakdown)
    again.close()
  })

  it('reads a session view stored without a context, or with one that does not parse', () => {
    const db = open()
    const before = { title: 'Old', config: [], commands: [], usage: null, subagent: null }
    db.write('s1', { head, session: before as unknown as StoredSession, entries: [] })
    expect(db.page('s1', null)!.session).toEqual({ ...EMPTY_SESSION, title: 'Old' })
    const damaged = { ...EMPTY_SESSION, title: 'Damaged', context: { used: 'many' } }
    db.write('s2', { head, session: damaged as unknown as StoredSession, entries: [] })
    expect(db.page('s2', null)!.session).toEqual({ ...EMPTY_SESSION, title: 'Damaged' })
    expect(logs).toEqual([])
    db.close()
  })

  it('stores the breakdown a context read brings, not the state of a read', () => {
    const report = { key: '42000/200000', breakdown, loading: false, error: null }
    expect(changesStored({ context: report })).toBe(true)
    expect(changesStored({ context: { ...report, loading: true } })).toBe(false)
    expect(changesStored({ context: { ...report, error: 'failed' } })).toBe(false)
    expect(changesStored({ context: undefined })).toBe(true)
    expect(storedSession(view({ context: { ...report, error: 'failed' } })).context).toBe(breakdown)
    expect(storedSession(view({})).context).toBeNull()
  })

  it('persists output speed and completed lastRequest across reopen and migrates older DB rows', () => {
    const speed: OutputSpeed = {
      basis: 'overall',
      last: { tokens: 240, ms: 2_000, approx: false, firstTokenMs: 350, streamedTokens: 200 },
      recent: [
        { rate: 95.5, approx: false, tokens: 191 },
        { rate: 120, approx: false, tokens: 240 },
      ],
      turn: { since: 10_000, tokens: 240, ms: 2_000, requests: 1, approx: 0 },
      session: { tokens: 431, ms: 4_000, requests: 2, approx: 0 },
      firstToken: { ms: 700, requests: 2 },
    }
    // Speed kept before readings were timed from sending: its averages mean something else.
    const earlierSpeed: OutputSpeed = { ...speed, basis: undefined }
    const completed: LastRequest = {
      at: 10_200,
      input: 1_200,
      cacheRead: 8_800,
      cacheWrite: 0,
      output: 240,
      ms: 2_350,
    }
    const inFlight: LastRequest = {
      at: 20_000,
      input: 500,
      cacheRead: 9_500,
      cacheWrite: null,
      output: null,
      ms: null,
    }

    // Older SQLite database created before speed/lastRequest were persisted migrates cleanly.
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(15)} PRAGMA user_version = 15; COMMIT;`)
    const legacySession = {
      title: 'Legacy',
      config: [],
      commands: [],
      usage: null,
      subagent: null,
    }
    raw
      .prepare(
        'INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at) VALUES (?, ?, ?, ?, ?, 0)',
      )
      .run('legacy', 'pi', 'pi-old', JSON.stringify(legacySession), 0)
    raw.close()

    const db = open(file)
    expect(db.page('legacy', null)!.session).toEqual({ ...EMPTY_SESSION, title: 'Legacy' })

    db.write('s1', {
      head,
      session: { ...EMPTY_SESSION, speed, lastRequest: completed },
      entries: [],
    })
    // Damaged speed / lastRequest and in-flight lastRequest (output === null) are dropped cleanly.
    db.write('damaged', {
      head,
      session: {
        ...EMPTY_SESSION,
        title: 'Damaged',
        speed: { last: { tokens: -1, ms: 0, approx: false, firstTokenMs: null }, recent: [] },
        lastRequest: inFlight,
      } as unknown as StoredSession,
      entries: [],
    })
    db.write('damagedWait', {
      head,
      session: {
        ...EMPTY_SESSION,
        title: 'Damaged wait',
        speed: { ...speed, firstToken: { ms: 700, requests: 0 } },
      },
      entries: [],
    })
    db.write('earlier', {
      head,
      session: { ...EMPTY_SESSION, title: 'Earlier', speed: earlierSpeed },
      entries: [],
    })
    db.close()

    const again = open(file)
    const restored = again.page('s1', null)!.session
    expect(restored.speed).toEqual(speed)
    expect(restored.lastRequest).toEqual(completed)
    expect(again.page('damaged', null)!.session).toEqual({ ...EMPTY_SESSION, title: 'Damaged' })
    const damagedWait = { ...EMPTY_SESSION, title: 'Damaged wait' }
    expect(again.page('damagedWait', null)!.session).toEqual(damagedWait)
    expect(again.page('earlier', null)!.session).toEqual({ ...EMPTY_SESSION, title: 'Earlier' })
    expect(logs.filter((entry) => entry.level !== 'info')).toEqual([])
    again.close()

    // changesStored and storedSession ignore in-flight requests and preserve prior completed ones.
    expect(changesStored({ speed })).toBe(true)
    expect(changesStored({ speed: undefined })).toBe(true)
    expect(changesStored({ lastRequest: completed })).toBe(true)
    expect(changesStored({ lastRequest: inFlight })).toBe(false)
    expect(changesStored({ lastRequest: null })).toBe(true)
    expect(changesStored({ lastRequest: undefined })).toBe(true)

    expect(storedSession(view({ speed, lastRequest: completed }))).toMatchObject({
      speed,
      lastRequest: completed,
    })
    expect(storedSession(view({ lastRequest: inFlight })).lastRequest).toBeNull()
    expect(storedSession(view({ lastRequest: inFlight }), completed).lastRequest).toEqual(completed)
    expect(storedSession(view({ lastRequest: null }), completed).lastRequest).toBeNull()
  })

  it('strips transient pending mode switches from stored config options', () => {
    const saved = storedSession(
      view({
        config: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'auto',
            pending: { value: 'dangerously-skip-permissions', wait: 'turn' },
          },
        ],
      }),
    )
    expect(saved.config).toEqual([
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'auto',
      },
    ])
  })

  it('reads everything from a position with tail', () => {
    const db = open()
    db.write('s1', { head, entries: turns(3, 1) }) // 12 entries
    const tail = db.tail('s1', 4)!
    expect(ids(tail.entries)).toEqual(['u1', 't1.0', 'a1', 'end1', 'u2', 't2.0', 'a2', 'end2'])
    expect(tail).toMatchObject({ from: 4, older: 4 })
    expect(db.tail('s1', 0)!.older).toBeNull()
    db.close()
  })

  it('reads one entry by its id, its images by hash or with bytes', () => {
    const db = open()
    const bytes = Buffer.alloc(INLINE_MEDIA_LIMIT, 7)
    const data = bytes.toString('base64')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const shot: ThreadEntry = {
      ...(tool('shot') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data } }],
    }
    db.write('s1', { head, entries: [...turns(2, 1), { pos: 8, entry: shot }] })
    expect(db.entry('s1', 't1.0')).toEqual({ head, entry: tool('t1.0') })
    expect(db.entry('s1', 'shot', 'inline')!.entry).toEqual(shot)
    expect(db.entry('s1', 'shot')!.entry).toEqual({
      ...shot,
      content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: hash } }],
    })
    expect(db.entry('s1', 'missing')).toBeNull()
    expect(db.entry('s2', 't1.0')).toBeNull()
    db.close()
  })

  it('reads what a session made from its stored thread', () => {
    const db = open()
    const reply = (id: string, markdown: string): ThreadEntry => ({
      kind: 'agent',
      id,
      markdown,
      attachments: [],
      streaming: false,
    })
    const artifact = (
      id: string,
      artifactId: string,
      title: string,
      action: 'create' | 'update' | 'delete',
    ): ThreadEntry => ({
      kind: 'artifact',
      id,
      artifactId,
      title,
      action,
      version: action === 'delete' ? null : 1,
      writes: 1,
      after: null,
    })
    const entries: ThreadEntry[] = [
      user('u0'),
      artifact('w0', 'art_a', 'Plan', 'create'),
      artifact('w1', 'art_b', 'Sketch', 'create'),
      reply(
        'a0',
        'Opened https://github.com/KettuAI/Kettu/issues/12 and ' +
          '[the fix](https://github.com/KettuAI/cloud/pull/7/files#diff-1).',
      ),
      { kind: 'turn_end', id: 'end0', stopReason: 'end_turn', durationMs: 4000 },
      user('u1'),
      {
        kind: 'plan',
        id: 'p0',
        items: [{ content: 'Old', priority: 'medium', status: 'pending' }],
      },
      {
        kind: 'plan',
        id: 'p1',
        items: [
          { content: 'Read', priority: 'medium', status: 'completed' },
          { content: 'Write', priority: 'medium', status: 'in_progress' },
        ],
      },
      artifact('w2', 'art_a', 'Plan v2', 'update'),
      artifact('w3', 'art_b', 'Sketch', 'delete'),
      reply('a1', 'Merged https://github.com/KettuAI/cloud/pull/7 and https://example.com/x.'),
      reply('a2', 'Also see https://github.com/KettuAI/Kettu/pull/30'),
      reply(
        'a3',
        'And github.com/KettuAI/Kettu/issues/31, not gist.github.com/KettuAI/Kettu/issues/1',
      ),
      reply('a4', '   \n\t '),
      { kind: 'turn_end', id: 'end1', stopReason: 'end_turn', durationMs: 9000 },
      user('u2'),
    ]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    expect(db.outputs('s1')).toEqual({
      head,
      outputs: {
        artifacts: [{ id: 'art_a', title: 'Plan v2' }],
        references: [
          'https://github.com/KettuAI/Kettu/issues/31',
          'https://github.com/KettuAI/Kettu/pull/30',
          'https://github.com/KettuAI/cloud/pull/7',
          'https://github.com/KettuAI/Kettu/issues/12',
        ],
        reply: 'And github.com/KettuAI/Kettu/issues/31, not gist.github.com/KettuAI/Kettu/issues/1',
        turnMs: 9000,
        plan: [
          { content: 'Read', priority: 'medium', status: 'completed' },
          { content: 'Write', priority: 'medium', status: 'in_progress' },
        ],
      },
    })
    expect(db.outputs('missing')).toBeNull()
    db.close()
  })

  it('keeps only user input in the outline across a reopen', () => {
    const file = tempFile()
    const db = open(file)
    const entries: ThreadEntry[] = [
      user('u0'),
      agent('a0'),
      tool('t0'),
      {
        kind: 'user',
        id: 'from-agent',
        content: [{ type: 'text', text: 'Restart browser and check' }],
        from: { sessionId: 'sender', title: 'Review' },
      },
      user('steer', true),
      {
        kind: 'user',
        id: 'remote',
        content: [{ type: 'text', text: 'Check the result' }],
        device: { id: 'phone', name: 'Phone' },
      },
      {
        kind: 'user',
        id: 'approved',
        content: [{ type: 'text', text: 'Implement the plan.' }],
        approval: true,
      },
      {
        kind: 'user',
        id: 'reminder',
        content: [{ type: 'text', text: 'Your step is not reported yet.' }],
        kettu: true,
      },
      { kind: 'session_message', id: 'sm', senderId: 'sender', content: [] },
    ]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    db.setOutlineTitles('s1', [{ pos: 3, title: 'Restart browser' }])
    const expected = [
      { pos: 0, entryId: 'u0', text: 'u0', title: null },
      { pos: 4, entryId: 'steer', text: 'steer', title: null, steered: true },
      { pos: 5, entryId: 'remote', text: 'Check the result', title: null },
    ]
    expect(db.outline('s1')!.entries).toEqual(expected)
    expect(db.load('s1')!.entries.map(({ entry }) => entry)).toEqual(entries)
    db.close()

    const again = open(file)
    expect(again.outline('s1')!.entries).toEqual(expected)
    again.close()
  })

  it('reads when each outline message was sent, and leaves it out when it was stored without one', () => {
    const file = tempFile()
    const db = open(file)
    const entries: ThreadEntry[] = [
      {
        kind: 'user',
        id: 'timed',
        content: [{ type: 'text', text: 'Check the clock' }],
        at: 1764600000000,
      },
      agent('a0'),
      user('untimed'),
    ]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    const expected = [
      { pos: 0, entryId: 'timed', text: 'Check the clock', title: null, at: 1764600000000 },
      { pos: 2, entryId: 'untimed', text: 'untimed', title: null },
    ]
    expect(db.outline('s1')!.entries).toStrictEqual(expected)
    db.close()

    const again = open(file)
    expect(again.outline('s1')!.entries).toStrictEqual(expected)
    again.close()
  })

  it('keeps who sent each marked message through a whole write, a reopen, until the session goes', () => {
    const file = tempFile()
    const db = open(file)
    const kept = [
      {
        text: 'Restart browser and check',
        origin: { from: { sessionId: 'sender', title: 'Review' } },
      },
      { text: 'Your step is not reported yet.', origin: { kettu: true as const } },
    ]
    for (const origin of kept) db.putOrigin('s1', origin)
    db.putOrigin('s2', {
      text: 'Check the result',
      origin: { device: { id: 'phone', name: 'Phone' } },
    })
    // A thread rebuilt from the agent's history is written whole, without the marks.
    db.write('s1', {
      head,
      entries: [user('u0'), user('u1')].map((entry, pos) => ({ pos, entry })),
    })
    db.write('s1', {
      head,
      entries: [user('v0'), agent('v1')].map((entry, pos) => ({ pos, entry })),
      replace: true,
    })
    expect(db.origins('s1')).toEqual(kept)
    db.close()

    const again = open(file)
    expect(again.origins('s1')).toEqual(kept)
    again.remove(['s1'])
    expect(again.origins('s1')).toEqual([])
    expect(again.origins('s2')).toHaveLength(1)
    again.close()
  })

  it('keeps who sent the marked messages a database of version 9 holds, ahead of new ones', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(9)} PRAGMA user_version = 9; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at) VALUES (?, ?, ?, ?, ?, 1)',
      )
      .run('s1', 'codex', 'acp-1', JSON.stringify(EMPTY_SESSION), 6)
    const rows: ThreadEntry[] = [
      user('mine'),
      {
        kind: 'user',
        id: 'report',
        content: [
          { type: 'text', text: 'Review finished.' },
          { type: 'text', text: 'Read its reply.' },
        ],
        at: 5,
        from: {
          sessionId: 'sender',
          title: 'Review',
          ended: { agent: 'Codex', stopReason: 'end_turn' },
        },
      },
      agent('a0'),
      {
        kind: 'user',
        id: 'phone',
        content: [{ type: 'text', text: 'Check the result' }],
        device: { id: 'phone', name: 'Phone' },
      },
      {
        kind: 'user',
        id: 'approved',
        content: [{ type: 'text', text: 'Implement the plan.' }],
        approval: true,
      },
      {
        kind: 'user',
        id: 'reminder',
        content: [{ type: 'text', text: 'Your step is not reported yet.' }],
        steered: true,
        kettu: true,
      },
    ]
    const insert = raw.prepare(
      'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json) VALUES (?, ?, 0, ?, ?, ?)',
    )
    rows.forEach((entry, pos) => insert.run('s1', pos, entry.id, entry.kind, JSON.stringify(entry)))
    raw.close()

    const db = open(file)
    db.putOrigin('s1', { text: 'Later', origin: { kettu: true } })
    expect(db.origins('s1')).toEqual([
      {
        text: 'Review finished.\nRead its reply.',
        origin: {
          from: {
            sessionId: 'sender',
            title: 'Review',
            ended: { agent: 'Codex', stopReason: 'end_turn' },
          },
        },
      },
      { text: 'Check the result', origin: { device: { id: 'phone', name: 'Phone' } } },
      { text: 'Implement the plan.', origin: { approval: true } },
      { text: 'Your step is not reported yet.', origin: { kettu: true } },
      { text: 'Later', origin: { kettu: true } },
    ])
    db.close()
  })

  it('keeps large images apart, once per session, and reads them back by hash or with bytes', () => {
    const file = tempFile()
    const db = open(file)
    const bytes = Buffer.alloc(INLINE_MEDIA_LIMIT, 7)
    const big = bytes.toString('base64')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const small = Buffer.from('tiny').toString('base64')
    const shot = (id: string, ref: ContentRef): ThreadEntry => ({
      ...(tool(id) as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [{ type: 'ref', ref }],
    })
    const prompt = (ref: ContentRef): ThreadEntry => ({
      kind: 'user',
      id: 'u',
      content: [{ type: 'ref', ref }],
    })
    const image = (data: string): ContentRef => ({ kind: 'image', mimeType: 'image/png', data })
    const stored: ContentRef = { kind: 'image', mimeType: 'image/png', blob: hash }
    const entries = [prompt(image(big)), shot('t1', image(big)), shot('t2', image(small))]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    // A client that reads only bytes gets them back; the others, and a load, the hash.
    expect(db.page('s1', null, null, 'inline')!.entries).toEqual(entries)
    const byHash = [prompt(stored), shot('t1', stored), shot('t2', image(small))]
    expect(db.page('s1', null)!.entries).toEqual(byHash)
    expect(db.tail('s1', 0)!.entries).toEqual(byHash)
    expect(db.load('s1')!.entries.map(({ entry }) => entry)).toEqual(byHash)
    expect(db.blob('s1', hash)?.data).toEqual(new Uint8Array(bytes))
    db.close()

    const raw = new DatabaseSync(file)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM blob_refs').get()!.n).toBe(1)
    const json = raw.prepare("SELECT json FROM entries WHERE entry_id = 't1'").get()!.json
    raw.close()
    expect(String(json)).not.toContain(big.slice(0, 64))
    expect(String(json)).toContain('"blob"')
  })

  it('keeps large sounds and clips apart as it does images, with their kind and size', () => {
    const file = tempFile()
    const db = open(file)
    const big = Buffer.alloc(INLINE_MEDIA_LIMIT, 3).toString('base64')
    const size = Buffer.byteLength(big, 'base64')
    const reply: ThreadEntry = {
      kind: 'agent',
      id: 'a',
      markdown: 'Here',
      attachments: [
        { kind: 'audio', mimeType: 'audio/wav', data: big, size, name: null },
        { kind: 'video', mimeType: 'video/mp4', data: 'AAAA', size: 3, name: 'clip.mp4' },
      ],
      streaming: false,
    }
    const call: ThreadEntry = {
      ...(tool('t1') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [
        {
          type: 'ref',
          ref: { kind: 'video', mimeType: 'video/webm', data: big, size, name: 'demo.webm' },
        },
      ],
    }
    db.write('s1', { head, entries: [reply, call].map((entry, pos) => ({ pos, entry })) })
    expect(db.page('s1', null)!.entries).toEqual([reply, call])
    db.close()

    const raw = new DatabaseSync(file)
    // The same bytes once, whatever kind each ref says they are.
    expect(raw.prepare('SELECT COUNT(*) AS n FROM blob_refs').get()!.n).toBe(1)
    const json = String(raw.prepare("SELECT json FROM entries WHERE entry_id = 'a'").get()!.json)
    raw.close()
    expect(json).not.toContain(big.slice(0, 64))
    expect(JSON.parse(json).attachments[0]).toEqual({
      kind: 'audio',
      mimeType: 'audio/wav',
      size,
      name: null,
      blob: expect.any(String),
    })
  })

  it('keeps the bytes of images read by hash through a whole write that still names them', () => {
    const db = open()
    const bytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 1, 5)
    const hash = createHash('sha256').update(bytes).digest('hex')
    const shot: ThreadEntry = {
      ...(tool('t1') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [
        {
          type: 'ref',
          ref: { kind: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
        },
      ],
    }
    db.write('s1', { head, entries: [{ pos: 0, entry: shot }] })
    // A session that came back from the store holds the image by its hash, and is written whole.
    const loaded = db.load('s1')!.entries
    expect(loaded[0]!.entry).toMatchObject({
      content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: hash } }],
    })
    db.write('s1', { head, entries: [...loaded, { pos: 1, entry: user('u1') }], replace: true })
    expect(db.page('s1', null, null, 'inline')!.entries).toEqual([shot, user('u1')])
    // A ref whose bytes are gone reads as one that cannot show.
    db.write('s1', { head, entries: [{ pos: 0, entry: user('u0') }], replace: true })
    db.write('s1', { head, entries: [{ pos: 1, entry: loaded[0]!.entry }] })
    expect(db.page('s1', null)!.entries[1]).toMatchObject({
      content: [{ type: 'ref', ref: { kind: 'unsupported', label: 'image/png' } }],
    })
    db.close()
  })

  it('keeps the bytes of sent attachments through a whole write that still names them', () => {
    const file = tempFile()
    const db = open(file)
    const hash = 'ab'.repeat(32)
    const data = new Uint8Array([1, 2, 3, 4])
    const sent: ThreadEntry = {
      kind: 'user',
      id: 'u',
      content: [
        { type: 'text', text: 'Look' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'a1',
              type: 'image',
              name: 'Image 1',
              uri: null,
              mimeType: 'image/png',
              size: 4,
              sent: 'image',
              thumb: 'data:image/webp;base64,AAAA',
              blob: hash,
            },
          },
        },
      ],
    }
    // The bytes go in with the entry that names them, in the same write as the thread row.
    db.write('s1', {
      head,
      entries: [{ pos: 0, entry: sent }],
      blobs: [{ hash, mime: 'image/png', data }],
    })
    expect(db.blob('s1', hash)).toEqual({ hash, mime: 'image/png', data })
    expect(db.blob('s1', 'cd'.repeat(32))).toBeNull()
    expect(db.page('s1', null)!.entries).toEqual([sent])

    db.write('s1', {
      head,
      entries: [{ pos: 0, entry: sent }, ...turns(1, 0).map((e) => ({ ...e, pos: e.pos + 1 }))],
      replace: true,
    })
    expect(db.blob('s1', hash)?.data).toEqual(data)

    // A whole write without the entry drops its bytes, and so does removing the thread.
    db.write('s2', {
      head,
      entries: [{ pos: 0, entry: sent }],
      blobs: [{ hash, mime: 'image/png', data }],
    })
    db.write('s1', { head, entries: turns(1, 0), replace: true })
    expect(db.blob('s1', hash)).toBeNull()
    db.remove(['s2'])
    expect(db.blob('s2', hash)).toBeNull()
    db.close()
  })

  it('sets entries aside at a cut with their bytes and titles, and returns or drops them', () => {
    const file = tempFile()
    const db = open(file)
    const hash = 'ab'.repeat(32)
    const data = new Uint8Array([1, 2, 3, 4])
    const sent: ThreadEntry = {
      kind: 'user',
      id: 'u1',
      content: [
        { type: 'text', text: 'Look' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'a',
              type: 'image',
              name: 'Image 1',
              uri: null,
              mimeType: 'image/png',
              size: 4,
              sent: 'image',
              thumb: null,
              blob: hash,
            },
          },
        },
      ],
    }
    const kept = turns(1, 0)
    const aside: PositionedEntry[] = [
      { pos: 3, entry: sent },
      { pos: 4, entry: agent('a1') },
      { pos: 5, entry: turnEnd('end1') },
    ]
    db.write('s1', {
      head,
      entries: [...kept, ...aside],
      blobs: [{ hash, mime: 'image/png', data }],
    })
    db.setOutlineTitles('s1', [{ pos: 3, title: 'Look at it' }])

    db.write('s1', { head, entries: [], cut: 3, setAside: aside })
    const check = (thread: ThreadDb) => {
      const stored = thread.load('s1')!
      expect(ids(stored.entries.map(({ entry }) => entry))).toEqual(['u0', 'a0', 'end0'])
      expect(stored.setAside).toEqual(aside)
      expect(thread.blob('s1', hash)?.data).toEqual(data)
      expect(thread.outline('s1')!.entries.map(({ entryId }) => entryId)).toEqual(['u0'])
    }
    check(db)
    db.close()
    const again = open(file)
    check(again)

    // Put back: the entries go in again where they were, with the title their message had.
    again.write('s1', { head, entries: aside, cut: 3, setAside: [] })
    expect(ids(again.load('s1')!.entries.map(({ entry }) => entry))).toEqual([
      'u0',
      'a0',
      'end0',
      'u1',
      'a1',
      'end1',
    ])
    expect(again.load('s1')!.setAside).toEqual([])
    expect(again.blob('s1', hash)?.data).toEqual(data)
    expect(again.outline('s1')!.entries.at(-1)).toMatchObject({ pos: 3, title: 'Look at it' })

    // Sent on from the cut: what only the set-aside entries named goes with them.
    again.write('s1', { head, entries: [], cut: 3, setAside: aside })
    again.write('s1', { head, entries: [{ pos: 6, entry: user('u2') }], setAside: [] })
    const stored = again.load('s1')!
    expect(ids(stored.entries.map(({ entry }) => entry))).toEqual(['u0', 'a0', 'end0', 'u2'])
    expect(stored.setAside).toEqual([])
    expect(again.blob('s1', hash)).toBeNull()
    again.close()
    const sql = new DatabaseSync(file)
    expect(sql.prepare('SELECT COUNT(*) AS n FROM outline_titles').get()).toEqual({ n: 0 })
    sql.close()
  })

  it('preserves side-chat image blobs across full thread replacements', () => {
    const db = open()
    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const hash = 'b'.repeat(64)
    const sideSession = {
      ...EMPTY_SESSION,
      sideChat: {
        answerAgent: null,
        entries: [
          {
            id: 'sc-1',
            question: 'Look at this',
            quote: null,
            images: [
              {
                id: 'img-1',
                name: 'shot.png',
                mimeType: 'image/png',
                size: data.byteLength,
                thumb: null,
                blob: hash,
              },
            ],
            agentId: 'codex' as const,
            route: 'codex' as const,
            status: 'answered' as const,
            answer: 'Looks fine.',
            steps: [],
            saw: null,
            error: null,
            askedAt: 1_000,
            answeredAt: 2_000,
          },
        ],
      },
    }
    db.write('s1', {
      head,
      entries: turns(1, 0),
      session: sideSession,
      blobs: [{ hash, mime: 'image/png', data }],
    })
    // Full replace keeps blobs referenced by session.sideChat entries.
    db.write('s1', {
      head,
      entries: turns(1, 0),
      session: sideSession,
      replace: true,
    })
    expect(db.blob('s1', hash)?.data).toEqual(data)

    // Full replace that omits `session` still keeps blobs named by the prior stored sideChat.
    db.write('s1', {
      head,
      entries: turns(1, 0),
      replace: true,
    })
    expect(db.blob('s1', hash)?.data).toEqual(data)
    db.close()
  })

  it('keeps side-chat image blobs when clearing set-aside entries that shared the same blob', () => {
    const db = open()
    const sharedData = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const sharedHash = 'c'.repeat(64)
    const asideOnlyData = new Uint8Array([1, 2, 3, 4])
    const asideOnlyHash = 'd'.repeat(64)
    const sideSession = {
      ...EMPTY_SESSION,
      sideChat: {
        answerAgent: null,
        entries: [
          {
            id: 'sc-shared',
            question: 'Check shared image',
            quote: null,
            images: [
              {
                id: 'img-shared',
                name: 'shared.png',
                mimeType: 'image/png',
                size: sharedData.byteLength,
                thumb: null,
                blob: sharedHash,
              },
            ],
            agentId: 'codex' as const,
            route: 'codex' as const,
            status: 'answered' as const,
            answer: 'Looks good.',
            steps: [],
            saw: null,
            error: null,
            askedAt: 1_000,
            answeredAt: 2_000,
          },
        ],
      },
    }
    const attachmentEntry = (id: string, hash: string, size: number): ThreadEntry => ({
      kind: 'user',
      id,
      content: [
        { type: 'text', text: 'Look' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: `att-${id}`,
              type: 'image',
              name: 'shot.png',
              uri: null,
              mimeType: 'image/png',
              size,
              sent: 'image',
              thumb: null,
              blob: hash,
            },
          },
        },
      ],
    })
    const kept = turns(1, 0)
    const aside: PositionedEntry[] = [
      { pos: 3, entry: attachmentEntry('u-shared', sharedHash, sharedData.byteLength) },
      { pos: 4, entry: attachmentEntry('u-only', asideOnlyHash, asideOnlyData.byteLength) },
    ]
    db.write('s1', {
      head,
      session: sideSession,
      entries: [...kept, ...aside],
      blobs: [
        { hash: sharedHash, mime: 'image/png', data: sharedData },
        { hash: asideOnlyHash, mime: 'image/png', data: asideOnlyData },
      ],
    })
    db.write('s1', { head, entries: [], cut: 3, setAside: aside })
    db.write('s1', { head, entries: [{ pos: 5, entry: user('u2') }], setAside: [] })

    expect(db.blob('s1', sharedHash)?.data).toEqual(sharedData)
    expect(db.blob('s1', asideOnlyHash)).toBeNull()
    db.close()
  })

  it('collects image, audio and video blob refs in storedBlobs while keeping imageBlobs image-only', () => {
    const imgHash = '1'.repeat(64)
    const audioHash = '2'.repeat(64)
    const videoHash = '3'.repeat(64)
    const attHash = '4'.repeat(64)
    const entries = [
      {
        kind: 'user',
        id: 'u1',
        content: [
          {
            type: 'ref',
            ref: {
              kind: 'attachment',
              attachment: {
                id: 'att-1',
                type: 'image',
                name: 'shot.png',
                uri: null,
                mimeType: 'image/png',
                size: 4,
                sent: 'image',
                thumb: null,
                blob: attHash,
              },
            },
          },
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: imgHash } },
        ],
      },
      {
        kind: 'agent',
        id: 'a1',
        markdown: 'Media',
        attachments: [
          { kind: 'audio', mimeType: 'audio/wav', size: 40_000, name: null, blob: audioHash },
        ],
        streaming: false,
      },
      {
        ...(tool('t1') as Extract<ThreadEntry, { kind: 'tool' }>),
        content: [
          {
            type: 'ref',
            ref: {
              kind: 'video',
              mimeType: 'video/webm',
              size: 50_000,
              name: 'clip.webm',
              blob: videoHash,
            },
          },
        ],
      },
    ] as unknown as ThreadEntry[]

    expect([...storedBlobs(entries)].sort()).toEqual([imgHash, audioHash, videoHash, attHash])
    expect([...imageBlobs(entries)]).toEqual([imgHash])
  })

  it('preserves keepBlobs when clearing set-aside entries while dropping unreferenced blobs', () => {
    const db = open()
    const inboxBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 16, 0x2a)
    const inboxHash = createHash('sha256').update(inboxBytes).digest('hex')
    const inboxAttData = new Uint8Array([9, 8, 7, 6])
    const inboxAttHash = 'e'.repeat(64)
    const asideOnlyBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 16, 0x3b)
    const asideOnlyHash = createHash('sha256').update(asideOnlyBytes).digest('hex')

    const aside: PositionedEntry[] = [
      {
        pos: 3,
        entry: {
          kind: 'user',
          id: 'u-inbox',
          content: [
            { type: 'text', text: 'Inspect' },
            {
              type: 'ref',
              ref: {
                kind: 'attachment',
                attachment: {
                  id: 'att-inbox',
                  type: 'image',
                  name: 'card.png',
                  uri: null,
                  mimeType: 'image/png',
                  size: inboxAttData.byteLength,
                  sent: 'image',
                  thumb: null,
                  blob: inboxAttHash,
                },
              },
            },
          ],
        },
      },
      {
        pos: 4,
        entry: {
          kind: 'agent',
          id: 'a-inbox',
          markdown: 'Posted to inbox',
          attachments: [
            { kind: 'image', mimeType: 'image/png', data: inboxBytes.toString('base64') },
            { kind: 'image', mimeType: 'image/png', data: asideOnlyBytes.toString('base64') },
          ],
          streaming: false,
        },
      },
    ]

    db.write('s1', {
      head,
      entries: [...turns(1, 0), ...aside],
      blobs: [{ hash: inboxAttHash, mime: 'image/png', data: inboxAttData }],
    })
    db.write('s1', {
      head,
      entries: [],
      cut: 3,
      setAside: aside,
      keepBlobs: [inboxHash, inboxAttHash],
    })
    db.write('s1', {
      head,
      entries: [{ pos: 5, entry: user('u2') }],
      setAside: [],
      keepBlobs: [inboxHash, inboxAttHash],
    })

    expect(db.blob('s1', inboxHash)?.data).toEqual(new Uint8Array(inboxBytes))
    expect(db.blob('s1', inboxAttHash)?.data).toEqual(inboxAttData)
    expect(db.blob('s1', asideOnlyHash)).toBeNull()
    db.close()
  })

  it('reclaims large audio and video blobs when set-aside is cleared and preserves them while retained', () => {
    const file = tempFile()
    const db = open(file)
    const audioBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 32, 0x11)
    const audioHash = createHash('sha256').update(audioBytes).digest('hex')
    const videoBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 32, 0x22)
    const videoHash = createHash('sha256').update(videoBytes).digest('hex')
    const sharedAudioBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 32, 0x33)
    const sharedAudioHash = createHash('sha256').update(sharedAudioBytes).digest('hex')
    const userAudioBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 32, 0x44)
    const userAudioHash = createHash('sha256').update(userAudioBytes).digest('hex')

    const kept: PositionedEntry[] = [
      { pos: 0, entry: user('u0') },
      {
        pos: 1,
        entry: {
          kind: 'agent',
          id: 'a0',
          markdown: 'Shared clip',
          attachments: [
            {
              kind: 'audio',
              mimeType: 'audio/wav',
              data: sharedAudioBytes.toString('base64'),
              size: sharedAudioBytes.byteLength,
              name: 'shared.wav',
            },
          ],
          streaming: false,
        },
      },
      { pos: 2, entry: turnEnd('end0') },
    ]
    const aside: PositionedEntry[] = [
      {
        pos: 3,
        entry: {
          kind: 'user',
          id: 'u1',
          content: [
            { type: 'text', text: 'Listen' },
            {
              type: 'ref',
              ref: {
                kind: 'audio',
                mimeType: 'audio/ogg',
                data: userAudioBytes.toString('base64'),
                size: userAudioBytes.byteLength,
                name: 'voice.ogg',
              },
            },
          ],
        },
      },
      {
        pos: 4,
        entry: {
          ...(tool('t1') as Extract<ThreadEntry, { kind: 'tool' }>),
          content: [
            {
              type: 'ref',
              ref: {
                kind: 'video',
                mimeType: 'video/webm',
                data: videoBytes.toString('base64'),
                size: videoBytes.byteLength,
                name: 'demo.webm',
              },
            },
          ],
        },
      },
      {
        pos: 5,
        entry: {
          kind: 'agent',
          id: 'a1',
          markdown: 'Reply with audio',
          attachments: [
            {
              kind: 'audio',
              mimeType: 'audio/wav',
              data: audioBytes.toString('base64'),
              size: audioBytes.byteLength,
              name: 'reply.wav',
            },
            {
              kind: 'audio',
              mimeType: 'audio/wav',
              data: sharedAudioBytes.toString('base64'),
              size: sharedAudioBytes.byteLength,
              name: 'shared.wav',
            },
          ],
          streaming: false,
        },
      },
      { pos: 6, entry: turnEnd('end1') },
    ]

    db.write('s1', { head, entries: [...kept, ...aside] })
    db.setOutlineTitles('s1', [{ pos: 3, title: 'Voice note' }])

    // Move turn 1 into set_aside.
    db.write('s1', { head, entries: [], cut: 3, setAside: aside })
    expect(db.blob('s1', audioHash)).not.toBeNull()
    expect(db.blob('s1', videoHash)).not.toBeNull()
    expect(db.blob('s1', userAudioHash)).not.toBeNull()

    // Rewriting set_aside with inline audio/video still present (e.g. cutting earlier) keeps blobs.
    db.write('s1', { head, entries: [], cut: 3, setAside: aside })
    expect(db.blob('s1', audioHash)).not.toBeNull()
    expect(db.blob('s1', videoHash)).not.toBeNull()
    expect(db.blob('s1', userAudioHash)).not.toBeNull()
    expect(db.load('s1')!.setAside).toEqual(aside)

    // Clearing set_aside on resend reclaims unreferenced audio/video and user outline title,
    // while keeping audio still referenced in main entries.
    db.write('s1', { head, entries: [{ pos: 7, entry: user('u2') }], setAside: [] })
    expect(db.blob('s1', audioHash)).toBeNull()
    expect(db.blob('s1', videoHash)).toBeNull()
    expect(db.blob('s1', userAudioHash)).toBeNull()
    expect(db.blob('s1', sharedAudioHash)?.data).toEqual(new Uint8Array(sharedAudioBytes))
    db.close()

    const raw = new DatabaseSync(file)
    expect(
      raw.prepare('SELECT COUNT(*) AS n FROM blob_refs WHERE session_id = ?').get('s1'),
    ).toEqual({
      n: 1,
    })
    expect(
      raw.prepare('SELECT COUNT(*) AS n FROM outline_titles WHERE session_id = ?').get('s1'),
    ).toEqual({ n: 0 })
    raw.close()
  })

  it('tells a write that finds no room apart, and keeps what was stored', ({ skip }) => {
    skip(Boolean(process.env.KETTU_TEST_CORE)) // The limit holds for one connection alone.
    const db = open()
    db.write('s1', { head, entries: turns(1, 0) })
    // The pages it has are all it gets, as on a full disk.
    const connection = (db as unknown as { db: DatabaseSync }).db
    const pages = Number(connection.prepare('PRAGMA page_count').get()!.page_count)
    connection.exec(`PRAGMA max_page_count = ${pages}`)
    const long: ThreadEntry = {
      kind: 'agent',
      id: 'a1',
      markdown: randomBytes(750_000).toString('base64'),
      attachments: [],
      streaming: false,
    }
    let failure: unknown = null
    try {
      db.write('s1', { head, entries: [{ pos: 3, entry: long }] })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(ThreadDbError)
    expect((failure as ThreadDbError).code).toBe('full')
    expect(ids(db.page('s1', null)!.entries)).toEqual(['u0', 'a0', 'end0'])
    db.close()
  })

  it('tells whether an agent or user entry holds a text, as written', () => {
    const db = open()
    const shot = 'C:\\Users\\me\\Application Support\\"shot".png'
    const reply: ThreadEntry = {
      kind: 'agent',
      id: 'a',
      markdown: `Saved:\n\n![shot](${shot})`,
      attachments: [{ kind: 'link', uri: 'file:///tmp/linked.png', name: 'linked.png' }],
      streaming: false,
    }
    db.write('s1', {
      head,
      entries: [
        { pos: 0, entry: user('look at ~/a b.png') },
        { pos: 1, entry: reply },
      ],
    })
    db.write('s2', { head, entries: [{ pos: 0, entry: tool('/tmp/x.png') }] })
    expect(db.mentions('s1', shot)).toBe(true)
    expect(db.mentions('s1', '~/a b.png')).toBe(true)
    expect(db.mentions('s1', '/tmp/y.png')).toBe(false)
    // Only the text of a reply or a message, as the live thread looks.
    expect(db.mentions('s1', '/tmp/linked.png')).toBe(false)
    expect(db.mentions('s1', '"kind"')).toBe(false)
    // A tool call's text is not where a reply names its files.
    expect(db.mentions('s2', '/tmp/x.png')).toBe(false)
    expect(db.mentions('missing', shot)).toBe(false)
    db.close()
  })

  it('authorizes exact tool locations and diff paths without leaking tool text or sibling files', () => {
    const db = open()
    const brainImage = '/Users/me/.gemini-agy/brain/conv-1/render.jpg'
    const winImage = 'C:\\Users\\me\\.gemini-agy\\brain\\conv-1\\render.png'
    const diffImage = '/tmp/shots/edited.svg'
    const deletedImage = '/tmp/shots/deleted.png'
    const carriedImage = '/tmp/shots/carried.png'
    const stdoutImage = '/tmp/shots/stdout-only.png'
    const entries: PositionedEntry[] = [
      {
        pos: 0,
        entry: {
          kind: 'tool',
          id: 't-read-posix',
          title: 'Read file',
          toolKind: 'read',
          status: 'completed',
          content: [{ type: 'markdown', markdown: 'Showing binary file of type image/jpeg' }],
          locations: [{ path: brainImage }],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'tool',
          id: 't-read-win',
          title: 'Read file',
          toolKind: 'read',
          status: 'completed',
          content: [],
          locations: [{ path: winImage }],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 2,
        entry: {
          kind: 'tool',
          id: 't-diff',
          title: 'Edit file',
          toolKind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: diffImage, oldText: null, newText: '<svg/>' }],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 3,
        entry: {
          kind: 'tool',
          id: 't-delete',
          title: 'Delete file',
          toolKind: 'delete',
          status: 'completed',
          content: [],
          locations: [{ path: deletedImage }],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 4,
        entry: {
          kind: 'tool',
          id: 't-carried',
          title: 'Read file',
          toolKind: 'read',
          status: 'completed',
          content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'AA' } }],
          locations: [{ path: carriedImage }],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 5,
        entry: {
          kind: 'tool',
          id: 't-exec',
          title: `ls ${stdoutImage}`,
          toolKind: 'execute',
          status: 'completed',
          content: [{ type: 'markdown', markdown: stdoutImage }],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      },
    ]
    db.write('s-tools', { head, entries })

    expect(db.mentions('s-tools', brainImage)).toBe(true)
    expect(db.mentions('s-tools', winImage)).toBe(true)
    expect(db.mentions('s-tools', diffImage)).toBe(true)
    // Exact path only: parent folders, basenames and sibling files stay forbidden.
    expect(db.mentions('s-tools', '/Users/me/.gemini-agy/brain/conv-1/')).toBe(false)
    expect(db.mentions('s-tools', 'render.jpg')).toBe(false)
    expect(db.mentions('s-tools', '/Users/me/.gemini-agy/brain/conv-1/other.jpg')).toBe(false)
    expect(db.mentions('s-tools', deletedImage)).toBe(false)
    expect(db.mentions('s-tools', carriedImage)).toBe(false)
    expect(db.mentions('s-tools', stdoutImage)).toBe(false)
    db.close()
  })

  it('removes threads with their images', () => {
    const file = tempFile()
    const db = open(file)
    const big = Buffer.alloc(INLINE_MEDIA_LIMIT, 1).toString('base64')
    const image: ThreadEntry = {
      kind: 'agent',
      id: 'a',
      markdown: '',
      attachments: [{ kind: 'image', mimeType: 'image/png', data: big }],
      streaming: false,
    }
    db.write('s1', { head, entries: [{ pos: 0, entry: image }] })
    db.write('s2', { head, entries: turns(1, 1) })
    db.remove(['s1', 'missing'])
    expect(db.page('s1', null)).toBeNull()
    expect(db.page('s2', null)).not.toBeNull()
    db.close()
    const raw = new DatabaseSync(file)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM blob_refs').get()!.n).toBe(0)
    expect(raw.prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id = 's1'").get()!.n).toBe(
      0,
    )
    raw.close()
  })

  it('treats a thread with an entry that does not parse as not stored, and says so', () => {
    const file = tempFile()
    const db = open(file)
    db.write('s1', { head, entries: turns(1, 1) })
    db.close()
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE entries SET json = \'{"kind":"tool"}\' WHERE entry_id = \'t0.0\'').run()
    raw.close()
    const again = open(file)
    expect(again.page('s1', null)).toBeNull()
    expect(again.load('s1')).toBeNull()
    expect(logs.some((l) => l.level === 'error' && l.message.includes('s1'))).toBe(true)
    again.close()
  })

  it("reads back Kettu's settings changes and a folder's held servers and hooks", () => {
    const file = tempFile()
    const db = open(file)
    const row = {
      id: 'appearance.color-mode',
      place: 'Appearance › Theme',
      name: 'Color mode',
      from: { value: 'system', text: 'System' },
      to: { value: 'dark', text: 'Dark' },
      section: 'appearance',
      item: null,
      row: 'color-mode',
    } as const
    const own: ThreadEntry[] = [
      {
        kind: 'settings_change',
        id: 'k1',
        items: [row],
        asked: true,
        expiresAt: 1_700_000_000_000,
        outcome: null,
        after: 't0.0',
      },
      {
        kind: 'settings_change',
        id: 'k2',
        items: [{ ...row, warning: 'Opens it up.' }],
        asked: false,
        expiresAt: null,
        outcome: { kind: 'changed' },
        after: 't0.0',
      },
      {
        kind: 'project_mcp',
        id: 'k3',
        servers: [{ name: 'db', target: 'npx db-mcp' }],
        decision: 'use',
        after: null,
      },
      {
        kind: 'project_hooks',
        id: 'k4',
        hooks: [{ event: 'PreToolUse', target: './check.sh' }],
        decision: null,
        after: null,
      },
    ]
    const entries = [
      ...turns(1, 1),
      ...own.map((entry, i) => ({ pos: 4 + i, entry })),
    ] satisfies PositionedEntry[]
    db.write('s1', { head, entries })
    db.close()

    const again = open(file)
    expect(again.page('s1', null)!.entries.slice(4)).toEqual(own)
    expect(again.load('s1')!.entries.map(({ entry }) => entry)).toEqual(
      entries.map(({ entry }) => entry),
    )
    expect(logs.filter((l) => l.level === 'error')).toEqual([])
    again.close()
  })

  it('moves a damaged file aside and starts empty', () => {
    const file = tempFile()
    open(file).close()
    writeFileSync(file, 'this is not a database, only text long enough to look like one'.repeat(80))
    const db = open(file)
    expect(db.status).toBe('recovered')
    expect(db.page('s1', null)).toBeNull()
    db.write('s1', { head, entries: turns(1, 0) })
    expect(db.page('s1', null)!.entries).toHaveLength(3)
    db.close()
    const files = readdirSync(path.dirname(file))
    expect(files).toContain('threads.db.corrupt-1970-01-01T00-00-00-000Z')
    expect(logs.some((l) => l.level === 'error' && l.message.includes('damaged'))).toBe(true)
  })

  it('leaves a database from a newer app alone', () => {
    const file = tempFile()
    open(file).close()
    const raw = new DatabaseSync(file)
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    raw.close()
    const db = open(file)
    expect(db.status).toBe('newer')
    db.write('s1', { head, entries: turns(1, 0) })
    expect(db.page('s1', null)).toBeNull()
    db.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('SELECT COUNT(*) AS n FROM threads').get()!.n).toBe(0)
    check.close()
  })
})

describe("the thread database's artifacts", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
  const ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'

  function withContent(file = tempFile()): { db: ThreadDb; content: string } {
    const content = path.join(path.dirname(file), 'content')
    const db = ThreadDb.open(
      file,
      (level, message) => logs.push({ level, message }),
      () => 0,
      content,
    )
    return { db, content }
  }

  function create(db: ThreadDb, files: Record<string, string>): void {
    db.createArtifact({
      id: ID,
      project: '/p',
      sessionId: 's1',
      title: 'Report',
      files: Object.entries(files).map(([path, text]) => ({ path, data: bytes(text) })),
      pages: 0,
      note: null,
      at: 1,
    })
  }

  const pathsOf = (db: ThreadDb, version: number | null = null): Record<string, string> =>
    Object.fromEntries(
      db.getArtifact({ id: ID, version, project: null }).files.map((f) => [f.path, f.hash]),
    )

  it('keeps a version as its paths, each naming the content file of its bytes', () => {
    const { db, content } = withContent()
    create(db, { 'index.html': '<p>hi</p>', 'styles/app.css': 'p{}' })
    const { version, files } = db.getArtifact({ id: ID, version: null, project: null })
    expect(files.map((f) => f.path)).toEqual(['index.html', 'styles/app.css'])
    expect(version.size).toBe(9 + 3)
    for (const f of files) {
      expect(f.hash).toBe(contentHash(bytes(f.path === 'index.html' ? '<p>hi</p>' : 'p{}')))
      expect(readFileSync(contentPath(content, f.hash), 'utf8')).toBe(
        f.path === 'index.html' ? '<p>hi</p>' : 'p{}',
      )
    }
    db.close()
  })

  it('writes a version from the latest, keeping the files it does not change', () => {
    const { db } = withContent()
    create(db, { 'index.html': 'a', 'app.js': 'b', 'old.css': 'c' })
    const before = pathsOf(db)
    db.writeArtifact({
      id: ID,
      project: '/p',
      baseVersion: 1,
      changes: [
        { path: 'app.js', data: bytes('b2') },
        { path: 'old.css', data: null },
        { path: 'img/logo.svg', data: bytes('<svg/>') },
      ],
      pages: 0,
      author: 's1',
      note: null,
      at: 2,
    })
    const after = pathsOf(db)
    expect(Object.keys(after)).toEqual(['app.js', 'img/logo.svg', 'index.html'])
    expect(after['index.html']).toBe(before['index.html'])
    expect(after['app.js']).toBe(contentHash(bytes('b2')))
    expect(pathsOf(db, 1)).toEqual(before)
    expect(() =>
      db.writeArtifact({
        id: ID,
        project: '/p',
        baseVersion: 1,
        changes: [{ path: 'app.js', data: bytes('b3') }],
        pages: 0,
        author: 's1',
        note: null,
        at: 3,
      }),
    ).toThrow(ThreadDbError)
    expect(db.getArtifact({ id: ID, version: null, project: null }).artifact.head).toBe(2)
    db.close()
  })

  it('lands a write from an older version on the latest when no file it writes changed since', () => {
    const { db } = withContent()
    create(db, { 'canvas.json': '{}', 'pages/a.html': 'a', 'pages/b.html': 'b' })
    const write = (base: number, path: string, text: string, at: number) =>
      db.writeArtifact({
        id: ID,
        project: '/p',
        baseVersion: base,
        changes: [{ path, data: bytes(text) }],
        pages: 2,
        author: 's1',
        note: null,
        at,
      })
    // Two sessions read version 1; each changes its own page.
    expect(write(1, 'pages/a.html', 'a2', 2).version).toBe(2)
    expect(write(1, 'pages/b.html', 'b2', 3).version).toBe(3)
    expect(pathsOf(db)).toMatchObject({
      'pages/a.html': contentHash(bytes('a2')),
      'pages/b.html': contentHash(bytes('b2')),
    })
    // A third, also from version 1, writes a page the first changed: refused, naming the file.
    let refused: unknown
    try {
      write(1, 'pages/a.html', 'a3', 4)
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(ThreadDbError)
    expect((refused as ThreadDbError).data).toEqual({
      version: 3,
      deleted: false,
      changed: ['pages/a.html'],
    })
    expect(() => write(4, 'pages/a.html', 'x', 5)).toThrow(ThreadDbError)
    expect(db.getArtifact({ id: ID, version: null, project: null }).artifact.head).toBe(3)
    db.close()
  })

  it('keeps the latest page count when a write leaves the entry alone', () => {
    const { db } = withContent()
    create(db, { 'canvas.json': '{}', 'pages/a.html': 'a' })
    db.writeArtifact({
      id: ID,
      project: '/p',
      baseVersion: 1,
      changes: [{ path: 'canvas.json', data: bytes('{ }') }],
      pages: 5,
      author: null,
      note: null,
      at: 2,
    })
    db.writeArtifact({
      id: ID,
      project: '/p',
      baseVersion: 1,
      changes: [{ path: 'pages/a.html', data: bytes('a2') }],
      pages: 1,
      author: 's1',
      note: null,
      at: 3,
    })
    expect(db.getArtifact({ id: ID, version: null, project: null }).version.pages).toBe(5)
    db.close()
  })

  it('lists whether the latest version is a canvas document', () => {
    const { db } = withContent()
    create(db, { 'index.html': '<p>one</p>' })
    const listed = () => db.listArtifacts({ project: null, deleted: false })[0]!.canvas
    expect(listed()).toBe(false)
    db.writeArtifact({
      id: ID,
      project: '/p',
      baseVersion: 1,
      changes: [
        { path: 'index.html', data: null },
        { path: 'canvas.json', data: bytes('{}') },
        { path: 'a.html', data: bytes('a') },
      ],
      pages: 1,
      author: null,
      note: null,
      at: 2,
    })
    expect(listed()).toBe(true)
    db.close()
  })

  it('restores from an older base only when the files it brings back did not change since', () => {
    const { db } = withContent()
    create(db, { 'canvas.json': '{}', 'pages/a.html': 'a', 'pages/b.html': 'b' })
    const write = (base: number, path: string, text: string) =>
      db.writeArtifact({
        id: ID,
        project: '/p',
        baseVersion: base,
        changes: [{ path, data: bytes(text) }],
        pages: 2,
        author: 's1',
        note: null,
        at: 2,
      })
    write(1, 'pages/a.html', 'a2') // version 2
    write(2, 'pages/b.html', 'b2') // version 3
    // Restoring version 2 brings back b; from base 2 that file changed since: refused.
    expect(() =>
      db.restoreArtifact({
        id: ID,
        project: '/p',
        version: 2,
        baseVersion: 2,
        author: null,
        note: null,
        at: 4,
      }),
    ).toThrow(ThreadDbError)
    expect(
      db.restoreArtifact({
        id: ID,
        project: '/p',
        version: 2,
        baseVersion: 3,
        author: null,
        note: null,
        at: 4,
      }).version,
    ).toBe(4)
    db.close()
  })

  it('refuses a version without its entry page, and records nothing of it', () => {
    const { db } = withContent()
    create(db, { 'index.html': 'a' })
    expect(() =>
      db.writeArtifact({
        id: ID,
        project: '/p',
        baseVersion: 1,
        changes: [{ path: 'index.html', data: null }],
        pages: 0,
        author: 's1',
        note: null,
        at: 2,
      }),
    ).toThrow(/index\.html/)
    expect(db.getArtifact({ id: ID, version: null, project: null }).artifact.head).toBe(1)
    db.close()
  })

  it('restores a version with all its files', () => {
    const { db } = withContent()
    create(db, { 'index.html': 'a', 'app.js': 'b' })
    db.writeArtifact({
      id: ID,
      project: null,
      baseVersion: 1,
      changes: [{ path: 'app.js', data: null }],
      pages: 0,
      author: null,
      note: null,
      at: 2,
    })
    db.restoreArtifact({
      id: ID,
      project: null,
      version: 1,
      baseVersion: 2,
      author: null,
      note: null,
      at: 3,
    })
    expect(pathsOf(db, 3)).toEqual(pathsOf(db, 1))
    expect(db.getArtifact({ id: ID, version: 3, project: null }).version.size).toBe(2)
    db.close()
  })

  it('removes only the content files no version names when it erases and purges', () => {
    const { db, content } = withContent()
    create(db, { 'index.html': 'shared', 'only.css': 'mine' })
    db.createArtifact({
      id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4',
      project: '/p',
      sessionId: 's1',
      title: 'Other',
      files: [{ path: 'index.html', data: bytes('shared') }],
      pages: 0,
      note: null,
      at: 1,
    })
    const stray = contentPath(content, contentHash(bytes('stray')))
    mkdirSync(path.dirname(stray), { recursive: true })
    writeFileSync(stray, 'stray')
    db.deleteArtifact({ id: ID, project: null, at: 2 })
    db.eraseArtifact(ID)
    expect(existsSync(contentPath(content, contentHash(bytes('shared'))))).toBe(true)
    expect(existsSync(contentPath(content, contentHash(bytes('mine'))))).toBe(false)
    expect(existsSync(stray)).toBe(true)
    expect(db.purgeArtifacts(0)).toEqual({ artifacts: 0, files: 1 })
    expect(existsSync(stray)).toBe(false)
    expect(existsSync(contentPath(content, contentHash(bytes('shared'))))).toBe(true)
    db.close()
  })

  it('records the type and format of each version of a typed artifact', () => {
    const { db } = withContent()
    db.createArtifact({
      id: ID,
      project: '/p',
      sessionId: 's1',
      title: 'Doc',
      files: [{ path: 'document.md', data: bytes('# A') }],
      pages: 1,
      note: null,
      at: 1,
      type: { name: 'document', format: 1 },
    })
    expect(db.getArtifact({ id: ID, version: null, project: null }).type).toEqual({
      name: 'document',
      format: 1,
    })
    expect(db.listArtifacts({ project: null, deleted: false })[0]!.type).toBe('document')
    db.writeArtifact({
      id: ID,
      project: null,
      baseVersion: 1,
      changes: [{ path: 'document.md', data: bytes('# B') }],
      pages: 1,
      author: null,
      note: null,
      at: 2,
      type: { name: 'document', format: 2 },
    })
    expect(db.getArtifact({ id: ID, version: 2, project: null }).type).toEqual({
      name: 'document',
      format: 2,
    })
    db.restoreArtifact({
      id: ID,
      project: null,
      version: 1,
      baseVersion: 2,
      author: null,
      note: null,
      at: 3,
    })
    expect(db.getArtifact({ id: ID, version: 3, project: null }).type).toEqual({
      name: 'document',
      format: 1,
    })
    db.close()
  })

  it('lists the rest beside a type it does not know, and never writes over that one', () => {
    const file = tempFile()
    const { db } = withContent(file)
    const other = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
    create(db, { 'index.html': 'plain' })
    db.createArtifact({
      id: other,
      project: '/p',
      sessionId: 's1',
      title: 'Later',
      files: [{ path: 'document.md', data: bytes('# A') }],
      pages: 1,
      note: null,
      at: 1,
      type: { name: 'document', format: 1 },
    })
    const raw = new DatabaseSync(file)
    const kinds = () => raw.prepare('SELECT n, type FROM artifact_types ORDER BY n').all()
    raw.exec("UPDATE artifact_types SET type = 'hologram'")
    expect(db.listArtifacts({ project: null, deleted: false }).map(({ id }) => id)).toEqual([ID])
    expect(db.listArtifacts({ project: '/p' }).map(({ id }) => id)).toEqual([ID])
    expect(() => db.getArtifact({ id: other, version: null, project: null })).toThrow('hologram')
    for (const type of [undefined, { name: 'document', format: 1 } as const]) {
      expect(() =>
        db.writeArtifact({
          id: other,
          project: null,
          baseVersion: 1,
          changes: [{ path: 'index.html', data: bytes('taken for a page') }],
          pages: 0,
          author: null,
          note: null,
          at: 2,
          type,
        }),
      ).toThrow('hologram')
    }
    expect(kinds()).toEqual([{ n: 1, type: 'hologram' }])
    raw.close()
    db.close()
  })

  it('keeps an artifact of the type it was made from, or of none', () => {
    const { db } = withContent()
    db.createArtifact({
      id: ID,
      project: '/p',
      sessionId: 's1',
      title: 'Deck',
      files: [{ path: 'slides.json', data: bytes('{}') }],
      pages: 1,
      note: null,
      at: 1,
      type: { name: 'slides', format: 1 },
    })
    const write = (type: { name: 'document' | 'slides'; format: number } | null) =>
      db.writeArtifact({
        id: ID,
        project: null,
        baseVersion: 1,
        changes: [{ path: 'slides.json', data: bytes('{"a":1}') }],
        pages: 1,
        author: null,
        note: null,
        at: 2,
        type,
      })
    expect(() => write(null)).toThrow(/is a slides, not plain/)
    expect(() => write({ name: 'document', format: 1 })).toThrow(/is a slides, not a document/)
    expect(db.getArtifact({ id: ID, version: null, project: null }).artifact.head).toBe(1)
    const plain = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
    db.createArtifact({
      id: plain,
      project: '/p',
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: bytes('<p>') }],
      pages: 0,
      note: null,
      at: 1,
    })
    expect(db.getArtifact({ id: plain, version: null, project: null }).type).toBeNull()
    expect(() =>
      db.writeArtifact({
        id: plain,
        project: null,
        baseVersion: 1,
        changes: [{ path: 'index.html', data: bytes('<p>2') }],
        pages: 0,
        author: null,
        note: null,
        at: 2,
        type: { name: 'document', format: 1 },
      }),
    ).toThrow(/is plain, not a document/)
    db.close()
  })

  it('keeps the artifacts of a database before types as plain ones', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(5)} PRAGMA user_version = 5; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 1, 1)',
      )
      .run(ID, '/p', 'Old', 's1')
    raw
      .prepare(
        "INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at) VALUES (?, 1, 3, 0, 's1', NULL, 1)",
      )
      .run(ID)
    raw
      .prepare(
        "INSERT INTO artifact_files (artifact_id, n, path, hash, size) VALUES (?, 1, 'index.html', ?, 3)",
      )
      .run(ID, contentHash(bytes('<p>')))
    raw.close()
    const { db } = withContent(file)
    expect(db.status).toBe('ok')
    expect(db.getArtifact({ id: ID, version: 1, project: null }).type).toBeNull()
    expect(db.listArtifacts({ project: null, deleted: false })[0]!.type).toBeNull()
    db.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE name = 'artifact_types'").get(),
    ).toBeDefined()
    check.close()
  })

  it('makes each version of a database before files an index.html of its one file', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const content = path.join(path.dirname(file), 'content')
    const pages = ['<h1>v1</h1>', '<h1>v2</h1>']
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(4)} PRAGMA user_version = 4; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 2, ?, 1, 2)',
      )
      .run(ID, '/p', 'Old', 's1')
    pages.forEach((html, i) => {
      const hash = contentHash(bytes(html))
      raw
        .prepare(
          'INSERT INTO artifact_versions (artifact_id, n, hash, size, pages, author, note, created_at) VALUES (?, ?, ?, ?, 0, ?, NULL, ?)',
        )
        .run(ID, i + 1, hash, html.length, 's1', i + 1)
      mkdirSync(path.dirname(contentPath(content, hash)), { recursive: true })
      writeFileSync(contentPath(content, hash), html)
    })
    raw.close()
    const { db } = withContent(file)
    expect(db.status).toBe('ok')
    for (const [i, html] of pages.entries()) {
      const found = db.getArtifact({ id: ID, version: i + 1, project: null })
      expect(found.files).toEqual([
        { path: 'index.html', hash: contentHash(bytes(html)), size: html.length },
      ])
      expect(found.version.size).toBe(html.length)
    }
    expect(db.purgeArtifacts(0).files).toBe(0)
    for (const html of pages) {
      expect(readFileSync(contentPath(content, contentHash(bytes(html))), 'utf8')).toBe(html)
    }
    db.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    const columns = check.prepare('PRAGMA table_info(artifact_versions)').all()
    expect(columns.map((c) => c.name)).not.toContain('hash')
    check.close()
  })

  const write = (db: ThreadDb, base: number, author: string | null): number =>
    db.writeArtifact({
      id: ID,
      project: null,
      baseVersion: base,
      changes: [{ path: 'index.html', data: bytes(`v${base + 1}`) }],
      pages: 0,
      author,
      note: null,
      at: base + 1,
    }).version
  const seenOf = (db: ThreadDb): number | null | undefined => {
    const listed = db.listArtifacts({ project: null, deleted: false }).find((a) => a.id === ID)
    expect(listed?.seen).toBe(
      db.getArtifact({ id: ID, version: null, project: null }).artifact.seen,
    )
    return listed?.seen
  }

  it("keeps the owner's seen version apart from the versions, moving only forward to the latest", () => {
    const { db } = withContent()
    create(db, { 'index.html': 'v1' })
    // An agent's artifact waits for the owner to open it.
    expect(seenOf(db)).toBeNull()
    write(db, 1, 's1')
    write(db, 2, 's1')
    expect(db.seeArtifact({ id: ID, version: 2 })).toEqual({ seen: 2, changed: true })
    expect(seenOf(db)).toBe(2)
    // An older version open in a viewer moves nothing back.
    expect(db.seeArtifact({ id: ID, version: 1 })).toEqual({ seen: 2, changed: false })
    // Never past the latest, whatever a client says.
    expect(db.seeArtifact({ id: ID, version: 99 })).toEqual({ seen: 3, changed: true })
    expect(db.seeArtifact({ id: ID, version: 3 })).toEqual({ seen: 3, changed: false })
    // An agent's new version is unseen; the user's own is seen.
    write(db, 3, 's1')
    expect(seenOf(db)).toBe(3)
    write(db, 4, null)
    expect(seenOf(db)).toBe(5)
    // Seeing writes no version.
    expect(db.artifactVersions({ id: ID, project: null })).toHaveLength(5)
    db.close()
  })

  it('counts an import as seen, and reaches no artifact that does not exist', () => {
    const { db } = withContent()
    db.createArtifact({
      id: ID,
      project: '/p',
      sessionId: '',
      title: 'Imported',
      files: [{ path: 'index.html', data: bytes('x') }],
      pages: 0,
      note: null,
      at: 1,
    })
    expect(seenOf(db)).toBe(1)
    expect(() => db.seeArtifact({ id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4', version: 1 })).toThrow(
      ThreadDbError,
    )
    db.close()
  })

  it('counts every artifact of a database before the seen record as seen at its latest', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(11)} PRAGMA user_version = 11; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 2, ?, 1, 2)',
      )
      .run(ID, '/p', 'Old', 's1')
    for (const n of [1, 2]) {
      raw
        .prepare(
          "INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at) VALUES (?, ?, 1, 0, 's1', NULL, ?)",
        )
        .run(ID, n, n)
      raw
        .prepare(
          "INSERT INTO artifact_files (artifact_id, n, path, hash, size) VALUES (?, ?, 'index.html', ?, 1)",
        )
        .run(ID, n, contentHash(bytes(`v${n}`)))
    }
    raw.close()
    const { db } = withContent(file)
    expect(db.status).toBe('ok')
    expect(seenOf(db)).toBe(2)
    db.close()
  })
})

describe("the thread database's comments", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
  const ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
  const T1 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
  const T2 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
  const owner = { person: 'owner', session: null }
  const agent = { person: 'owner', session: 's1' }
  const anchor = {
    version: 1,
    path: 'index.html',
    page: { number: 1, name: 'General' },
    offset: 20,
    tag: 'button',
    text: 'Save changes',
    missing: false,
  }

  function withArtifact(file = tempFile()): ThreadDb {
    const db = ThreadDb.open(
      file,
      (level, message) => logs.push({ level, message }),
      () => 0,
      path.join(path.dirname(file), 'content'),
    )
    db.createArtifact({
      id: ID,
      project: '/p',
      sessionId: 's1',
      title: 'Settings',
      files: [{ path: 'index.html', data: bytes('<button>Save changes</button>') }],
      pages: 0,
      note: null,
      at: 1,
    })
    return db
  }

  const add = (db: ThreadDb, threadId = T1, project: string | null = null) =>
    db.addThread({
      id: ID,
      project,
      threadId,
      anchor,
      author: owner,
      body: 'Make it orange',
      at: 5,
    })

  it('keeps threads apart from versions, with their author, anchor and replies', () => {
    const db = withArtifact()
    add(db)
    db.replyThread({
      id: ID,
      project: '/p',
      threadId: T1,
      author: agent,
      body: 'Done in v2',
      at: 6,
    })
    db.writeArtifact({
      id: ID,
      project: null,
      baseVersion: 1,
      changes: [{ path: 'index.html', data: bytes('<p>x</p>') }],
      pages: 0,
      author: 's1',
      note: null,
      at: 7,
    })
    const [thread] = db.artifactThreads({ id: ID, project: null })
    expect(thread).toEqual({
      id: T1,
      anchor,
      comments: [
        { n: 0, author: owner, createdAt: 5, sentAt: null, body: 'Make it orange' },
        { n: 1, author: agent, createdAt: 6, sentAt: null, body: 'Done in v2' },
      ],
      resolvedAt: null,
      sentAt: null,
      sentTo: null,
    })
    db.close()
  })

  it('marks threads sent until the user writes in them again, and resolves them', () => {
    const db = withArtifact()
    add(db)
    add(db, T2)
    db.markThreadsSent({ id: ID, threadIds: [T1, T2], sessionId: 's2', at: 8 })
    db.replyThread({ id: ID, project: '/p', threadId: T2, author: agent, body: 'On it', at: 9 })
    db.replyThread({ id: ID, project: null, threadId: T1, author: owner, body: 'Also bold', at: 9 })
    const sent = db.artifactThreads({ id: ID, project: null }).map((t) => [t.id, t.sentTo])
    expect(sent).toEqual([
      [T1, null],
      [T2, 's2'],
    ])
    const resolved = db.resolveThread({
      id: ID,
      project: '/p',
      threadId: T2,
      resolved: true,
      at: 10,
    })
    expect(resolved).toMatchObject({
      resolvedAt: 10,
      sentAt: 8,
      sentTo: 's2',
    })
    expect(isPending(resolved)).toBe(false)
    const reopened = db.resolveThread({
      id: ID,
      project: null,
      threadId: T2,
      resolved: false,
      at: 11,
    })
    expect(reopened).toMatchObject({
      resolvedAt: null,
      sentAt: null,
      sentTo: null,
    })
    expect(isPending(reopened)).toBe(true)
    expect(db.artifactThreads({ id: ID, project: null }).find((t) => t.id === T2)).toMatchObject({
      resolvedAt: null,
      sentAt: null,
      sentTo: null,
    })
    db.close()
  })

  it('keeps sentAt and sentTo on resolve and clears both when reopening', () => {
    const db = withArtifact()
    add(db)
    db.markThreadsSent({ id: ID, threadIds: [T1], sessionId: 's2', at: 8 })

    const resolved = db.resolveThread({
      id: ID,
      project: '/p',
      threadId: T1,
      resolved: true,
      at: 10,
    })
    expect(resolved).toMatchObject({ resolvedAt: 10, sentAt: 8, sentTo: 's2' })
    expect(isPending(resolved)).toBe(false)

    const reopened = db.resolveThread({
      id: ID,
      project: null,
      threadId: T1,
      resolved: false,
      at: 11,
    })
    expect(reopened).toMatchObject({ resolvedAt: null, sentAt: null, sentTo: null })
    expect(isPending(reopened)).toBe(true)

    db.markThreadsSent({ id: ID, threadIds: [T1], sessionId: 's3', at: 12 })
    const resolvedAgain = db.resolveThread({
      id: ID,
      project: '/p',
      threadId: T1,
      resolved: true,
      at: 13,
    })
    expect(resolvedAgain).toMatchObject({ resolvedAt: 13, sentAt: 12, sentTo: 's3' })
    db.close()
  })

  it('marks only snapshotted comments sent and keeps concurrent newer replies pending', () => {
    const db = withArtifact()
    add(db, T1)
    add(db, T2)
    // Reply B arrives in T1 after A (n=0, createdAt=5) was snapshotted, before markSent executes.
    db.replyThread({ id: ID, project: null, threadId: T1, author: owner, body: 'Reply B', at: 6 })
    // An agent reply in T2 should stay untouched (sentAt: null) and not keep T2 pending.
    db.replyThread({
      id: ID,
      project: '/p',
      threadId: T2,
      author: agent,
      body: 'Agent note',
      at: 6,
    })

    db.markThreadsSent({
      id: ID,
      threadIds: [T1, T2],
      sessionId: 's2',
      at: 8,
      sentComments: [
        { threadId: T1, comments: [{ n: 0, createdAt: 5 }] },
        { threadId: T2, comments: [{ n: 0, createdAt: 5 }] },
      ],
    })

    const threads = db.artifactThreads({ id: ID, project: null })
    const t1 = threads.find((t) => t.id === T1)!
    const t2 = threads.find((t) => t.id === T2)!

    // Only A is marked sent; concurrent reply B remains unsent and T1 stays pending.
    expect(isPending(t1)).toBe(true)
    expect(t1.sentAt).toBeNull()
    expect(t1.sentTo).toBeNull()
    expect(t1.comments.map((c) => [c.n, c.body, c.sentAt])).toEqual([
      [0, 'Make it orange', 8],
      [1, 'Reply B', null],
    ])

    // T2 had no concurrent user reply, so T2 is fully marked sent while the agent reply keeps sentAt: null.
    expect(isPending(t2)).toBe(false)
    expect(t2.sentAt).toBe(8)
    expect(t2.sentTo).toBe('s2')
    expect(t2.comments.map((c) => [c.n, c.author.session, c.sentAt])).toEqual([
      [0, null, 8],
      [1, 's1', null],
    ])

    // Sending B next marks B sent and settles T1 as sent.
    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 10,
      sentComments: [{ threadId: T1, comments: [{ n: 1, createdAt: 6 }] }],
    })
    const t1Final = db.artifactThreads({ id: ID, project: null }).find((t) => t.id === T1)!
    expect(isPending(t1Final)).toBe(false)
    expect(t1Final.sentAt).toBe(10)
    expect(t1Final.sentTo).toBe('s2')
    expect(t1Final.comments.map((c) => [c.n, c.sentAt])).toEqual([
      [0, 8],
      [1, 10],
    ])
    db.close()
  })

  it('guards scoped markSent against delete-and-reinsert at the same n and reopened concurrent replies', () => {
    const db = withArtifact()
    add(db, T1)
    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 8,
      sentComments: [{ threadId: T1, comments: [{ n: 0, createdAt: 5 }] }],
    })
    db.replyThread({ id: ID, project: null, threadId: T1, author: owner, body: 'Draft A', at: 10 })
    // User deletes Draft A (n=1, createdAt=10) and writes Draft B, which reuses n=1 with createdAt=20.
    db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 1 })
    db.replyThread({ id: ID, project: null, threadId: T1, author: owner, body: 'Draft B', at: 20 })

    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 25,
      sentComments: [{ threadId: T1, comments: [{ n: 1, createdAt: 10 }] }],
    })
    const afterReinsert = db.artifactThreads({ id: ID, project: null })[0]!
    expect(isPending(afterReinsert)).toBe(true)
    expect(afterReinsert.comments.find((c) => c.n === 1)?.sentAt).toBeNull()

    // Mark Draft B sent, resolve, reopen, then add a concurrent reply while a resend (comments: []) is in flight.
    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 26,
      sentComments: [{ threadId: T1, comments: [{ n: 1, createdAt: 20 }] }],
    })
    db.resolveThread({ id: ID, project: '/p', threadId: T1, resolved: true, at: 27 })
    db.resolveThread({ id: ID, project: null, threadId: T1, resolved: false, at: 28 })
    db.replyThread({
      id: ID,
      project: null,
      threadId: T1,
      author: owner,
      body: 'After reopen',
      at: 29,
    })
    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 30,
      sentComments: [{ threadId: T1, comments: [] }],
    })
    const afterReopenReply = db.artifactThreads({ id: ID, project: null })[0]!
    expect(isPending(afterReopenReply)).toBe(true)
    expect(afterReopenReply.comments.find((c) => c.n === 2)?.sentAt).toBeNull()

    // Deleting the concurrent reply and marking empty comments on a reopened thread settles it.
    db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 2 })
    db.resolveThread({ id: ID, project: '/p', threadId: T1, resolved: true, at: 31 })
    db.resolveThread({ id: ID, project: null, threadId: T1, resolved: false, at: 32 })
    db.markThreadsSent({
      id: ID,
      threadIds: [T1],
      sessionId: 's2',
      at: 33,
      sentComments: [{ threadId: T1, comments: [] }],
    })
    const settledReopened = db.artifactThreads({ id: ID, project: null })[0]!
    expect(isPending(settledReopened)).toBe(false)
    expect(settledReopened.sentAt).toBe(33)
    db.close()
  })

  it("reaches no thread of another project's artifact, or one that does not exist", () => {
    const db = withArtifact()
    add(db)
    expect(() => db.artifactThreads({ id: ID, project: '/q' })).toThrow(ThreadDbError)
    expect(() => add(db, T2, '/q')).toThrow(ThreadDbError)
    expect(() =>
      db.replyThread({ id: ID, project: null, threadId: T2, author: owner, body: 'x', at: 1 }),
    ).toThrow(/no thread/)
    db.close()
  })

  it('keeps threads in Recently deleted, writes none there, and erases them with it', () => {
    const db = withArtifact()
    add(db)
    db.deleteArtifact({ id: ID, project: null, at: 2 })
    expect(db.artifactThreads({ id: ID, project: null })).toHaveLength(1)
    expect(() => add(db, T2)).toThrow(ThreadDbError)
    db.eraseArtifact(ID)
    const raw = (db as unknown as { db: DatabaseSync }).db
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_threads').get()!.n).toBe(0)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_comments').get()!.n).toBe(0)
    db.close()
  })

  it('purges the threads of an artifact gone from Recently deleted', () => {
    const db = withArtifact()
    add(db)
    db.deleteArtifact({ id: ID, project: null, at: 2 })
    db.purgeArtifacts(3)
    const raw = (db as unknown as { db: DatabaseSync }).db
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_comments').get()!.n).toBe(0)
    db.close()
  })

  it('moves an anchor to where a later version has its element', () => {
    const db = withArtifact()
    add(db)
    const moved = { ...anchor, version: 2, offset: 42 }
    db.reanchorThreads({ id: ID, anchors: [{ threadId: T1, anchor: moved }] })
    expect(db.artifactThreads({ id: ID, project: null })[0]!.anchor).toEqual(moved)
    db.close()
  })

  it('deletes a thread and cascades its comments while leaving sibling threads intact', () => {
    const db = withArtifact()
    add(db, T1)
    add(db, T2)
    db.replyThread({
      id: ID,
      project: '/p',
      threadId: T1,
      author: agent,
      body: 'Reply on T1',
      at: 6,
    })
    db.replyThread({
      id: ID,
      project: null,
      threadId: T2,
      author: owner,
      body: 'Follow-up on T2',
      at: 7,
    })

    db.deleteThread({ id: ID, project: null, threadId: T1 })

    const remaining = db.artifactThreads({ id: ID, project: null })
    expect(remaining.map((t) => t.id)).toEqual([T2])
    expect(remaining[0]?.comments).toHaveLength(2)

    const raw = (db as unknown as { db: DatabaseSync }).db
    expect(
      raw
        .prepare(
          'SELECT COUNT(*) AS n FROM artifact_comments WHERE artifact_id = ? AND thread_id = ?',
        )
        .get(ID, T1)!.n,
    ).toBe(0)
    expect(
      raw
        .prepare(
          'SELECT COUNT(*) AS n FROM artifact_comments WHERE artifact_id = ? AND thread_id = ?',
        )
        .get(ID, T2)!.n,
    ).toBe(2)

    // Deleting a missing thread, another project's thread, or one in Recently deleted fails cleanly.
    expect(() => db.deleteThread({ id: ID, project: null, threadId: T1 })).toThrow(/no thread/)
    expect(() => db.deleteThread({ id: ID, project: '/q', threadId: T2 })).toThrow(ThreadDbError)
    db.deleteArtifact({ id: ID, project: null, at: 8 })
    expect(() => db.deleteThread({ id: ID, project: null, threadId: T2 })).toThrow(ThreadDbError)
    db.close()
  })

  it('adds the comment tables to a database of version 5, keeping its artifacts', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(5)} PRAGMA user_version = 5; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 1, 1)',
      )
      .run(ID, '/p', 'Old', 's1')
    raw
      .prepare(
        'INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at) VALUES (?, 1, 1, 0, NULL, NULL, 1)',
      )
      .run(ID)
    raw.close()
    const db = ThreadDb.open(
      file,
      () => {},
      () => 0,
      path.join(path.dirname(file), 'content'),
    )
    expect(db.artifactThreads({ id: ID, project: null })).toEqual([])
    add(db)
    expect(db.artifactThreads({ id: ID, project: null })).toHaveLength(1)
    db.close()
  })

  it('tracks per-message sentAt, deletes individual unsent replies, and restores sent state when none remain', () => {
    const db = withArtifact()
    add(db, T1)
    db.markThreadsSent({ id: ID, threadIds: [T1], sessionId: 's2', at: 8 })
    db.replyThread({ id: ID, project: '/p', threadId: T1, author: agent, body: 'Done', at: 9 })
    db.replyThread({
      id: ID,
      project: null,
      threadId: T1,
      author: owner,
      body: 'Follow-up 1',
      at: 10,
    })
    db.replyThread({
      id: ID,
      project: null,
      threadId: T1,
      author: owner,
      body: 'Follow-up 2',
      at: 11,
    })

    const beforeDelete = db.artifactThreads({ id: ID, project: null })[0]!
    expect(isPending(beforeDelete)).toBe(true)
    expect(beforeDelete.comments).toEqual([
      { n: 0, author: owner, createdAt: 5, sentAt: 8, body: 'Make it orange' },
      { n: 1, author: agent, createdAt: 9, sentAt: null, body: 'Done' },
      { n: 2, author: owner, createdAt: 10, sentAt: null, body: 'Follow-up 1' },
      { n: 3, author: owner, createdAt: 11, sentAt: null, body: 'Follow-up 2' },
    ])

    // Deleting the first unsent follow-up keeps the second unsent follow-up and pending thread state.
    const afterFirst = db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 2 })
    expect(afterFirst).not.toBeNull()
    expect(isPending(afterFirst!)).toBe(true)
    expect(afterFirst!.comments.map((c) => [c.n, c.body, c.sentAt])).toEqual([
      [0, 'Make it orange', 8],
      [1, 'Done', null],
      [3, 'Follow-up 2', null],
    ])

    // Adding another follow-up after deleting a middle row uses a strictly greater `n` without colliding.
    const withThird = db.replyThread({
      id: ID,
      project: null,
      threadId: T1,
      author: owner,
      body: 'Follow-up 3',
      at: 12,
    })
    expect(withThird.comments.map((c) => c.n)).toEqual([0, 1, 3, 4])

    // Deleting all remaining unsent follow-ups restores thread sentAt/sentTo so it is no longer pending.
    db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 3 })
    const restored = db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 4 })
    expect(restored).toMatchObject({
      id: T1,
      resolvedAt: null,
      sentAt: 8,
      sentTo: 's2',
    })
    expect(isPending(restored!)).toBe(false)
    expect(restored!.comments.map((c) => c.n)).toEqual([0, 1])

    // Rejects deleting already-sent user comments, agent replies, and missing comment indices.
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 0 })).toThrow(
      ThreadDbError,
    )
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 1 })).toThrow(
      ThreadDbError,
    )
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 99 })).toThrow(
      ThreadDbError,
    )
    db.close()
  })

  it('restores sentAt/sentTo after deleting an unsent follow-up even before any agent reply', () => {
    const db = withArtifact()
    add(db, T1)
    db.markThreadsSent({ id: ID, threadIds: [T1], sessionId: 's9', at: 20 })
    db.replyThread({ id: ID, project: null, threadId: T1, author: owner, body: 'Draft', at: 21 })

    const restored = db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 1 })
    expect(restored).toMatchObject({ sentAt: 20, sentTo: 's9', resolvedAt: null })
    expect(isPending(restored!)).toBe(false)
    db.close()
  })

  it('automatically deletes an unsent thread when its last remaining comment is deleted', () => {
    const db = withArtifact()
    add(db, T1)
    db.replyThread({
      id: ID,
      project: null,
      threadId: T1,
      author: owner,
      body: 'Second draft',
      at: 6,
    })

    const oneLeft = db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 0 })
    expect(oneLeft).not.toBeNull()
    expect(oneLeft!.comments.map((c) => c.n)).toEqual([1])
    expect(isPending(oneLeft!)).toBe(true)

    const removed = db.deleteComment({ id: ID, project: null, threadId: T1, commentN: 1 })
    expect(removed).toBeNull()
    expect(db.artifactThreads({ id: ID, project: null })).toEqual([])

    const raw = (db as unknown as { db: DatabaseSync }).db
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_threads').get()!.n).toBe(0)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_comments').get()!.n).toBe(0)
    db.close()
  })

  it('migrates v14 artifact_comments to v15 and backfills per-message sent_at accurately', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(14)} PRAGMA user_version = 14; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 1, 1)',
      )
      .run(ID, '/p', 'Legacy', 's1')
    raw
      .prepare(
        'INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at) VALUES (?, 1, 1, 0, NULL, NULL, 1)',
      )
      .run(ID)

    const T3 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D5'
    const T4 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D6'
    const insertThread = raw.prepare(
      'INSERT INTO artifact_threads (artifact_id, id, anchor, created_at, resolved_at, sent_at, sent_to) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertComment = raw.prepare(
      'INSERT INTO artifact_comments (artifact_id, thread_id, n, person, session_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const anchorJson = JSON.stringify(anchor)

    // T1: Already-sent thread with user comment and agent reply.
    insertThread.run(ID, T1, anchorJson, 1, null, 10, 's1')
    insertComment.run(ID, T1, 0, 'owner', null, 'Initial sent', 1)
    insertComment.run(ID, T1, 1, 'owner', 's1', 'Agent answer', 12)

    // T2: Pending thread with multi-turn history followed by two unsent user follow-ups.
    insertThread.run(ID, T2, anchorJson, 2, null, null, null)
    insertComment.run(ID, T2, 0, 'owner', null, 'Round 1 user', 2)
    insertComment.run(ID, T2, 1, 'owner', 's1', 'Round 1 agent', 5)
    insertComment.run(ID, T2, 2, 'owner', null, 'Round 2 user', 6)
    insertComment.run(ID, T2, 3, 'owner', 's2', 'Round 2 agent', 9)
    insertComment.run(ID, T2, 4, 'owner', null, 'Unsent follow-up A', 10)
    insertComment.run(ID, T2, 5, 'owner', null, 'Unsent follow-up B', 11)

    // T3: Never-sent pending thread with two user drafts.
    insertThread.run(ID, T3, anchorJson, 3, null, null, null)
    insertComment.run(ID, T3, 0, 'owner', null, 'Brand new draft 1', 3)
    insertComment.run(ID, T3, 1, 'owner', null, 'Brand new draft 2', 4)

    // T4: Reopened thread (sent_at cleared) whose prior user comment preceded an agent reply.
    insertThread.run(ID, T4, anchorJson, 4, null, null, null)
    insertComment.run(ID, T4, 0, 'owner', null, 'Earlier sent before reopen', 4)
    insertComment.run(ID, T4, 1, 'owner', 's1', 'Handled', 7)

    raw.close()

    const db = ThreadDb.open(
      file,
      () => {},
      () => 0,
      path.join(path.dirname(file), 'content'),
    )
    const threads = new Map(db.artifactThreads({ id: ID, project: null }).map((t) => [t.id, t]))

    expect(threads.get(T1)!.comments.map((c) => [c.n, c.sentAt])).toEqual([
      [0, 10],
      [1, null],
    ])
    expect(threads.get(T2)!.comments.map((c) => [c.n, c.sentAt])).toEqual([
      [0, 5],
      [1, null],
      [2, 9],
      [3, null],
      [4, null],
      [5, null],
    ])
    expect(threads.get(T3)!.comments.map((c) => [c.n, c.sentAt])).toEqual([
      [0, null],
      [1, null],
    ])
    expect(threads.get(T4)!.comments.map((c) => [c.n, c.sentAt])).toEqual([
      [0, 7],
      [1, null],
    ])

    // On migrated T2, prior messages and agent replies cannot be deleted, while both trailing drafts can.
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T2, commentN: 0 })).toThrow(
      ThreadDbError,
    )
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T2, commentN: 3 })).toThrow(
      ThreadDbError,
    )
    db.deleteComment({ id: ID, project: null, threadId: T2, commentN: 4 })
    const restoredT2 = db.deleteComment({ id: ID, project: null, threadId: T2, commentN: 5 })
    expect(restoredT2).toMatchObject({ sentAt: 9, sentTo: 's2' })
    expect(isPending(restoredT2!)).toBe(false)

    // On migrated T4, the prior user message before the agent reply is non-deletable history.
    expect(() => db.deleteComment({ id: ID, project: null, threadId: T4, commentN: 0 })).toThrow(
      ThreadDbError,
    )
    db.close()
  })
})

describe('Workflow tasks', () => {
  const task = (id: string, updatedAt: number) =>
    ({
      id,
      projectPath: '/p',
      title: 'Export',
      text: 'Add export',
      workflowId: 'fix-a-bug',
      workflowName: 'Fix a bug',
      workflowSource: 'official',
      workflowHash: 'h',
      workflow: {
        format: 1,
        name: 'Fix a bug',
        description: '',
        locales: {},
        sendBackLimit: 3,
        steps: [
          {
            id: 'fix',
            name: 'Fix',
            prompt: 'Fix it.',
            by: 'agent',
            handIn: 'note',
            outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
            youReview: false,
            hint: null,
            reviewOf: [],
            tools: { mcp: [], skills: [] },
          },
        ],
      },
      pace: 'quick',
      paceReason: null,
      first: { agentId: 'claude-code', options: {} },
      pins: {},
      status: 'running',
      end: null,
      rounds: [],
      waiting: [],
      lanes: [
        { id: 'main', parent: null, worktree: null, base: null, state: 'open', createdAt: 1 },
      ],
      arrows: {},
      extra: {},
      ahead: {},
      notes: [],
      ending: null,
      needing: false,
      from: null,
      pinnedAt: null,
      archivedAt: null,
      unread: false,
      createdAt: 1,
      updatedAt,
      endedAt: null,
    }) as const

  it('keeps a task whole, replaces it on a change and removes it', () => {
    const db = open()
    db.taskPut({ task: structuredClone(task('t-000000000001', 2)) as never })
    db.taskPut({ task: structuredClone(task('t-000000000002', 1)) as never })
    db.taskPut({
      task: { ...structuredClone(task('t-000000000001', 3)), title: 'Renamed' } as never,
    })
    const all = db.taskAll()
    expect(all.map((t) => [t.id, t.title])).toEqual([
      ['t-000000000002', 'Export'],
      ['t-000000000001', 'Renamed'],
    ])
    db.taskRemove({ taskId: 't-000000000002' })
    expect(db.taskAll().map((t) => t.id)).toEqual(['t-000000000001'])
    db.close()
  })

  it('still reads a task whose workflow shipped with Kettu', () => {
    const file = tempFile()
    const db = open(file)
    db.taskPut({ task: structuredClone(task('t-000000000001', 1)) as never })
    db.close()
    const again = open(file)
    expect(again.taskAll()).toMatchObject([
      { id: 't-000000000001', workflowId: 'fix-a-bug', workflowSource: 'official' },
    ])
    again.close()
  })

  it('round-trips tasks for plugin and every supported workflow source', () => {
    const file = tempFile()
    const db = open(file)
    WORKFLOW_SOURCES.forEach((source, index) => {
      const id = `t-${String(index + 1).padStart(12, '0')}`
      db.taskPut({
        task: { ...structuredClone(task(id, index + 1)), workflowSource: source } as never,
      })
    })
    db.close()

    const again = open(file)
    const loaded = again.taskAll()
    expect(loaded.map((item) => item.workflowSource)).toEqual([...WORKFLOW_SOURCES])
    expect(loaded.find((item) => item.workflowSource === 'plugin')).toMatchObject({
      workflowSource: 'plugin',
    })
    expect(logs.filter((entry) => entry.level === 'warn')).toEqual([])
    again.close()
  })

  it('leaves out a stored task that does not read, and says so', () => {
    const file = tempFile()
    const db = open(file)
    db.taskPut({ task: structuredClone(task('t-000000000001', 1)) as never })
    db.close()
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE workflow_tasks SET json = \'{"id":1}\'').run()
    raw.close()
    const again = open(file)
    expect(again.taskAll()).toEqual([])
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('t-000000000001'))).toBe(true)
    again.close()
  })

  it('adds the task table to a database of version 8, keeping what it holds', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(8)} PRAGMA user_version = 8; COMMIT;`)
    raw
      .prepare(
        'INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 1, 1)',
      )
      .run('art_kept', '/p', 'Kept', 's1')
    raw.close()
    const db = open(file)
    expect(db.taskAll()).toEqual([])
    db.taskPut({ task: structuredClone(task('t-000000000001', 1)) as never })
    expect(db.taskAll()).toHaveLength(1)
    db.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    expect(check.prepare('SELECT title FROM artifacts').get()).toEqual({ title: 'Kept' })
    check.close()
  })
})

describe("the thread database's token counts", () => {
  type Counts = {
    total: number
    input: number
    output: number
    thought: number | null
    cacheRead: number | null
    cacheWrite: number | null
  }
  const counts = (
    total: number,
    input: number,
    output: number,
    cacheRead: number | null,
    cacheWrite: number | null = 0,
    thought: number | null = null,
  ): Counts => ({ total, input, output, thought, cacheRead, cacheWrite })

  it('takes the cache out of the input of counts that held it, and leaves the rest', () => {
    const sessions: Record<string, { before: Counts; input: number }> = {
      // Pi, DeepSeek Harness and Cline held the cache in their input.
      pi: { before: counts(1_588_772, 1_584_482, 4290, 1_402_752, 0, 120), input: 181_730 },
      dsh: { before: counts(1542, 1500, 42, 300, null, 5), input: 1200 },
      cline: { before: counts(120, 100, 20, 60, 5), input: 35 },
      // An ACP agent whose input held the cache reads but counted the writes apart.
      partial: { before: counts(150, 110, 20, 80, 20), input: 30 },
      // Claude Code and Codex kept it apart; OpenCode counts its reasoning apart as well.
      claude: { before: counts(166_135, 8, 421, 80_289, 85_417), input: 8 },
      codex: { before: counts(3170, 100, 20, 3000, 50, 5), input: 100 },
      opencode: { before: counts(3175, 100, 20, 3000, 50, 5), input: 100 },
      // Nothing cached, or a total that adds up neither way, as after a switch of agent.
      plain: { before: counts(120, 100, 20, 0, 0), input: 100 },
      mixed: { before: counts(1000, 400, 20, 300, 0), input: 400 },
    }
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(12)} PRAGMA user_version = 12; COMMIT;`)
    const insert = raw.prepare(
      'INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at) VALUES (?, ?, ?, ?, 0, 0)',
    )
    for (const [id, { before }] of Object.entries(sessions)) {
      const usage = { used: 1, size: 2, cost: null, tokens: before }
      insert.run(id, id, `acp-${id}`, JSON.stringify({ id, title: id, usage }))
    }
    insert.run('none', 'pi', 'acp-none', JSON.stringify({ id: 'none', usage: null }))
    const run = (id: string, usage: Counts | null) =>
      raw
        .prepare(
          "INSERT INTO routine_runs (routine_id, seq, run_id, session_id, status, json) VALUES ('r', ?, ?, NULL, 'done', ?)",
        )
        .run(id === 'held' ? 1 : 2, id, JSON.stringify({ id, usage }))
    run('held', counts(120, 100, 20, 60, 5))
    run('none', null)
    raw.close()

    open(file).close()
    const check = new DatabaseSync(file)
    const stored = (sql: string, id: string) =>
      JSON.parse(String((check.prepare(sql).get(id) as { json: string }).json))
    for (const [id, { before, input }] of Object.entries(sessions)) {
      const tokens = stored('SELECT session_json AS json FROM threads WHERE session_id = ?', id)
        .usage.tokens
      expect(tokens, id).toEqual({ ...before, input })
    }
    expect(stored('SELECT session_json AS json FROM threads WHERE session_id = ?', 'none')).toEqual(
      { id: 'none', usage: null },
    )
    const runUsage = (id: string) =>
      stored('SELECT json FROM routine_runs WHERE run_id = ?', id).usage
    expect(runUsage('held')).toEqual(counts(120, 35, 20, 60, 5))
    expect(runUsage('none')).toBeNull()
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    check.close()
  })

  it("gives a routine's latest runs for its strip, newest first, without their bulk", () => {
    const db = open()
    const run = (i: number, changes: Partial<RoutineRun> = {}): RoutineRun => ({
      id: `run-${i}`,
      routineId: 'r-1',
      trigger: 'schedule',
      scheduledFor: i * 1000,
      count: 1,
      status: 'succeeded',
      reason: null,
      sessionId: `s-${i}`,
      startedAt: i * 1000,
      endedAt: i * 1000 + 500,
      workingMs: 500,
      stopReason: null,
      error: null,
      output: `answer ${i}`,
      usage: null,
      changedFiles: [],
      seen: true,
      ...changes,
    })
    const total = RECENT_RUNS + 3
    for (let i = 1; i < total; i++) db.routinePut({ routineId: 'r-1', run: run(i) })
    db.routinePut({
      routineId: 'r-1',
      run: run(total, {
        status: 'failed',
        error: { message: 'boom', detail: 'a long stack' },
        output: 'x'.repeat(RUN_DIGEST_OUTPUT_CHARS * 3),
        changedFiles: ['src/a.ts'],
        seen: false,
      }),
    })
    db.routinePut({ routineId: 'r-2', run: run(99, { id: 'other', routineId: 'r-2' }) })

    const { recent } = db.routineStats({ routineId: 'r-1' })
    expect(recent.map((r) => r.id)).toEqual(
      Array.from({ length: RECENT_RUNS }, (_, i) => `run-${total - i}`),
    )
    expect(recent[0]).toEqual({
      id: `run-${total}`,
      routineId: 'r-1',
      trigger: 'schedule',
      scheduledFor: total * 1000,
      count: 1,
      status: 'failed',
      reason: null,
      sessionId: `s-${total}`,
      startedAt: total * 1000,
      endedAt: total * 1000 + 500,
      workingMs: 500,
      stopReason: null,
      error: { message: 'boom' },
      output: 'x'.repeat(RUN_DIGEST_OUTPUT_CHARS),
      seen: false,
    })
    expect(recent[1]!.output).toBe(`answer ${total - 1}`)
    expect(db.routineStats({ routineId: 'r-3' }).recent).toEqual([])
    db.close()
  })

  it("marks only the named session's ended run seen, or all of the routine's", () => {
    const db = open()
    const put = (id: string, status: RoutineRun['status']) =>
      db.routinePut({
        routineId: 'r-1',
        run: {
          id,
          routineId: 'r-1',
          trigger: 'schedule',
          scheduledFor: 1000,
          count: 1,
          status,
          reason: null,
          sessionId: `s-${id}`,
          startedAt: 1000,
          endedAt: status === 'running' ? null : 1500,
          workingMs: 500,
          stopReason: null,
          error: null,
          output: null,
          usage: null,
          changedFiles: [],
          seen: false,
        },
      })
    put('a', 'succeeded')
    put('b', 'failed')
    put('c', 'succeeded')
    put('d', 'running')
    const unseen = () => {
      const { unseenEnded, unseenFailed } = db.routineStats({ routineId: 'r-1' })
      return { unseenEnded, unseenFailed }
    }
    const marked = (sessionId?: string) =>
      db.routineMarkSeen({ routineId: 'r-1', ...(sessionId ? { sessionId } : {}) })

    expect(marked('s-d')).toEqual([])
    expect(marked('s-b').map((run) => [run.id, run.seen])).toEqual([['b', true]])
    expect(unseen()).toEqual({ unseenEnded: 2, unseenFailed: 0 })
    expect(marked('s-b')).toEqual([])
    expect(marked().map((run) => run.id)).toEqual(['a', 'c'])
    expect(unseen()).toEqual({ unseenEnded: 0, unseenFailed: 0 })
    db.close()
  })

  it('reads stored usages in batch, returning null for missing or usage-less threads', () => {
    const db = open()
    const withUsage: StoredSession = {
      ...EMPTY_SESSION,
      usage: {
        used: 12_000,
        size: 200_000,
        cost: { amount: 0.42, currency: 'USD' },
        tokens: {
          total: 25_000,
          input: 4_000,
          output: 1_000,
          thought: null,
          cacheRead: 18_000,
          cacheWrite: 2_000,
        },
      },
    }
    const withoutUsage: StoredSession = { ...EMPTY_SESSION, usage: null }
    db.write('s-with', { head, session: withUsage, entries: [] })
    db.write('s-without', { head, session: withoutUsage, entries: [] })

    expect(db.usages(['s-with', 's-without', 's-missing', 's-with'])).toEqual({
      's-with': {
        ...withUsage.usage,
        cost: { amount: 0.42, currency: 'USD', source: 'reported' },
      },
      's-without': null,
      's-missing': null,
    })
    db.close()
  })

  it.each(['default', 'legacy'] as const)(
    'clears costs after a provider notice in %s storage (#13097)',
    async (format) => {
      const file = tempFile()
      const writer = open(file, format === 'legacy' ? LEGACY : undefined)
      const cost = { amount: 8, currency: 'USD' }
      const usage = { used: 42, size: 200_000, tokens: null, cost }
      const notice = { kind: 'notice', severity: 'info', title: 'Switch' } as const
      writer.write('switched', {
        head,
        session: { ...EMPTY_SESSION, usage },
        entries: [
          { pos: 0, entry: user('u') },
          { pos: 1, entry: { ...notice, id: 'n', runsOn: { providerId: 'managed' } } },
          { pos: 2, entry: { ...notice, id: 'later' } },
        ],
      })
      writer.close()
      const db = open(file)
      try {
        expect(db.head('switched')?.session.usage).toEqual({ ...usage, cost: null })
        expect(db.usages(['switched']).switched?.cost).toBeNull()
        expect(db.head('switched')).not.toHaveProperty('costCleared')
        expect(db.page('switched', null)?.head).toEqual(head)
        expect(db.load('switched')?.head).toEqual(head)
        for (const result of [db.windowEncoded('switched', true), db.loadEncoded('switched')]) {
          expect(result).toMatchObject({ kind: 'parsed', thread: { costCleared: true } })
          if (result?.kind === 'parsed') expect(result.thread.head).toEqual(head)
        }
        db.write('switched', {
          head,
          entries: [
            { pos: 3, entry: user('long', false) },
            { pos: 4, entry: { ...notice, id: 'extra', title: 'x'.repeat(32_000) } },
          ],
        })
        for (const result of [db.windowEncoded('switched', true), db.loadEncoded('switched')]) {
          if (result?.kind !== 'raw') throw new Error('Expected a chunked load')
          expect(result.payload.head).toEqual(head)
          const thread = await decodeThreadLoad(result.payload, () => {})
          expect(thread?.costCleared).toBe(true)
          expect(thread?.head).toEqual(head)
          expect(thread?.session).not.toHaveProperty('costCleared')
        }
      } finally {
        db.close()
      }
    },
  )

  it('finds zstd provider notices past corrupt or unrelated rows (#13097)', () => {
    const file = tempFile()
    const db = open(file)
    const notice = { kind: 'notice', severity: 'info', title: 'Info' } as const
    const cost = { amount: 1, currency: 'USD' }
    const usage = { used: 10, size: 200_000, tokens: null, cost }
    db.write('bad-notices', {
      head,
      session: { ...EMPTY_SESSION, usage },
      entries: ['switch', 'bad', 'empty', 'broken', 'compressed'].map((id, pos) => ({
        pos,
        entry: { ...notice, id },
      })),
    })
    const raw = new DatabaseSync(file)
    try {
      const update = raw.prepare('UPDATE entries SET json = ?, json_zstd = ? WHERE entry_id = ?')
      update.run('{"runsOn":', null, 'bad')
      update.run('', null, 'empty')
      update.run('', Buffer.from('not zstd'), 'broken')
      const compressed = zstdCompressSync(JSON.stringify({ ...notice, id: 'compressed' }))
      update.run('{"runsOn":{"providerId":"ignored"}}', compressed, 'compressed')
      expect(db.head('bad-notices')?.session.usage?.cost).toEqual(cost)
      expect(logs).toEqual([])
      update.run(
        '{"kind":"notice","runsOn":{"providerId":"managed"},"severity":"future"}',
        null,
        'switch',
      )
      expect(db.head('bad-notices')?.session.usage?.cost).toBeNull()
      expect(logs).toEqual([])
      const switched = { ...notice, id: 'switch', runsOn: { providerId: null } }
      update.run('', zstdCompressSync(JSON.stringify(switched)), 'switch')
      const restored = db.head('bad-notices')!
      expect(restored.session.usage?.cost).toBeNull()
      expect(restored.session).not.toHaveProperty('costCleared')
      expect(db.usages(['bad-notices'])['bad-notices']?.cost).toBeNull()
      update.run(JSON.stringify(switched), null, 'switch')
      expect(db.head('bad-notices')?.session.usage?.cost).toBeNull()
    } finally {
      raw.close()
      db.close()
    }
  })

  it('在 session.usage.cost 缺失时按有效时间线各轮 turn_end.usage.costUsd 兜底估算，并妥善处理实报优先与无定价边界', () => {
    const db = open()
    const makeTurnEnd = (id: string, costUsd: number | null, partialCost?: true): ThreadEntry => ({
      kind: 'turn_end',
      id,
      stopReason: 'end_turn',
      durationMs: 1_000,
      usage: {
        models: [
          {
            model: 'gemini-4-neon',
            input: 10_000,
            output: 2_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd,
          },
        ],
        costUsd,
        ...(partialCost ? { partialCost } : {}),
      },
    })
    const tokensOnly: StoredSession = {
      ...EMPTY_SESSION,
      usage: {
        used: 30_000,
        size: 1_000_000,
        cost: null,
        tokens: {
          total: 120_000,
          input: 100_000,
          output: 20_000,
          thought: null,
          cacheRead: null,
          cacheWrite: null,
        },
      },
    }

    // 1. 实报优先：即使存在 turn_end.usage.costUsd，也保留协议层实报费用
    db.write('s-reported', {
      head,
      session: {
        ...tokensOnly,
        usage: { ...tokensOnly.usage!, cost: { amount: 0.88, currency: 'USD' } },
      },
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 1.5) },
      ],
    })

    // Legacy threads can retain a previous agent's reported total after a takeover (#13097).
    db.write('s-switched', {
      head: { agentId: 'codex', acpSessionId: 'acp-2' },
      session: {
        ...tokensOnly,
        usage: { ...tokensOnly.usage!, cost: { amount: 0.88, currency: 'USD' } },
      },
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.5) },
        {
          pos: 2,
          entry: {
            kind: 'takeover',
            id: 'switch',
            agentId: 'codex',
            turns: 1,
            omitted: 0,
            carried: '',
            after: null,
          },
        },
        { pos: 3, entry: user('u1') },
        { pos: 4, entry: makeTurnEnd('e1', 0.25) },
      ],
    })
    expect(db.page('s-switched', null)?.session.usage?.cost).toBeNull()
    expect(db.page('s-switched', null)?.session).not.toHaveProperty('costCleared')
    expect(db.load('s-switched')).toMatchObject({ costCleared: true })
    expect(db.load('s-switched')?.head).not.toHaveProperty('costCleared')
    expect(db.load('s-switched')?.session).not.toHaveProperty('costCleared')
    expect(db.usages(['s-switched'])['s-switched']?.cost).toEqual({
      amount: 0.75,
      currency: 'USD',
      source: 'estimated',
    })

    for (const agentId of ['claude-code', 'claude-code~2', 'opencode', 'codex'] as const) {
      const notice: ThreadEntry = {
        kind: 'notice',
        id: 'switch',
        severity: 'info',
        title: 'Provider switched',
        runsOn:
          agentId === 'codex'
            ? undefined
            : { providerId: agentId === 'claude-code' ? null : 'managed' },
      }
      db.write(agentId, {
        head: { ...head, agentId },
        session: {
          ...tokensOnly,
          usage: { ...tokensOnly.usage!, cost: { amount: 8, currency: 'USD' } },
        },
        entries: [
          { pos: 0, entry: user('u0') },
          { pos: 1, entry: makeTurnEnd('e0', 0.5) },
          { pos: 2, entry: notice },
          { pos: 3, entry: user('u1') },
          { pos: 4, entry: makeTurnEnd('e1', 0.25) },
        ],
      })
      expect(db.usages([agentId])[agentId]?.cost).toEqual(
        agentId === 'codex'
          ? { amount: 8, currency: 'USD', source: 'reported' }
          : { amount: 0.75, currency: 'USD', source: 'estimated' },
      )
      expect(db.page(agentId, null)?.session.usage?.cost?.amount ?? null).toBe(
        agentId === 'codex' ? 8 : null,
      )
    }

    // 2. 缺失协议 cost 时累加多轮估算费用（同时忽略无 usage 的空取消轮次）
    db.write('s-estimated', {
      head,
      session: tokensOnly,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.8) },
        { pos: 2, entry: user('u1') },
        { pos: 3, entry: { kind: 'turn_end', id: 'e1', stopReason: 'cancelled', durationMs: 200 } },
        { pos: 4, entry: user('u2') },
        { pos: 5, entry: makeTurnEnd('e2', 0.62) },
      ],
    })

    // 3. 部分轮次无定价：累加有定价轮次并标记 partial: true
    db.write('s-partial-turn', {
      head,
      session: tokensOnly,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.5) },
        { pos: 2, entry: user('u1') },
        { pos: 3, entry: makeTurnEnd('e1', null) },
      ],
    })

    // 4. 单轮内部分模型无定价（partialCost: true）：同样标记 partial: true
    db.write('s-partial-model', {
      head,
      session: tokensOnly,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.35, true) },
      ],
    })

    // 5. 全无定价：保持 cost: null，绝不伪造 $0.00
    db.write('s-unpriced', {
      head,
      session: tokensOnly,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', null) },
        { pos: 2, entry: user('u1') },
        { pos: 3, entry: makeTurnEnd('e1', null) },
      ],
    })

    // 6. 原 session.usage 为 null 但存在可定价 turn_end：构造兜底 SessionUsage
    db.write('s-usage-null', {
      head,
      session: { ...EMPTY_SESSION, usage: null },
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.25) },
      ],
    })

    // 7. Rewind 截断后（cut）只累计当前有效时间线上的 turn_end
    db.write('s-rewound', {
      head,
      session: tokensOnly,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 0.4) },
        { pos: 2, entry: user('u1') },
        { pos: 3, entry: makeTurnEnd('e1', 0.9) },
      ],
    })
    db.write('s-rewound', {
      head,
      entries: [],
      cut: 2,
      setAside: [
        { pos: 2, entry: user('u1') },
        { pos: 3, entry: makeTurnEnd('e1', 0.9) },
      ],
    })

    const result = db.usages([
      's-reported',
      's-estimated',
      's-partial-turn',
      's-partial-model',
      's-unpriced',
      's-usage-null',
      's-rewound',
    ])

    expect(result['s-reported']?.cost).toEqual({
      amount: 0.88,
      currency: 'USD',
      source: 'reported',
    })
    expect(result['s-estimated']?.cost).toEqual({
      amount: 0.8 + 0.62,
      currency: 'USD',
      source: 'estimated',
    })
    expect(result['s-estimated']?.tokens).toEqual(tokensOnly.usage!.tokens)
    expect(result['s-partial-turn']?.cost).toEqual({
      amount: 0.5,
      currency: 'USD',
      source: 'estimated',
      partial: true,
    })
    expect(result['s-partial-model']?.cost).toEqual({
      amount: 0.35,
      currency: 'USD',
      source: 'estimated',
      partial: true,
    })
    expect(result['s-unpriced']?.cost).toBeNull()
    expect(result['s-usage-null']).toEqual({
      used: 0,
      size: 0,
      cost: { amount: 0.25, currency: 'USD', source: 'estimated' },
      tokens: null,
    })
    expect(result['s-rewound']?.cost).toEqual({
      amount: 0.4,
      currency: 'USD',
      source: 'estimated',
    })

    // 8. 历史 OpenCode 持久化零占位（amount: 0）允许回退到单轮估算，无定价时剥离为 null；非 OpenCode 实报零值与 OpenCode 正数实报均保留。
    const openCodeHead = { agentId: 'opencode' as const, acpSessionId: 'ses-oc' }
    const zeroCostSession: StoredSession = {
      ...tokensOnly,
      usage: { ...tokensOnly.usage!, cost: { amount: 0, currency: 'USD' } },
    }
    db.write('s-oc-zero-estimated', {
      head: openCodeHead,
      session: zeroCostSession,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 12.34) },
      ],
    })
    db.write('s-oc-zero-unpriced', {
      head: openCodeHead,
      session: zeroCostSession,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', null) },
      ],
    })
    db.write('s-oc-positive', {
      head: openCodeHead,
      session: {
        ...tokensOnly,
        usage: { ...tokensOnly.usage!, cost: { amount: 0.66, currency: 'USD' } },
      },
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 1.5) },
      ],
    })
    db.write('s-claude-zero', {
      head,
      session: zeroCostSession,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: makeTurnEnd('e0', 1.5) },
      ],
    })
    const zeroResult = db.usages([
      's-oc-zero-estimated',
      's-oc-zero-unpriced',
      's-oc-positive',
      's-claude-zero',
    ])
    expect(zeroResult['s-oc-zero-estimated']?.cost).toEqual({
      amount: 12.34,
      currency: 'USD',
      source: 'estimated',
    })
    expect(zeroResult['s-oc-zero-unpriced']?.cost).toBeNull()
    expect(zeroResult['s-oc-positive']?.cost).toEqual({
      amount: 0.66,
      currency: 'USD',
      source: 'reported',
    })
    expect(zeroResult['s-claude-zero']?.cost).toEqual({
      amount: 0,
      currency: 'USD',
      source: 'reported',
    })
    db.close()
  })

  it('strips legacy <kettu-bot-context> preambles across page, tail, entry, load, outline, and search reads', () => {
    const db = open()
    const longRole = 'Role guidance line. '.repeat(40)
    const legacyPreamble = [
      '<kettu-bot-context>',
      'You are Kettu Bot "Dev Manager" (@dev, id=bot-1).',
      '## Role instructions (ROLE.md)',
      longRole,
      '</kettu-bot-context>',
    ].join('\n')
    expect(legacyPreamble.length).toBeGreaterThan(700)

    const entries: PositionedEntry[] = [
      {
        pos: 0,
        entry: {
          kind: 'user',
          id: 'u0',
          content: [{ type: 'text', text: `${legacyPreamble}\n\nCheck iOS history bubbles` }],
        },
      },
      { pos: 1, entry: agent('a0') },
      {
        pos: 2,
        entry: {
          kind: 'user',
          id: 'u1',
          content: [
            { type: 'text', text: legacyPreamble },
            {
              type: 'ref',
              ref: {
                kind: 'link',
                uri: 'file:///tmp/screenshot.png',
                name: 'screenshot.png',
              },
            },
          ],
        },
      },
      {
        pos: 3,
        entry: {
          kind: 'user',
          id: 'u2',
          content: [{ type: 'text', text: `Inline mention ${legacyPreamble}` }],
        },
      },
    ]
    const setAside: PositionedEntry[] = [
      {
        pos: 4,
        entry: {
          kind: 'user',
          id: 'u3',
          content: [{ type: 'text', text: `${legacyPreamble}\n\nRewound prompt` }],
        },
      },
    ]

    db.write('bot-legacy', { head, session: EMPTY_SESSION, entries, setAside })
    db.setOutlineTitles('bot-legacy', [
      { pos: 0, title: '<kettu-bot-context> You are Kettu Bot…' },
      { pos: 2, title: `${legacyPreamble}\n\nScreenshot check` },
    ])

    const page = db.page('bot-legacy', null)
    expect(
      page?.entries.map((entry) => (entry.kind === 'user' ? entry.content : entry.id)),
    ).toEqual([
      [{ type: 'text', text: 'Check iOS history bubbles' }],
      'a0',
      [
        {
          type: 'ref',
          ref: { kind: 'link', uri: 'file:///tmp/screenshot.png', name: 'screenshot.png' },
        },
      ],
      [{ type: 'text', text: `Inline mention ${legacyPreamble}` }],
    ])

    const tail = db.tail('bot-legacy', 0)
    expect(tail?.entries[0]).toEqual({
      kind: 'user',
      id: 'u0',
      content: [{ type: 'text', text: 'Check iOS history bubbles' }],
    })

    const single = db.entry('bot-legacy', 'u0')
    expect(single?.entry).toEqual({
      kind: 'user',
      id: 'u0',
      content: [{ type: 'text', text: 'Check iOS history bubbles' }],
    })

    const loaded = db.load('bot-legacy')
    expect(loaded?.entries[0]?.entry).toEqual({
      kind: 'user',
      id: 'u0',
      content: [{ type: 'text', text: 'Check iOS history bubbles' }],
    })
    expect(loaded?.setAside[0]?.entry).toEqual({
      kind: 'user',
      id: 'u3',
      content: [{ type: 'text', text: 'Rewound prompt' }],
    })

    const outline = db.outline('bot-legacy')
    expect(outline?.entries).toEqual([
      { pos: 0, entryId: 'u0', text: 'Check iOS history bubbles', title: null },
      { pos: 2, entryId: 'u1', text: 'screenshot.png', title: 'Screenshot check' },
      {
        pos: 3,
        entryId: 'u2',
        text: `Inline mention ${legacyPreamble}`.slice(0, 500),
        title: null,
      },
    ])

    const indexed = db.messagesIn('bot-legacy', 0, 10)
    expect(indexed).toEqual([
      { pos: 0, entryId: 'u0', role: 'user', text: 'Check iOS history bubbles' },
      { pos: 1, entryId: 'a0', role: 'agent', text: 'a0' },
      { pos: 3, entryId: 'u2', role: 'user', text: `Inline mention ${legacyPreamble}` },
    ])

    db.close()
  })

  it('outputs() streams linkingReplies via iterate() and stops once 50 unique GitHub references are collected', () => {
    const db = open()
    const entries: PositionedEntry[] = []
    for (let i = 1; i <= 80; i++) {
      entries.push({
        pos: i - 1,
        entry: {
          kind: 'agent',
          id: `a-${i}`,
          markdown: `Merged https://github.com/KettuAI/Kettu/pull/${i} and duplicate https://github.com/KettuAI/Kettu/pull/${i}`,
          attachments: [],
          streaming: false,
        },
      })
    }
    db.write('many-links', { head, entries })

    const out = db.outputs('many-links')
    expect(out?.outputs.references).toHaveLength(50)
    // 最新回复优先（按 pos DESC 收集），从 #80 倒序至 #31。
    expect(out?.outputs.references[0]).toBe('https://github.com/KettuAI/Kettu/pull/80')
    expect(out?.outputs.references[49]).toBe('https://github.com/KettuAI/Kettu/pull/31')
    db.close()
  })

  it('transparently compresses large settled tool, thought, and agent entries as KTGZ while reading back losslessly across all paths', () => {
    const file = tempFile()
    const db = open(file, LEGACY)
    const bigLog = 'BUILD_LOG_TOKEN compiling module alpha-beta-gamma\n'.repeat(1_800)
    const bigTool: ThreadEntry = {
      ...(tool('tool-big') as Extract<ThreadEntry, { kind: 'tool' }>),
      title: 'Run full build',
      toolKind: 'execute',
      rawInput: 'pnpm build',
      content: [{ type: 'markdown', markdown: bigLog }],
    }
    const bigThought: ThreadEntry = {
      kind: 'thought',
      id: 'thought-big',
      markdown: 'Deep reasoning token analysis step.\n'.repeat(800),
      streaming: false,
    }
    const bigReply: ThreadEntry = {
      kind: 'agent',
      id: 'reply-big',
      markdown:
        'Summary sentence with https://github.com/KettuAI/Kettu/pull/5432 and C:\\shots\\ktgz.png.\n'.repeat(
          400,
        ),
      attachments: [],
      streaming: false,
    }
    const streamingReply: ThreadEntry = {
      kind: 'agent',
      id: 'reply-streaming',
      markdown: 'Streaming draft sentence.\n'.repeat(1_000),
      attachments: [],
      streaming: true,
    }
    const streamingThought: ThreadEntry = {
      kind: 'thought',
      id: 'thought-streaming',
      markdown: 'Streaming thought draft.\n'.repeat(1_000),
      streaming: true,
    }
    const promptEntry: ThreadEntry = {
      kind: 'user',
      id: 'u-0',
      content: [{ type: 'text', text: 'Run the build and summarize' }],
    }
    const allEntries = [
      promptEntry,
      bigTool,
      bigThought,
      bigReply,
      streamingThought,
      streamingReply,
    ]
    db.write('s-gz', {
      head,
      entries: allEntries.map((entry, pos) => ({ pos, entry })),
    })

    // All read paths and search extraction restore KTGZ entries losslessly.
    expect(db.page('s-gz', null)?.entries).toEqual(allEntries)
    expect(db.tail('s-gz', 0)?.entries).toEqual(allEntries)
    expect(db.entry('s-gz', 'tool-big')?.entry).toEqual(bigTool)
    expect(db.entry('s-gz', 'thought-big')?.entry).toEqual(bigThought)
    expect(db.entry('s-gz', 'reply-big')?.entry).toEqual(bigReply)
    expect(db.load('s-gz')?.entries.map((item) => item.entry)).toEqual(allEntries)
    expect(db.outline('s-gz')?.entries.map((row) => row.entryId)).toEqual(['u-0'])
    expect(db.titleEntries('s-gz')?.entries.map((entry) => entry.id)).toEqual([
      'u-0',
      'reply-big',
      'reply-streaming',
    ])
    expect(db.latestTurnReply('s-gz')?.reply).toContain('Summary sentence with')
    expect(db.outputs('s-gz')?.outputs.references).toEqual([
      'https://github.com/KettuAI/Kettu/pull/5432',
    ])
    expect(db.outputs('s-gz')?.outputs.reply?.startsWith('Streaming draft sentence.')).toBe(true)
    expect(db.mentions('s-gz', 'github.com/KettuAI/Kettu/pull/5432')).toBe(true)
    expect(db.mentions('s-gz', 'C:\\shots\\ktgz.png')).toBe(true)

    const digested = db.page('s-gz', null, null, 'refs', true)
    expect(digested?.digested).toBe(true)
    expect(
      (digested?.entries[1] as Extract<ThreadEntry, { kind: 'tool' }>).content[0],
    ).toMatchObject({ type: 'digest', of: 'markdown' })

    const encoded = db.loadEncoded('s-gz')
    expect(encoded?.kind).toBe('raw')
    if (encoded?.kind === 'raw') {
      const decoder = new TextDecoder()
      const parsed = encoded.payload.entryChunks.flatMap(
        (chunk) => JSON.parse(decoder.decode(chunk)) as PositionedEntry[],
      )
      expect(parsed.map((item) => item.entry)).toEqual(allEntries)
    }

    const windowed = db.windowEncoded('s-gz', true)
    expect(windowed?.kind).toBe('raw')
    if (windowed?.kind === 'raw') {
      const decoder = new TextDecoder()
      const parsed = windowed.payload.entryChunks.flatMap(
        (chunk) => JSON.parse(decoder.decode(chunk)) as PositionedEntry[],
      )
      expect(parsed.map((item) => item.entry)).toEqual(allEntries)
    }

    const indexed = db.messagesIn('s-gz', 0, 10)
    expect(
      indexed.some((m) => m.entryId === 'tool-big' && m.text.includes('BUILD_LOG_TOKEN')),
    ).toBe(true)
    expect(
      indexed.some((m) => m.entryId === 'thought-big' && m.text.includes('Deep reasoning token')),
    ).toBe(true)
    expect(indexed.some((m) => m.entryId === 'reply-big' && m.text.includes('pull/5432'))).toBe(
      true,
    )
    db.close()

    // Inspect raw SQLite rows: settled tool/thought/agent use KTGZ, streaming entries stay plaintext.
    const raw = new DatabaseSync(file)
    const rawOf = (id: string): string =>
      String(raw.prepare('SELECT json FROM entries WHERE entry_id = ?').get(id)!.json)
    const rawTool = rawOf('tool-big')
    const rawThought = rawOf('thought-big')
    const rawReply = rawOf('reply-big')
    const rawStreamingReply = rawOf('reply-streaming')
    const rawStreamingThought = rawOf('thought-streaming')
    raw.close()

    expect(rawTool.startsWith('KTGZ:')).toBe(true)
    expect(rawTool.length).toBeLessThan(bigLog.length * 0.15)
    expect(rawThought.startsWith('KTGZ:')).toBe(true)
    expect(rawReply.startsWith('KTGZ:')).toBe(true)
    expect(rawStreamingReply.startsWith('{')).toBe(true)
    expect(rawStreamingThought.startsWith('{')).toBe(true)
  })

  it('compresses 4–16 KB settled tool/thought/agent entries at the 4 KB threshold while skipping <4 KB and incompressible rows (#6539)', () => {
    const file = tempFile()
    const db = open(file, LEGACY)
    // ~6 KB payloads (between 4 KB and 16 KB) for settled tool, thought, and agent.
    const mediumLog = 'MEDIUM_TOOL_OUTPUT_LINE_0123456789abcdef\n'.repeat(160)
    const mediumTool: ThreadEntry = {
      ...(tool('tool-6k') as Extract<ThreadEntry, { kind: 'tool' }>),
      title: 'Inspect output',
      toolKind: 'execute',
      content: [{ type: 'markdown', markdown: mediumLog }],
    }
    const mediumThought: ThreadEntry = {
      kind: 'thought',
      id: 'thought-6k',
      markdown: 'Medium reasoning trace step.\n'.repeat(220),
      streaming: false,
    }
    const mediumAgent: ThreadEntry = {
      kind: 'agent',
      id: 'agent-6k',
      markdown: 'Medium structured summary line.\n'.repeat(200),
      attachments: [],
      streaming: false,
    }
    // < 4 KB tool stays plaintext.
    const smallTool: ThreadEntry = {
      ...(tool('tool-2k') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [{ type: 'markdown', markdown: 'SMALL_LINE\n'.repeat(150) }],
    }
    // High-entropy > 4 KB payload fails the <85% compression ratio guard and stays plaintext.
    let seed = 0x12345678
    const bytes = new Uint8Array(4_500)
    for (let i = 0; i < bytes.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      bytes[i] = seed >>> 24
    }
    const incompressibleTool: ThreadEntry = {
      ...(tool('tool-random-6k') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [{ type: 'markdown', markdown: Buffer.from(bytes).toString('base64') }],
    }

    const entries = [mediumTool, mediumThought, mediumAgent, smallTool, incompressibleTool]
    db.write('s-4k', {
      head,
      entries: entries.map((entry, pos) => ({ pos, entry })),
    })
    expect(db.page('s-4k', null)?.entries).toEqual(entries)
    db.close()

    const raw = new DatabaseSync(file)
    const rawOf = (id: string): string =>
      String(raw.prepare('SELECT json FROM entries WHERE entry_id = ?').get(id)!.json)
    expect(rawOf('tool-6k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('thought-6k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('agent-6k').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('tool-2k').startsWith('{')).toBe(true)
    expect(rawOf('tool-random-6k').startsWith('{')).toBe(true)
    raw.close()
  })

  it('compresses entries mentioning literal "blob" text while keeping actual stored blob refs uncompressed and serving KTGZ outputs/mentions', () => {
    const file = tempFile()
    const db = open(file, LEGACY)
    const bigBlobHash = 'a'.repeat(64)
    const bigImageBase64 = Buffer.alloc(INLINE_MEDIA_LIMIT + 1024, 0x55).toString('base64')
    const codeMentioningBlob = 'const sample = { "blob": "literal-field-name" };\n'.repeat(600)

    const toolMentioningBlob: ThreadEntry = {
      ...(tool('tool-literal-blob') as Extract<ThreadEntry, { kind: 'tool' }>),
      title: 'Read source file',
      toolKind: 'read',
      locations: [{ path: '/repo/src/blob-reader.ts' }],
      content: [
        { type: 'markdown', markdown: codeMentioningBlob },
        {
          type: 'diff',
          path: 'C:\\repo\\blob-diff.ts',
          oldText: 'old',
          newText: codeMentioningBlob,
        },
      ],
    }
    const replyMentioningBlob: ThreadEntry = {
      kind: 'agent',
      id: 'reply-literal-blob',
      markdown: `${codeMentioningBlob}Referenced https://github.com/KettuAI/Kettu/issues/5432 and /tmp/shot.png`,
      attachments: [],
      streaming: false,
    }
    const blankCompressedReply: ThreadEntry = {
      kind: 'agent',
      id: 'reply-blank-big',
      markdown: '   \n'.repeat(5_000),
      attachments: [],
      streaming: false,
    }
    const toolWithRealBlob: ThreadEntry = {
      ...(tool('tool-real-blob') as Extract<ThreadEntry, { kind: 'tool' }>),
      content: [
        { type: 'markdown', markdown: codeMentioningBlob },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: bigImageBase64 } },
      ],
    }
    const replyWithRealBlob: ThreadEntry = {
      kind: 'agent',
      id: 'reply-real-blob',
      markdown: codeMentioningBlob,
      attachments: [{ kind: 'image', mimeType: 'image/png', blob: bigBlobHash }],
      streaming: false,
    }

    db.write('s-blob-check', {
      head,
      blobs: [{ hash: bigBlobHash, mime: 'image/png', data: new Uint8Array([1, 2, 3]) }],
      entries: [
        { pos: 0, entry: toolMentioningBlob },
        { pos: 1, entry: replyMentioningBlob },
        { pos: 2, entry: blankCompressedReply },
        { pos: 3, entry: toolWithRealBlob },
        { pos: 4, entry: replyWithRealBlob },
      ],
    })

    // Outputs must decode KTGZ replies, collect GitHub references, and skip whitespace-only KTGZ replies.
    const outputs = db.outputs('s-blob-check')
    expect(outputs?.outputs.references).toEqual(['https://github.com/KettuAI/Kettu/issues/5432'])
    expect(outputs?.outputs.reply?.startsWith('const sample = { "blob":')).toBe(true)

    // Mentions must match compressed agent markdown and compressed tool location/diff paths (fast & escaped).
    expect(db.mentions('s-blob-check', '/tmp/shot.png')).toBe(true)
    expect(db.mentions('s-blob-check', '/repo/src/blob-reader.ts')).toBe(true)
    expect(db.mentions('s-blob-check', 'C:\\repo\\blob-diff.ts')).toBe(true)
    expect(db.mentions('s-blob-check', 'literal-field-name')).toBe(true)
    expect(db.mentions('s-blob-check', '/repo/does-not-exist.ts')).toBe(false)

    // loadEncoded must handle KTGZ entries containing literal `"blob"` without failing or losing data.
    const encoded = db.loadEncoded('s-blob-check')
    expect(encoded?.kind).toBe('raw')
    if (encoded?.kind === 'raw') {
      const decoder = new TextDecoder()
      const parsed = encoded.payload.entryChunks.flatMap(
        (chunk) => JSON.parse(decoder.decode(chunk)) as PositionedEntry[],
      )
      expect(parsed.map((item) => item.entry.id)).toEqual([
        'tool-literal-blob',
        'reply-literal-blob',
        'reply-blank-big',
        'tool-real-blob',
        'reply-real-blob',
      ])
    }
    db.close()

    const raw = new DatabaseSync(file)
    const rawOf = (id: string): string =>
      String(raw.prepare('SELECT json FROM entries WHERE entry_id = ?').get(id)!.json)
    // Entries that only mention "blob" in text are compressed as KTGZ.
    expect(rawOf('tool-literal-blob').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('reply-literal-blob').startsWith('KTGZ:')).toBe(true)
    expect(rawOf('reply-blank-big').startsWith('KTGZ:')).toBe(true)
    // Entries with actual stored blob refs stay plaintext JSON so namesBlob SQL lookup retains them.
    expect(rawOf('tool-real-blob').startsWith('{')).toBe(true)
    expect(rawOf('tool-real-blob')).toContain('"blob"')
    expect(rawOf('reply-real-blob').startsWith('{')).toBe(true)
    expect(rawOf('reply-real-blob')).toContain(bigBlobHash)
    raw.close()
  })

  it('流式分块 loadEncoded 支持多分片切分、单条超大独立成片及混合 KTGZ/明文无损还原', () => {
    const file = tempFile()
    const db = ThreadDb.open(file, () => {})
    try {
      const entries: PositionedEntry[] = []
      for (let i = 0; i < 6; i++) {
        entries.push({
          pos: i,
          entry: {
            kind: 'agent',
            id: `a-${i}`,
            markdown: `第 ${i} 条包含中文与代码块的回复：${'性能排查样本-'.repeat(400)}`,
            attachments: [],
            streaming: false,
          },
        })
      }
      // 写入一条远超单分片阈值的超大条目，验证它独立成片而不丢数据。
      entries.push({
        pos: 6,
        entry: {
          kind: 'tool',
          id: 't-huge',
          title: 'Big command',
          toolKind: 'other',
          status: 'completed',
          content: [{ type: 'markdown', markdown: `${'HUGE_LINE_中文\n'.repeat(1500)}END_MARKER` }],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      })
      db.write('s-chunked', { head, entries })

      // 使用较小的 8 KiB 分片阈值强迫切分为多个分片。
      const encoded = db.loadEncoded('s-chunked', 8 * 1024)
      expect(encoded?.kind).toBe('raw')
      if (encoded?.kind === 'raw') {
        expect(encoded.payload.entryCount).toBe(entries.length)
        expect(encoded.payload.entryChunks.length).toBeGreaterThan(2)
        const decoder = new TextDecoder()
        const restored = encoded.payload.entryChunks.flatMap(
          (chunk) => JSON.parse(decoder.decode(chunk)) as PositionedEntry[],
        )
        expect(restored).toEqual(entries)
      }
    } finally {
      db.close()
    }
  })

  it('head、latestTurnReply 与 titleEntries 轻量查询与全量加载语义一致', () => {
    const file = tempFile()
    const db = ThreadDb.open(file, () => {})
    try {
      const entries: PositionedEntry[] = [
        {
          pos: 0,
          entry: { kind: 'user', id: 'u-0', content: [{ type: 'text', text: '开场问题' }] },
        },
        {
          pos: 1,
          entry: {
            kind: 'agent',
            id: 'a-0',
            markdown: '开场回答',
            attachments: [],
            streaming: false,
          },
        },
        {
          pos: 2,
          entry: {
            kind: 'tool',
            id: 't-0',
            title: 'Heavy tool',
            toolKind: 'other',
            status: 'completed',
            content: [{ type: 'markdown', markdown: 'tool-noise-'.repeat(3000) }],
            locations: [],
            permission: null,
            permissionResult: null,
          },
        },
        {
          pos: 3,
          entry: { kind: 'user', id: 'u-1', content: [{ type: 'text', text: '最新追问' }] },
        },
        {
          pos: 4,
          entry: {
            kind: 'agent',
            id: 'a-1',
            markdown: '第一段答复',
            attachments: [],
            streaming: false,
          },
        },
        { pos: 5, entry: { kind: 'thought', id: 'th-1', markdown: '中间思考', streaming: false } },
        {
          pos: 6,
          entry: {
            kind: 'agent',
            id: 'a-2',
            markdown: '第二段答复',
            attachments: [],
            streaming: false,
          },
        },
      ]
      db.write('s-light', { head, entries })

      expect(db.head('s-light')).toMatchObject({
        agentId: head.agentId,
        acpSessionId: head.acpSessionId,
      })
      expect(db.latestTurnReply('s-light')).toEqual({
        head,
        reply: '第一段答复\n\n第二段答复',
      })
      const titled = db.titleEntries('s-light')
      expect(titled?.entries.map((e) => e.id)).toEqual(['u-0', 'a-0', 'u-1', 'a-1', 'a-2'])

      // 最新一轮仅有新用户消息和工具而尚无回复时，必须返回 null（不回落到上一轮答复）。
      db.write('s-light', {
        head,
        entries: [
          { pos: 7, entry: { kind: 'user', id: 'u-2', content: [{ type: 'text', text: '继续' }] } },
          {
            pos: 8,
            entry: {
              kind: 'tool',
              id: 't-2',
              title: 'Run',
              toolKind: 'other',
              status: 'completed',
              content: [],
              locations: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
      })
      expect(db.latestTurnReply('s-light')?.reply).toBeNull()
    } finally {
      db.close()
    }
  })

  it('outputs 链接缓存按 updated_at 失效，mentions 倒序与含特殊字符路径均可准确命中', () => {
    const file = tempFile()
    const clock = 1_000
    const db = ThreadDb.open(
      file,
      () => {},
      () => clock,
    )
    try {
      db.write('s-opt', {
        head,
        entries: [
          {
            pos: 0,
            entry: {
              kind: 'agent',
              id: 'a-0',
              markdown: 'PR https://github.com/KettuAI/Kettu/pull/4423 and C:\\shots\\win.png',
              attachments: [],
              streaming: false,
            },
          },
        ],
      })
      const first = db.outputs('s-opt')
      expect(first?.outputs.references).toEqual(['https://github.com/KettuAI/Kettu/pull/4423'])
      // 二次查询命中缓存并保持一致
      expect(db.outputs('s-opt')?.outputs.references).toEqual([
        'https://github.com/KettuAI/Kettu/pull/4423',
      ])
      // 含反斜杠路径走 mentions 兜底路径、普通路径走 mentionsFast 均应准确命中
      expect(db.mentions('s-opt', 'C:\\shots\\win.png')).toBe(true)
      expect(db.mentions('s-opt', 'github.com/KettuAI/Kettu/pull/4423')).toBe(true)
      expect(db.mentions('s-opt', 'not-mentioned-anywhere')).toBe(false)

      // 写入新链接后（即便同毫秒 clock 不变，write 也会清缓存）立即看到最新链接
      db.write('s-opt', {
        head,
        entries: [
          {
            pos: 1,
            entry: {
              kind: 'agent',
              id: 'a-1',
              markdown: 'Issue https://github.com/KettuAI/Kettu/issues/4424',
              attachments: [],
              streaming: false,
            },
          },
        ],
      })
      expect(db.outputs('s-opt')?.outputs.references).toEqual([
        'https://github.com/KettuAI/Kettu/issues/4424',
        'https://github.com/KettuAI/Kettu/pull/4423',
      ])
    } finally {
      db.close()
    }
  })
})

describe('history', () => {
  const takeover = (id: string): ThreadEntry => ({
    kind: 'takeover',
    id,
    agentId: 'codex',
    turns: 1,
    omitted: 0,
    carried: '',
    after: null,
  })
  // Turn 1: u0, a steered message inside it; turn 2: u1 with a large tool output; a takeover;
  // turn 3: u2; turn 4: u3.
  const big = {
    ...tool('t1'),
    content: [{ type: 'markdown' as const, markdown: 'output '.repeat(6000) }],
  } as ThreadEntry
  const thread: PositionedEntry[] = [
    user('u0'),
    agent('a0'),
    user('s0', true),
    agent('a1'),
    user('u1'),
    big,
    agent('a2'),
    takeover('k0'),
    user('u2'),
    agent('a3'),
    user('u3'),
    agent('a4'),
  ].map((entry, pos) => ({ pos, entry }))

  it('reads only the turns asked for, numbered as the whole thread counts them', () => {
    const db = open()
    db.write('s1', { head, entries: thread })
    expect(db.history('s1', null, 2)).toEqual({
      head,
      total: 4,
      first: 3,
      agentId: 'codex',
      entries: thread.slice(8),
    })
    const middle = db.history('s1', 3, 1)
    expect(middle).toMatchObject({ total: 4, first: 2, agentId: null })
    expect(middle?.entries).toEqual(thread.slice(4, 8))
    expect(db.history('s1', 2, 5)?.entries.map((item) => item.entry.id)).toEqual([
      'u0',
      'a0',
      's0',
      'a1',
    ])
    expect(db.history('s1', 1, 5)).toMatchObject({ total: 4, entries: [] })
    expect(db.history('missing', null, 5)).toBeNull()
    db.close()
  })

  it('leaves out what an edit cut from the message it names', () => {
    const db = open()
    db.write('s1', { head, entries: thread })
    const cut = db.history('s1', null, 5, 'u2')
    expect(cut).toMatchObject({ total: 2, first: 1 })
    expect(cut?.entries.map((item) => item.entry.id)).toEqual(
      ids(thread.slice(0, 8).map((i) => i.entry)),
    )
    db.close()
  })
})

describe('byKind', () => {
  it('reads the entries of one kind, newest first', () => {
    const db = open()
    db.write('s1', { head, entries: turns(3, 1) })
    expect(db.byKind('s1', 'user')).toEqual({
      head,
      entries: [
        { pos: 8, entry: user('u2') },
        { pos: 4, entry: user('u1') },
        { pos: 0, entry: user('u0') },
      ],
    })
    expect(db.byKind('s1', 'plan')).toEqual({ head, entries: [] })
    expect(db.byKind('missing', 'user')).toBeNull()
    db.close()
  })
})

describe('window', () => {
  /** A window read as the host gets it, in chunks of 1 KiB. */
  async function windowOf(
    db: ThreadDb,
    sessionId: string,
    linkless = true,
  ): Promise<StoredWindow | null> {
    const encoded = db.windowEncoded(sessionId, linkless, 1024)
    if (!encoded) return null
    const thread =
      encoded.kind === 'parsed' ? encoded.thread : await decodeThreadLoad(encoded.payload, () => {})
    return thread as StoredWindow | null
  }
  const left = (entries: PositionedEntry[], from: number): [string, number][] =>
    entries.flatMap(({ pos, entry }) =>
      pos < from && LEFT_KINDS.includes(entry.kind) ? [[entry.id, pos] as [string, number]] : [],
    )
  const held = (entries: PositionedEntry[], from: number): PositionedEntry[] =>
    entries.filter(({ pos, entry }) => pos >= from || !LEFT_KINDS.includes(entry.kind))

  it('reads the recent turns whole and only the small entries before them', async () => {
    const db = open()
    // 200 turns of five entries: the PAGE_LIMIT-th entry back opens turn 100.
    const thread = turns(200, 2)
    const aside = [{ pos: 1000, entry: user('aside') }]
    db.write('s1', { head, entries: thread, setAside: aside })
    const from = thread.length - PAGE_LIMIT
    expect(await windowOf(db, 's1')).toEqual({
      head,
      session: EMPTY_SESSION,
      entries: held(thread, from),
      setAside: aside,
      from,
      left: left(thread, from),
    })
    expect(await windowOf(db, 'missing')).toBeNull()
    db.close()
  })

  it('reaches back WINDOW_TURNS turns, to the start of a turn, past PAGE_LIMIT entries', async () => {
    const db = open()
    // Turns of 303 entries: the last PAGE_LIMIT span two, so the window opens the one before.
    const thread = turns(5, 300)
    db.write('s1', { head, entries: thread })
    const from = 303 * (5 - WINDOW_TURNS)
    const read = await windowOf(db, 's1')
    expect(read?.from).toBe(from)
    expect(read?.entries).toEqual(held(thread, from))
    expect(read?.left).toEqual(left(thread, from))
    db.close()
  })

  it('reads the whole thread when it is short, or may still hold the links of #156', async () => {
    const db = open()
    const short = turns(10, 2)
    db.write('short', { head, entries: short })
    db.write('long', { head, entries: turns(200, 2) })
    expect(await windowOf(db, 'short')).toMatchObject({ from: 0, left: [], entries: short })
    // Written at 0, long before the links went.
    expect(await windowOf(db, 'long', false)).toMatchObject({ from: 0, left: [] })
    db.close()
    const later = ThreadDb.open(
      tempFile(),
      () => {},
      () => Date.UTC(2026, 11, 7),
    )
    later.write('long', { head, entries: turns(200, 2) })
    expect((await windowOf(later, 'long', false))?.from).toBe(1000 - PAGE_LIMIT)
    later.close()
  })
})

describe('schema v17 maintenance_state migration', () => {
  it('migrates a v16 database to v17 and persists maintenance state cleanly', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const legacy = new DatabaseSync(file)
    legacy.exec(`BEGIN; ${schemaAt(16)} PRAGMA user_version = 16; COMMIT;`)
    legacy.close()

    let now = 1_700_000_000_000
    const db = ThreadDb.open(
      file,
      (level, message) => logs.push({ level, message }),
      () => now,
    )
    expect(db.status).toBe('ok')
    expect(db.isWritable()).toBe(true)
    expect(db.maintenanceGet('diff_compaction_v1')).toBeNull()

    db.maintenanceSet('diff_compaction_v1', '{"status":"running"}')
    expect(db.maintenanceGet('diff_compaction_v1')).toEqual({
      value: '{"status":"running"}',
      updatedAt: 1_700_000_000_000,
    })

    now = 1_700_000_005_000
    db.maintenanceSet('diff_compaction_v1', '{"status":"done"}')
    expect(db.maintenanceGet('diff_compaction_v1')).toEqual({
      value: '{"status":"done"}',
      updatedAt: 1_700_000_005_000,
    })

    db.maintenanceDelete('diff_compaction_v1')
    expect(db.maintenanceGet('diff_compaction_v1')).toBeNull()
    db.close()

    const reader = ThreadDb.openReader(file, () => {})
    expect(reader.isWritable()).toBe(false)
    reader.maintenanceSet('ignored', 'value')
    expect(reader.maintenanceGet('ignored')).toBeNull()
    reader.close()

    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    check.close()
  })
})

describe('entries_by_kind query plans', () => {
  it('uses entries_by_kind without PRIMARY KEY scans or temp B-trees across all kind-filtered statements', () => {
    const file = tempFile()
    const db = open(file)
    const entries: PositionedEntry[] = [
      { pos: 0, entry: user('u0') },
      ...Array.from({ length: 40 }, (_, i) => ({ pos: i + 1, entry: tool(`t${i}`) })),
      {
        pos: 41,
        entry: {
          kind: 'artifact',
          id: 'art-entry-1',
          artifactId: 'art_1',
          title: 'Report',
          version: 1,
          action: 'create',
          writes: 1,
          after: null,
        },
      },
      {
        pos: 42,
        entry: {
          kind: 'plan',
          id: 'plan-1',
          items: [{ content: 'ship it', status: 'in_progress', priority: 'high' }],
        },
      },
      { pos: 43, entry: agent('see https://github.com/KettuAI/Kettu/pull/1') },
      { pos: 44, entry: turnEnd('end0') },
      {
        pos: 45,
        entry: {
          kind: 'takeover',
          id: 'tk-1',
          agentId: 'codex',
          turns: 1,
          omitted: 0,
          carried: '',
          after: null,
        },
      },
      { pos: 46, entry: user('u1') },
      { pos: 47, entry: agent('second reply') },
      { pos: 48, entry: turnEnd('end1') },
    ]
    db.write('s1', { head, entries })
    db.write('s2', { head, entries: turns(3, 5) })

    const indexedStatements = [
      'ofKind',
      'latestPlan',
      'userMessages',
      'artifactWrites',
      'lastTurnMs',
      'turnStarts',
      'linkingReplies',
      'lastReply',
      'turnUsageCosts',
      'largeToolEntries',
      'uncompressedEntries',
    ] as const

    const assertPlans = (conn: ThreadDb, label: string) => {
      const costs = conn.explainQueryPlan('hasTakeover')
      expect(costs.join(' '), label).toContain(
        'SEARCH entries USING COVERING INDEX entries_by_kind (session_id=? AND kind=?)',
      )
      expect(conn.explainQueryPlan('providerNotices').join(' '), label).toContain(
        'SEARCH entries USING INDEX entries_by_kind (session_id=? AND kind=?)',
      )
      expect(costs.join(' '), label).not.toMatch(/SCAN entries|USING PRIMARY KEY/)
      for (const name of indexedStatements) {
        const plan = conn.explainQueryPlan(name)
        expect(plan.length, `${label}:${name} plan`).toBeGreaterThan(0)
        expect(
          plan.some((line) =>
            /USING INDEX entries_by_kind \(session_id=\? AND kind=\?(?: AND pos>\?)?\)/.test(line),
          ),
          `${label}:${name} should use entries_by_kind, got: ${plan.join(' | ')}`,
        ).toBe(true)
        expect(
          plan.some((line) => /\b(?:entries|e)\s+USING PRIMARY KEY/.test(line)),
          `${label}:${name} must not scan entries via PRIMARY KEY, got: ${plan.join(' | ')}`,
        ).toBe(false)
        expect(
          plan.some((line) => /USE TEMP B-TREE FOR ORDER BY/.test(line)),
          `${label}:${name} must not sort via temp B-tree, got: ${plan.join(' | ')}`,
        ).toBe(false)
      }
    }

    assertPlans(db, 'writer')

    // Functional sanity check on reader and writer for the updated queries.
    const reader = ThreadDb.openReader(file, () => {})
    assertPlans(reader, 'reader')

    expect(reader.outline('s1')?.entries.map((item) => item.entryId)).toEqual(['u0', 'u1'])
    const storedOutputs = reader.outputs('s1')
    expect(storedOutputs?.outputs.artifacts).toEqual([{ id: 'art_1', title: 'Report' }])
    expect(storedOutputs?.outputs.turnMs).toBe(1)
    expect(storedOutputs?.outputs.plan?.[0]?.content).toBe('ship it')
    expect(reader.byKind('s1', 'artifact')?.entries.map((e) => e.pos)).toEqual([41])
    const history = reader.history('s1', null, 1)
    expect(history).toMatchObject({ total: 2, first: 2, agentId: 'codex' })
    expect(history?.entries.map((e) => e.pos)).toEqual([46, 47, 48])

    reader.close()
    db.close()
  })
})

describe('messagesIn', () => {
  it('returns searchable text for entries with >32 KB audio and video blob refs', () => {
    const file = tempFile()
    const db = open(file)
    const audioBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 64, 0x31)
    const audioBase64 = audioBytes.toString('base64')
    const audioHash = createHash('sha256').update(audioBytes).digest('hex')
    const videoBytes = Buffer.alloc(INLINE_MEDIA_LIMIT + 64, 0x42)
    const videoBase64 = videoBytes.toString('base64')
    const videoHash = createHash('sha256').update(videoBytes).digest('hex')

    const entries: PositionedEntry[] = [
      {
        pos: 0,
        entry: {
          kind: 'user',
          id: 'u-audio',
          content: [
            { type: 'text', text: 'USER_AUDIO_SEARCH_TOKEN please review voice note' },
            {
              type: 'ref',
              ref: {
                kind: 'audio',
                mimeType: 'audio/wav',
                data: audioBase64,
                size: audioBytes.byteLength,
                name: 'voice-memo.wav',
              },
            },
          ],
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'user',
          id: 'u-video',
          content: [
            { type: 'text', text: 'USER_VIDEO_SEARCH_TOKEN check screen clip' },
            {
              type: 'ref',
              ref: {
                kind: 'video',
                mimeType: 'video/mp4',
                data: videoBase64,
                size: videoBytes.byteLength,
                name: null,
              },
            },
          ],
        },
      },
      {
        pos: 2,
        entry: {
          kind: 'agent',
          id: 'a-media',
          markdown: 'AGENT_MEDIA_SEARCH_TOKEN attached recording',
          attachments: [
            {
              kind: 'audio',
              mimeType: 'audio/mpeg',
              data: audioBase64,
              size: audioBytes.byteLength,
              name: 'reply-audio.mp3',
            },
            {
              kind: 'video',
              mimeType: 'video/mp4',
              data: videoBase64,
              size: videoBytes.byteLength,
              name: 'reply-video.mp4',
            },
          ],
          streaming: false,
        },
      },
      {
        pos: 3,
        entry: {
          ...(tool('t-media') as Extract<ThreadEntry, { kind: 'tool' }>),
          title: 'Capture media',
          content: [
            { type: 'markdown', markdown: 'TOOL_MEDIA_SEARCH_TOKEN captured files' },
            {
              type: 'ref',
              ref: {
                kind: 'audio',
                mimeType: 'audio/ogg',
                data: audioBase64,
                size: audioBytes.byteLength,
                name: 'capture-audio-clip.ogg',
              },
            },
            {
              type: 'ref',
              ref: {
                kind: 'video',
                mimeType: 'video/webm',
                data: videoBase64,
                size: videoBytes.byteLength,
                name: 'capture-video-clip.webm',
              },
            },
          ],
        },
      },
    ]

    db.write('s-media-search', { head, entries })

    // Verify stored SQLite rows actually hold `blob` refs without inline `data`.
    const raw = new DatabaseSync(file)
    const rawOf = (id: string): string =>
      String(
        raw
          .prepare('SELECT json FROM entries WHERE session_id = ? AND entry_id = ?')
          .get('s-media-search', id)!.json,
      )
    expect(rawOf('u-audio')).toContain(`"blob":"${audioHash}"`)
    expect(rawOf('u-audio')).not.toContain('"data"')
    expect(rawOf('u-video')).toContain(`"blob":"${videoHash}"`)
    expect(rawOf('u-video')).not.toContain('"data"')
    expect(rawOf('a-media')).toContain(`"blob":"${audioHash}"`)
    expect(rawOf('a-media')).toContain(`"blob":"${videoHash}"`)
    expect(rawOf('a-media')).not.toContain('"data"')
    expect(rawOf('t-media')).toContain(`"blob":"${audioHash}"`)
    expect(rawOf('t-media')).toContain(`"blob":"${videoHash}"`)
    expect(rawOf('t-media')).not.toContain('"data"')

    // Insert malformed stored audio/video refs (missing both data and blob, or empty blob)
    // and ensure messagesIn() still rejects them while returning valid blob-ref entries.
    const insertRaw = raw.prepare(
      'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
    )
    insertRaw.run(
      's-media-search',
      4,
      4,
      'u-bad-missing',
      'user',
      JSON.stringify({
        kind: 'user',
        id: 'u-bad-missing',
        content: [
          { type: 'text', text: 'SHOULD_BE_REJECTED_MISSING' },
          {
            type: 'ref',
            ref: { kind: 'audio', mimeType: 'audio/wav', size: 100, name: 'bad.wav' },
          },
        ],
      }),
    )
    insertRaw.run(
      's-media-search',
      5,
      5,
      'u-bad-empty-blob',
      'user',
      JSON.stringify({
        kind: 'user',
        id: 'u-bad-empty-blob',
        content: [
          { type: 'text', text: 'SHOULD_BE_REJECTED_EMPTY' },
          {
            type: 'ref',
            ref: { kind: 'video', mimeType: 'video/mp4', blob: '', size: 100, name: 'bad.mp4' },
          },
        ],
      }),
    )
    raw.close()

    const indexed = db.messagesIn('s-media-search', 0, 10)
    expect(indexed.map((m) => ({ pos: m.pos, entryId: m.entryId, role: m.role }))).toEqual([
      { pos: 0, entryId: 'u-audio', role: 'user' },
      { pos: 1, entryId: 'u-video', role: 'user' },
      { pos: 2, entryId: 'a-media', role: 'agent' },
      { pos: 3, entryId: 't-media', role: 'agent' },
    ])
    expect(indexed[0]?.text).toBe('USER_AUDIO_SEARCH_TOKEN please review voice note')
    expect(indexed[1]?.text).toBe('USER_VIDEO_SEARCH_TOKEN check screen clip')
    expect(indexed[2]?.text).toBe('AGENT_MEDIA_SEARCH_TOKEN attached recording')
    expect(indexed[3]?.global).toBe(false)
    expect(indexed[3]?.text).toContain('TOOL_MEDIA_SEARCH_TOKEN captured files')
    expect(indexed[3]?.text).toContain('capture-audio-clip.ogg')
    expect(indexed[3]?.text).toContain('capture-video-clip.webm')

    db.close()
  })

  it('repairs null, missing, or empty entry IDs in entries and set_aside without violating NOT NULL (#8539)', () => {
    const file = tempFile()
    const warnings: string[] = []
    const db = ThreadDb.open(file, (level, message) => {
      if (level === 'warn') warnings.push(message)
    })

    const nullAgent = {
      kind: 'agent' as const,
      id: null as unknown as string,
      markdown: 'FIRST_NULL_ID_REPLY',
      attachments: [],
      streaming: false,
    }
    const emptyAgent = {
      kind: 'agent' as const,
      id: '',
      markdown: 'EMPTY_ID_REPLY',
      attachments: [],
      streaming: false,
    }
    const nullAside = {
      kind: 'agent' as const,
      id: null as unknown as string,
      markdown: 'SET_ASIDE_NULL_ID_REPLY',
      attachments: [],
      streaming: false,
    }

    // Existing row already holding `recovered:1` exercises collision avoidance.
    const firstNormalized = db.writeNormalized('s-null-id', {
      head,
      entries: [
        { pos: 0, entry: user('u0') },
        { pos: 1, entry: nullAgent },
        { pos: 2, entry: { ...emptyAgent, id: 'recovered:1' } },
        { pos: 3, entry: emptyAgent },
      ],
      setAside: [{ pos: 4, entry: nullAside }],
    })
    expect(firstNormalized).not.toBeNull()
    expect(firstNormalized?.map((item) => item.entry.id)).toEqual([
      'u0',
      'recovered:1#2',
      'recovered:1',
      'recovered:3',
    ])

    // Subsequent update at the same pos with a still-null id reuses its persisted entry_id cleanly.
    const secondNormalized = db.writeNormalized('s-null-id', {
      head,
      entries: [{ pos: 1, entry: { ...nullAgent, markdown: 'UPDATED_NULL_ID_REPLY' } }],
    })
    expect(secondNormalized?.map((item) => item.entry.id)).toEqual(['recovered:1#2'])

    const loaded = db.load('s-null-id')
    expect(loaded).not.toBeNull()
    expect(loaded!.entries.map((item) => [item.pos, item.entry.id])).toEqual([
      [0, 'u0'],
      [1, 'recovered:1#2'],
      [2, 'recovered:1'],
      [3, 'recovered:3'],
    ])
    expect(loaded!.entries[1]!.entry).toMatchObject({
      kind: 'agent',
      id: 'recovered:1#2',
      markdown: 'UPDATED_NULL_ID_REPLY',
    })
    expect(loaded!.setAside).toHaveLength(1)
    expect(loaded!.setAside[0]!.entry).toMatchObject({
      kind: 'agent',
      id: 'recovered:aside:4',
      markdown: 'SET_ASIDE_NULL_ID_REPLY',
    })

    const indexed = db.messagesIn('s-null-id', 0, 10)
    expect(indexed.map((item) => item.entryId)).toContain('recovered:1#2')
    expect(indexed.map((item) => item.entryId)).toContain('recovered:3')
    expect(warnings.some((w) => w.includes('Entry at pos 1'))).toBe(true)
    expect(warnings.some((w) => w.includes('Set-aside entry at pos 4'))).toBe(true)

    db.close()
  })
})

describe('migration v17 to v18 (artifact comment batches)', () => {
  it('migrates cleanly while keeping legacy resolved threads resolved and legacy open threads open', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(17)} PRAGMA user_version = 17; COMMIT;`)
    raw
      .prepare(
        `INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at)
         VALUES ('art_v17', '/p', 'Legacy', 1, 's1', 10, 10)`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO artifact_versions (artifact_id, n, created_at, author, note, pages, size)
         VALUES ('art_v17', 1, 10, 's1', 'v1', 1, 5)`,
      )
      .run()
    const anchor = JSON.stringify({
      version: 1,
      path: 'index.html',
      page: null,
      offset: 0,
      tag: 'p',
      text: 'Hi',
      missing: false,
    })
    raw
      .prepare(
        `INSERT INTO artifact_threads (artifact_id, id, anchor, created_at, resolved_at, sent_at, sent_to)
         VALUES
           ('art_v17', 'thr_legacy_resolved', ?, 11, 20, 15, 's1'),
           ('art_v17', 'thr_legacy_open', ?, 12, NULL, NULL, NULL)`,
      )
      .run(anchor, anchor)
    raw
      .prepare(
        `INSERT INTO artifact_comments (artifact_id, thread_id, n, person, session_id, body, created_at, sent_at, sent_to)
         VALUES
           ('art_v17', 'thr_legacy_resolved', 0, 'owner', NULL, 'Old fixed', 11, 15, 's1'),
           ('art_v17', 'thr_legacy_open', 0, 'owner', NULL, 'Still draft', 12, NULL, NULL)`,
      )
      .run()
    raw.close()

    const db = open(file)
    expect(db.status).toBe('ok')
    const threads = db.artifactThreads({ id: 'art_v17', project: null })
    const legacyResolved = threads.find((t) => t.id === 'thr_legacy_resolved')
    const legacyOpen = threads.find((t) => t.id === 'thr_legacy_open')
    expect(legacyResolved?.resolvedAt).toBe(20)
    expect(legacyResolved?.changedAt ?? null).toBeNull()
    expect(legacyResolved?.batchId ?? null).toBeNull()
    expect(legacyOpen).toMatchObject({ resolvedAt: null, sentAt: null })
    expect(legacyOpen?.changedAt ?? null).toBeNull()
    expect(legacyOpen?.batchId ?? null).toBeNull()
    expect(db.commentBatchCall({ name: 'commentBatches', params: { id: 'art_v17' } })).toEqual([])
    db.close()

    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    check.close()
  })
})

describe('migration v18 to v19 (per-batch comment ownership, #11456)', () => {
  it('migrates cleanly and settles legacy v18 batches without clearing later batches on the same thread', () => {
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(18)} PRAGMA user_version = 18; COMMIT;`)
    raw
      .prepare(
        `INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at)
         VALUES ('art_v18', '/p', 'Legacy v18', 1, 's1', 5, 5)`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO artifact_versions (artifact_id, n, created_at, author, note, pages, size)
         VALUES ('art_v18', 1, 5, 's1', 'v1', 1, 5)`,
      )
      .run()
    const anchor = JSON.stringify({
      version: 1,
      path: 'index.html',
      page: null,
      offset: 0,
      tag: 'p',
      text: 'Hi',
      missing: false,
    })
    raw
      .prepare(
        `INSERT INTO artifact_threads (artifact_id, id, anchor, created_at, resolved_at, sent_at, sent_to, batch_id)
         VALUES ('art_v18', 'thr_v18', ?, 5, NULL, 20, 's1', 'bat_v18_2')`,
      )
      .run(anchor)
    raw
      .prepare(
        `INSERT INTO artifact_comments (artifact_id, thread_id, n, person, session_id, body, created_at, sent_at, sent_to)
         VALUES
           ('art_v18', 'thr_v18', 0, 'owner', NULL, 'First', 8, 10, 's1'),
           ('art_v18', 'thr_v18', 1, 'owner', NULL, 'Second', 15, 20, 's1')`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO artifact_comment_batches (artifact_id, id, sent_by, session_id, note, before_version, after_version, status, created_at)
         VALUES
           ('art_v18', 'bat_v18_1', 'owner', 's1', NULL, 1, NULL, 'queued', 10),
           ('art_v18', 'bat_v18_2', 'owner', 's1', NULL, 1, NULL, 'queued', 20)`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO artifact_comment_batch_items (artifact_id, batch_id, seq, thread_id, outcome, changed_version, updated_at)
         VALUES
           ('art_v18', 'bat_v18_1', 0, 'thr_v18', 'queued', NULL, 10),
           ('art_v18', 'bat_v18_2', 0, 'thr_v18', 'queued', NULL, 20)`,
      )
      .run()
    raw.close()

    const db = open(file)
    expect(db.status).toBe('ok')
    db.commentBatchCall({
      name: 'settleCommentBatch',
      params: { id: 'art_v18', batchId: 'bat_v18_1', status: 'stopped', at: 25 },
    })
    const [thread] = db.artifactThreads({ id: 'art_v18', project: null })
    expect(thread?.batchId).toBe('bat_v18_2')
    expect(thread?.comments.map((c) => c.sentAt)).toEqual([null, 20])
    db.close()

    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    check.close()
  })
})
