import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { queryWords } from '@shared/search-fold'
import { INDEX_FILE, INDEX_FORMAT, SearchIndex } from './index'
import type { IndexedMessage } from './messages'

const dirs: string[] = []
const logs: { level: string; message: string }[] = []
const log = (level: 'info' | 'warn' | 'error', message: string): void => {
  logs.push({ level, message })
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  logs.length = 0
})

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-search-index-'))
  dirs.push(dir)
  return path.join(dir, INDEX_FILE)
}

const message = (pos: number, text: string, role: 'user' | 'agent' = 'agent'): IndexedMessage => ({
  pos,
  entryId: `e${pos}`,
  role,
  text,
})

/** Puts messages into a session and marks it current at `at`. */
function fill(index: SearchIndex, sessionId: string, at: number, messages: IndexedMessage[]): void {
  index.replace(sessionId, messages, at)
}

const find = (index: SearchIndex, query: string) =>
  index.find(queryWords(query)).map((c) => [c.sessionId, c.pos, c.matches])

describe.each([{ fts: true }, { fts: false }])('the search index (fts: $fts)', ({ fts }) => {
  const open = (file = tempFile()): SearchIndex => SearchIndex.open(file, log, { fts })

  it('matches every word within one message, ignoring case and accents', () => {
    const index = open()
    expect(index.hasFts).toBe(fts)
    fill(index, 's1', 10, [
      message(0, 'Fix the CAFÉ menu', 'user'),
      message(1, 'The menu of the cafe is fixed'),
      message(2, 'thanks, the menu looks right', 'user'),
    ])
    fill(index, 's2', 20, [message(0, 'Nothing else about the topic')])
    expect(find(index, 'cafe menu')).toEqual([['s1', 1, 2]])
    expect(find(index, 'MENU')).toEqual([['s1', 2, 3]])
    // The words of one query may sit in different messages of a session, but not in one message.
    expect(find(index, 'thanks fixed')).toEqual([])
    expect(find(index, 'zzzqqq')).toEqual([])
    expect(index.find([])).toEqual([])
    index.close()
  })

  it('lists the messages of one session that hold every word, oldest first', () => {
    const index = open()
    fill(index, 's1', 10, [
      message(0, 'Fix the CAFÉ menu', 'user'),
      message(1, 'Nothing here'),
      message(2, 'The menu of the cafe is fixed'),
      message(5, '搜索会话里的内容'),
    ])
    fill(index, 's2', 20, [message(0, 'another menu with a cafe')])
    expect(index.findIn('s1', ['cafe', 'menu'], 10)).toEqual({
      matches: [
        { pos: 0, entryId: 'e0', role: 'user', occurrences: 2 },
        { pos: 2, entryId: 'e2', role: 'agent', occurrences: 2 },
      ],
      capped: false,
    })
    // Words of one or two characters are found too, and another session's messages are not.
    expect(index.findIn('s1', ['会话'], 10).matches.map((m) => m.pos)).toEqual([5])
    expect(index.findIn('s1', ['cafe', 'thanks'], 10).matches).toEqual([])
    expect(index.findIn('missing', ['cafe'], 10).matches).toEqual([])
    expect(index.findIn('s1', [], 10)).toEqual({ matches: [], capped: false })
    index.close()
  })

  it('counts every occurrence per matching message across CJK, case/accents, and multi-word queries', () => {
    const index = open()
    fill(index, 's1', 10, [
      message(0, '第一次失效后重试，第二次失效并记录，第三次失效需要排查'),
      message(1, 'The MENU at the café lists a second Cafe menu'),
      message(2, 'foobar and FOO again'),
      { ...message(3, 'tool log: 失效 -> 失效'), global: false },
    ])

    // Single CJK keyword repeated across one long reply and one in-session tool entry.
    expect(index.findIn('s1', queryWords('失效'), 10)).toEqual({
      matches: [
        { pos: 0, entryId: 'e0', role: 'agent', occurrences: 3 },
        { pos: 3, entryId: 'e3', role: 'agent', occurrences: 2 },
      ],
      capped: false,
    })

    // Multi-word query with case and accent folding counts each word occurrence.
    expect(index.findIn('s1', queryWords('Cafe MENU'), 10)).toEqual({
      matches: [{ pos: 1, entryId: 'e1', role: 'agent', occurrences: 4 }],
      capped: false,
    })

    // Duplicate query words do not double-count, and overlapping distinct words merge into one span.
    expect(index.findIn('s1', queryWords('foo foo'), 10).matches).toEqual([
      { pos: 2, entryId: 'e2', role: 'agent', occurrences: 2 },
    ])
    expect(index.findIn('s1', queryWords('foo foobar'), 10).matches).toEqual([
      { pos: 2, entryId: 'e2', role: 'agent', occurrences: 2 },
    ])
    index.close()
  })

  it('keeps in-session-only rows out of global search while transitioning global flags cleanly', () => {
    const index = open()
    fill(index, 's1', 10, [
      message(0, 'Discuss migration strategy', 'user'),
      { ...message(1, 'bash output ENOENT_MARKER'), global: false },
      message(2, 'Plan card BLUEPRINT_MARKER'),
    ])

    // Both plan card and ordinary tool output are found inside the session.
    expect(index.findIn('s1', ['enoent_marker'], 10).matches.map((m) => m.pos)).toEqual([1])
    expect(index.findIn('s1', ['blueprint_marker'], 10).matches.map((m) => m.pos)).toEqual([2])
    // Global search includes plan cards but omits ordinary tool rows.
    expect(find(index, 'BLUEPRINT_MARKER')).toEqual([['s1', 2, 1]])
    expect(find(index, 'ENOENT_MARKER')).toEqual([])

    // Promoting an in-session row to global (e.g., a tool call turning into a plan card)
    // adds it to FTS, and demoting removes it cleanly without corrupting FTS triggers.
    index.apply(
      's1',
      { upserts: [{ ...message(1, 'Promoted plan PROMOTED_TOKEN'), global: true }], removed: [] },
      { from: 10, to: 11 },
    )
    expect(find(index, 'PROMOTED_TOKEN')).toEqual([['s1', 1, 1]])
    expect(index.findIn('s1', ['promoted_token'], 10).matches.map((m) => m.pos)).toEqual([1])

    index.apply(
      's1',
      { upserts: [{ ...message(1, 'Demoted tool DEMOTED_TOKEN'), global: false }], removed: [] },
      { from: 11, to: 12 },
    )
    expect(find(index, 'PROMOTED_TOKEN')).toEqual([])
    expect(find(index, 'DEMOTED_TOKEN')).toEqual([])
    expect(index.findIn('s1', ['demoted_token'], 10).matches.map((m) => m.pos)).toEqual([1])

    index.apply('s1', { upserts: [], removed: [1] }, { from: 12, to: 13 })
    expect(index.findIn('s1', ['demoted_token'], 10).matches).toEqual([])
    index.close()
  })

  it('omits uncompressed text on global=0 rows while preserving findIn, transitions, and no-op upserts', () => {
    const file = tempFile()
    const index = open(file)
    const toolText = 'Ordinary Tool Output CAFÉ ENOENT_MARKER '.repeat(80)
    const replyText = 'Conversational Reply CAFÉ BLUEPRINT_MARKER'
    fill(index, 's1', 10, [{ ...message(0, toolText), global: false }, message(1, replyText)])

    // Verify in-session find works on global=0 rows, while global search skips them and preserves
    // original mixed-case/accented snippets on global=1 rows.
    expect(index.findIn('s1', queryWords('cafe enoent_marker'), 10)).toEqual({
      matches: [{ pos: 0, entryId: 'e0', role: 'agent', occurrences: 160 }],
      capped: false,
    })
    expect(find(index, 'ENOENT_MARKER')).toEqual([])
    expect(find(index, 'BLUEPRINT_MARKER')).toEqual([['s1', 1, 1]])
    expect(index.snippets(queryWords('cafe'), [{ sessionId: 's1', pos: 1 }])[0]?.snippet).toContain(
      'Conversational Reply CAFÉ',
    )
    // Defensive fallback if snippets() is ever asked for a global=0 row.
    expect(
      index.snippets(queryWords('enoent'), [{ sessionId: 's1', pos: 0 }])[0]?.snippet,
    ).toContain('enoent_marker')
    index.close()

    // Inspect SQLite rows directly: global=0 stores empty text, global=1 stores verbatim text.
    const probe = new DatabaseSync(file)
    const rows = probe
      .prepare('SELECT pos, global, text, length(folded) AS folded_len FROM message ORDER BY pos')
      .all() as Array<{ pos: number; global: number; text: string; folded_len: number }>
    expect(rows).toEqual([
      { pos: 0, global: 0, text: '', folded_len: expect.any(Number) },
      { pos: 1, global: 1, text: replyText, folded_len: expect.any(Number) },
    ])
    expect(rows[0]!.folded_len).toBeGreaterThan(2_000)

    // Audit UPDATEs to confirm re-upserting an identical global=0 row is a no-op.
    probe.exec(`
      CREATE TABLE global0_audit (n INTEGER NOT NULL);
      INSERT INTO global0_audit VALUES (0);
      CREATE TRIGGER audit_global0_update AFTER UPDATE ON message BEGIN
        UPDATE global0_audit SET n = n + 1;
      END;
    `)
    probe.close()

    const reopened = open(file)
    reopened.apply(
      's1',
      { upserts: [{ ...message(0, toolText), global: false }], removed: [] },
      { from: 10, to: 11 },
    )
    reopened.close()

    const checkNoop = new DatabaseSync(file)
    expect(Number(checkNoop.prepare('SELECT n FROM global0_audit').get()!.n)).toBe(0)
    checkNoop.close()

    // Promoting global=0 -> global=1 restores text; demoting global=1 -> global=0 clears text.
    const toggled = open(file)
    toggled.apply(
      's1',
      { upserts: [{ ...message(0, 'Promoted Plan CAFÉ'), global: true }], removed: [] },
      { from: 11, to: 12 },
    )
    expect(find(toggled, 'promoted plan')).toEqual([['s1', 0, 1]])
    expect(
      toggled.snippets(queryWords('promoted'), [{ sessionId: 's1', pos: 0 }])[0]?.snippet,
    ).toBe('Promoted Plan CAFÉ')
    toggled.apply(
      's1',
      { upserts: [{ ...message(0, 'Demoted Tool CAFÉ'), global: false }], removed: [] },
      { from: 12, to: 13 },
    )
    expect(find(toggled, 'promoted')).toEqual([])
    expect(find(toggled, 'demoted')).toEqual([])
    expect(toggled.findIn('s1', queryWords('demoted cafe'), 10).matches.map((m) => m.pos)).toEqual([
      0,
    ])
    toggled.close()

    const afterDemote = new DatabaseSync(file)
    const demotedRow = afterDemote
      .prepare('SELECT global, text, folded FROM message WHERE session_id = ? AND pos = 0')
      .get('s1') as { global: number; text: string; folded: string }
    afterDemote.close()
    expect(demotedRow).toEqual({ global: 0, text: '', folded: 'demoted tool cafe' })
  })

  it('keeps the newest matches of a session when there are more than the limit', () => {
    const index = open()
    fill(
      index,
      's1',
      10,
      Array.from({ length: 5 }, (_, pos) => message(pos, `same word ${pos}`)),
    )
    const found = index.findIn('s1', ['word'], 3)
    expect(found.capped).toBe(true)
    expect(found.matches.map((m) => m.pos)).toEqual([2, 3, 4])
    expect(index.findIn('s1', ['word'], 5).capped).toBe(false)
    index.close()
  })

  it('finds short words and words of any script', () => {
    const index = open()
    fill(index, 's1', 10, [
      message(0, '搜索会话里的内容', 'user'),
      message(1, '令牌唯一性需要测试'),
      message(2, '한글 검색을 합니다'),
    ])
    // Two characters have no trigram, three or more do; both find the text.
    expect(find(index, '令牌')).toEqual([['s1', 1, 1]])
    expect(find(index, '令牌唯')).toEqual([['s1', 1, 1]])
    expect(find(index, '内容')).toEqual([['s1', 0, 1]])
    expect(find(index, '검색')).toEqual([['s1', 2, 1]])
    expect(find(index, '검색을')).toEqual([['s1', 2, 1]])
    // A long word and a short one in the same message.
    expect(find(index, '令牌 测试')).toEqual([['s1', 1, 1]])
    expect(find(index, '令牌 内容')).toEqual([])
    // Quotes and operators in a query are text.
    expect(find(index, '"a" OR b')).toEqual([])
    index.close()
  })

  it('returns the latest message and the number of messages per session, newest session first', () => {
    const index = open()
    fill(index, 'older', 10, [message(0, 'deploy now'), message(1, 'deploy later')])
    fill(index, 'newer', 30, [message(5, 'we deploy')])
    fill(index, 'middle', 20, [message(2, 'deploy'), message(3, 'no'), message(9, 'deploy done')])
    expect(find(index, 'deploy')).toEqual([
      ['newer', 5, 1],
      ['middle', 9, 2],
      ['older', 1, 2],
    ])
    index.close()
  })

  it('applies changes, and moves the mark only from the mark the session was at', () => {
    const index = open()
    // A session the write created gets its mark.
    index.apply('s1', { upserts: [message(0, 'first words')], removed: [] }, { from: null, to: 5 })
    expect(index.mark('s1')).toBe(5)
    index.apply('s1', { upserts: [message(1, 'second words')], removed: [] }, { from: 5, to: 6 })
    expect(index.mark('s1')).toBe(6)
    // The session was behind: the messages go in, the mark stays so a reconcile reads it again.
    index.apply('s1', { upserts: [message(2, 'third words')], removed: [] }, { from: 8, to: 9 })
    expect(index.mark('s1')).toBe(6)
    expect(find(index, 'words')).toEqual([['s1', 2, 3]])
    // A position that holds no message now loses its row.
    index.apply('s1', { upserts: [], removed: [0, 1] }, { from: 6, to: 7 })
    expect(find(index, 'words')).toEqual([['s1', 2, 1]])
    // A changed message is found by what it says now.
    index.apply('s1', { upserts: [message(2, 'edited text')], removed: [] }, { from: 7, to: 8 })
    expect(find(index, 'third')).toEqual([])
    expect(find(index, 'edited')).toEqual([['s1', 2, 1]])
    // Passing mark = null applies changes without moving source.updated_at.
    index.apply('s1', { upserts: [message(3, 'deferred sibling')], removed: [] }, null)
    expect(index.mark('s1')).toBe(8)
    expect(find(index, 'sibling')).toEqual([['s1', 3, 1]])
    // Cutting from pos 2 drops pos >= 2 before inserting the replacement at pos 2.
    index.apply(
      's1',
      { upserts: [message(2, 'cut replacement')], removed: [], cut: 2 },
      { from: 8, to: 9 },
    )
    expect(index.mark('s1')).toBe(9)
    expect(find(index, 'sibling')).toEqual([])
    expect(find(index, 'edited')).toEqual([])
    expect(find(index, 'replacement')).toEqual([['s1', 2, 1]])
    index.close()
  })

  it('skips FTS and row rewrites when upserting an identical message', () => {
    const file = tempFile()
    const index = open(file)
    index.apply(
      's1',
      { upserts: [message(0, 'unchanged payload')], removed: [] },
      { from: null, to: 1 },
    )
    index.close()

    const probe = new DatabaseSync(file)
    probe.exec(`
      CREATE TABLE update_audit (n INTEGER NOT NULL);
      INSERT INTO update_audit VALUES (0);
      CREATE TRIGGER audit_message_update AFTER UPDATE ON message BEGIN
        UPDATE update_audit SET n = n + 1;
      END;
    `)
    probe.close()

    const reopened = open(file)
    reopened.apply(
      's1',
      { upserts: [message(0, 'unchanged payload')], removed: [] },
      { from: 1, to: 2 },
    )
    reopened.apply(
      's1',
      { upserts: [message(0, 'changed payload')], removed: [] },
      { from: 2, to: 3 },
    )
    reopened.close()

    const check = new DatabaseSync(file)
    const updates = Number(check.prepare('SELECT n FROM update_audit').get()!.n)
    check.close()
    expect(updates).toBe(1)
  })

  it('replaces and removes whole sessions', () => {
    const index = open()
    fill(index, 's1', 1, [message(0, 'alpha beta')])
    fill(index, 's2', 2, [message(0, 'alpha gamma')])
    fill(index, 's1', 3, [message(0, 'delta only')])
    expect(find(index, 'alpha')).toEqual([['s2', 0, 1]])
    expect(find(index, 'delta')).toEqual([['s1', 0, 1]])
    index.remove(['s2'])
    expect(find(index, 'alpha')).toEqual([])
    expect([...index.marks()]).toEqual([['s1', 3]])
    // Read in again: cleared rows come back, idempotently.
    index.clear('s1')
    expect(find(index, 'delta')).toEqual([])
    index.add('s1', [message(0, 'delta only')])
    index.add('s1', [message(0, 'delta only')])
    expect(find(index, 'delta')).toEqual([['s1', 0, 1]])
    index.close()
  })

  it('shows the text around the first word, on one line, cut at both ends', () => {
    const index = open()
    const text = `${'intro '.repeat(30)}the needle is here\n\n  and ${'tail '.repeat(60)}`
    fill(index, 's1', 1, [message(4, text, 'user')])
    const [snippet] = index.snippets(queryWords('NEEDLE'), [{ sessionId: 's1', pos: 4 }])
    expect(snippet).toMatchObject({ sessionId: 's1', pos: 4, entryId: 'e4', role: 'user' })
    expect(snippet!.snippet.startsWith('…')).toBe(true)
    expect(snippet!.snippet.endsWith('…')).toBe(true)
    expect(snippet!.snippet).toContain('needle is here and tail')
    expect(snippet!.snippet).not.toMatch(/\s{2}|\n/)
    expect(index.snippets(queryWords('needle'), [{ sessionId: 's1', pos: 99 }])).toEqual([])
    index.close()
  })

  it('matches Greek final sigma across fresh and pre-existing folded index rows', () => {
    const file = tempFile()
    const index = open(file)
    fill(index, 's1', 10, [
      message(0, 'ΤΟ ΤΕΛΟΣ ΕΔΩ', 'user'),
      message(1, 'αυτό είναι το τέλος της διαδρομής', 'agent'),
      message(2, 'ΟΔΟΣ και οδός', 'agent'),
    ])
    expect(find(index, 'τέλος')).toEqual([['s1', 1, 2]])
    expect(find(index, 'ΤΕΛΟΣ')).toEqual([['s1', 1, 2]])
    expect(index.findIn('s1', queryWords('ΤΕΛΟΣ'), 10).matches).toEqual([
      { pos: 0, entryId: 'e0', role: 'user', occurrences: 1 },
      { pos: 1, entryId: 'e1', role: 'agent', occurrences: 1 },
    ])
    expect(index.findIn('s1', queryWords('οδος'), 10).matches).toEqual([
      { pos: 2, entryId: 'e2', role: 'agent', occurrences: 2 },
    ])
    index.close()

    // Simulate a pre-existing search-5.db row indexed before final-sigma folding (literal U+03C2
    // in `message.folded` and `message_fts`) so queries still hit without rebuilding the index.
    const raw = new DatabaseSync(file)
    const longLead = 'εισαγωγή '.repeat(20)
    const legacyText = `${longLead}βρήκαμε το τέλος του δρόμου ${'συνέχεια '.repeat(20)}`
    const legacyFolded = `${'εισαγωγη '.repeat(20)}βρηκαμε το τελος του δρομου ${'συνεχεια '.repeat(20)}`
    raw.prepare('INSERT INTO source (session_id, updated_at) VALUES (?, ?)').run('legacy', 20)
    raw
      .prepare(
        'INSERT INTO message (session_id, pos, entry_id, role, global, text, folded) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('legacy', 0, 'el0', 'agent', 1, legacyText, legacyFolded)
    raw
      .prepare(
        'INSERT INTO message (session_id, pos, entry_id, role, global, text, folded) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('legacy', 1, 'el1', 'agent', 1, 'σας και σσσσσς', 'σας και σσσσσς')
    raw.close()

    const reopened = open(file)
    expect(find(reopened, 'ΤΕΛΟΣ')).toEqual([
      ['legacy', 0, 1],
      ['s1', 1, 2],
    ])
    expect(find(reopened, 'τέλος')).toEqual([
      ['legacy', 0, 1],
      ['s1', 1, 2],
    ])
    expect(find(reopened, 'ΣΑΣ')).toEqual([['legacy', 1, 1]])
    expect(find(reopened, 'ΣΣΣΣΣΣ')).toEqual([['legacy', 1, 1]])
    expect(reopened.findIn('legacy', queryWords('ΤΕΛΟΣ'), 10).matches).toEqual([
      { pos: 0, entryId: 'el0', role: 'agent', occurrences: 1 },
    ])
    expect(reopened.findIn('legacy', queryWords('ΣΣΣΣΣΣ'), 10).matches).toEqual([
      { pos: 1, entryId: 'el1', role: 'agent', occurrences: 1 },
    ])
    const [legacySnippet] = reopened.snippets(queryWords('ΤΕΛΟΣ'), [
      { sessionId: 'legacy', pos: 0 },
    ])
    expect(legacySnippet?.snippet).toContain('το τέλος του δρόμου')
    reopened.close()
  })

  it('keeps its tables and marks across a reopen, and tells a build under way', () => {
    const file = tempFile()
    const index = open(file)
    fill(index, 's1', 7, [message(0, 'kept text')])
    expect(index.build()).toBeNull()
    index.setBuild({ done: 2, total: 9 })
    index.setBuild({ done: 3, total: 9 })
    expect(index.build()).toEqual({ done: 3, total: 9 })
    index.close()
    const again = open(file)
    expect(again.hasFts).toBe(fts)
    expect(find(again, 'kept')).toEqual([['s1', 0, 1]])
    expect(again.build()).toEqual({ done: 3, total: 9 })
    again.setBuild(null)
    expect(again.build()).toBeNull()
    again.close()
  })

  it('builds a file that is damaged, of another format or not an index again', () => {
    const garbage = tempFile()
    writeFileSync(garbage, 'this is not a database'.repeat(200))
    const fromGarbage = open(garbage)
    fill(fromGarbage, 's1', 1, [message(0, 'fresh')])
    expect(find(fromGarbage, 'fresh')).toEqual([['s1', 0, 1]])
    fromGarbage.close()
    expect(logs.some((entry) => entry.level === 'warn')).toBe(true)

    const other = tempFile()
    const db = new DatabaseSync(other)
    db.exec("CREATE TABLE unrelated (x TEXT); INSERT INTO unrelated VALUES ('kept?')")
    db.close()
    const fromOther = open(other)
    expect(find(fromOther, 'kept')).toEqual([])
    fromOther.close()

    const newer = tempFile()
    const first = open(newer)
    first.close()
    const edit = new DatabaseSync(newer)
    edit.exec("UPDATE meta SET value = '999' WHERE key = 'format'")
    edit.close()
    const fromNewer = open(newer)
    fill(fromNewer, 's1', 1, [message(0, 'again')])
    expect(find(fromNewer, 'again')).toEqual([['s1', 0, 1]])
    fromNewer.close()
  })
})

describe('reading the search index from another connection', () => {
  it('opens only once the file is an index, and sees what the writer commits', () => {
    const file = tempFile()
    expect(SearchIndex.openReader(file, log)).toBeNull()
    const writer = SearchIndex.open(file, log)
    const reader = SearchIndex.openReader(file, log)!
    expect(find(reader, 'late')).toEqual([])
    fill(writer, 's1', 1, [message(0, 'late arrival')])
    expect(find(reader, 'late')).toEqual([['s1', 0, 1]])
    reader.close()
    writer.close()
  })

  it('removes obsolete index format files without touching the current index file', () => {
    expect(INDEX_FORMAT).toBe(5)
    expect(INDEX_FILE).toBe('search-5.db')

    const file = tempFile()
    const dir = path.dirname(file)
    const legacyV1 = path.join(dir, 'search-1.db')
    const legacyV1Wal = `${legacyV1}-wal`
    const legacyV2 = path.join(dir, 'search-2.db')
    const legacyV2Wal = `${legacyV2}-wal`
    const legacyV2Shm = `${legacyV2}-shm`
    const legacyV3 = path.join(dir, 'search-3.db')
    const legacyV3Wal = `${legacyV3}-wal`
    const legacyV3Shm = `${legacyV3}-shm`
    writeFileSync(legacyV1, 'old-v1')
    writeFileSync(legacyV1Wal, 'old-v1-wal')
    writeFileSync(legacyV2, 'bloated-v2'.repeat(1_000))
    writeFileSync(legacyV2Wal, 'old-v2-wal')
    writeFileSync(legacyV2Shm, 'old-v2-shm')
    writeFileSync(legacyV3, 'bloated-v3'.repeat(1_000))
    writeFileSync(legacyV3Wal, 'old-v3-wal')
    writeFileSync(legacyV3Shm, 'old-v3-shm')

    const current = SearchIndex.open(file, log)
    SearchIndex.removeObsolete(dir)

    expect(existsSync(legacyV1)).toBe(false)
    expect(existsSync(legacyV1Wal)).toBe(false)
    expect(existsSync(legacyV2)).toBe(false)
    expect(existsSync(legacyV2Wal)).toBe(false)
    expect(existsSync(legacyV2Shm)).toBe(false)
    expect(existsSync(legacyV3)).toBe(false)
    expect(existsSync(legacyV3Wal)).toBe(false)
    expect(existsSync(legacyV3Shm)).toBe(false)
    expect(existsSync(file)).toBe(true)
    current.close()
  })

  it('enforces auto_vacuum=INCREMENTAL, cache_size=-16000, and temp_store=FILE on writer and reader', () => {
    const file = tempFile()
    const writer = SearchIndex.open(file, log)
    expect(writer.pragmas()).toMatchObject({
      autoVacuum: 2,
      cacheSize: -16_000,
      tempStore: 1,
    })

    const reader = SearchIndex.openReader(file, log)!
    expect(reader.pragmas()).toMatchObject({
      autoVacuum: 2,
      cacheSize: -16_000,
      tempStore: 1,
    })
    // 只读连接调用 reclaim 应安全跳过，不抛出异常。
    expect(() => reader.reclaim()).not.toThrow()
    reader.close()
    writer.close()

    // 重新打开持久化库后，auto_vacuum 与连接级缓存限制依然保持生效。
    const reopened = SearchIndex.open(file, log)
    expect(reopened.pragmas()).toMatchObject({
      autoVacuum: 2,
      cacheSize: -16_000,
      tempStore: 1,
    })
    reopened.close()
  })

  it('reclaims freed pages incrementally when sessions are removed or replaced', () => {
    const file = tempFile()
    const index = SearchIndex.open(file, log)
    const bigPayload = 'incremental vacuum payload '.repeat(300)
    const sessionIds: string[] = []
    for (let i = 0; i < 20; i++) {
      const sid = `s-${i}`
      sessionIds.push(sid)
      fill(index, sid, i + 1, [
        { ...message(0, `${sid} ${bigPayload}`), global: false },
        { ...message(1, `${sid} second ${bigPayload}`), global: false },
      ])
    }
    const beforeRemove = index.pragmas()
    expect(beforeRemove.pageCount).toBeGreaterThan(50)

    index.remove(sessionIds)
    const afterRemove = index.pragmas()
    expect(afterRemove.pageCount).toBeLessThan(beforeRemove.pageCount)
    expect(afterRemove.freelistCount).toBeLessThan(beforeRemove.pageCount)
    index.close()
  })

  it('rebuilds a legacy database lacking auto_vacuum=INCREMENTAL so bloated files shrink automatically', () => {
    const file = tempFile()
    // 模拟历史未开启 auto_vacuum 的膨胀索引库（即使 format 与当前一致）。
    const legacy = new DatabaseSync(file)
    legacy.exec('PRAGMA journal_mode = WAL')
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
      CREATE TABLE source (session_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
      CREATE TABLE message (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, pos INTEGER NOT NULL,
        entry_id TEXT NOT NULL, role TEXT NOT NULL, global INTEGER NOT NULL,
        text TEXT NOT NULL, folded TEXT NOT NULL
      ) STRICT;
      INSERT INTO meta (key, value) VALUES ('format', '${INDEX_FORMAT}'), ('fts', '0');
    `)
    const insert = legacy.prepare(
      'INSERT INTO message (session_id, pos, entry_id, role, global, text, folded) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const bloated = 'bloated legacy tool output '.repeat(1_000)
    for (let i = 0; i < 30; i++) {
      insert.run(`legacy-${i}`, 0, `e${i}`, 'agent', 0, bloated, bloated)
    }
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(Number(legacy.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum)).toBe(0)
    legacy.close()

    const legacyBytes = statSync(file).size
    expect(legacyBytes).toBeGreaterThan(200_000)

    const rebuilt = SearchIndex.open(file, log)
    expect(rebuilt.pragmas()).toMatchObject({
      autoVacuum: 2,
      cacheSize: -16_000,
      tempStore: 1,
    })
    expect(rebuilt.marks().size).toBe(0)
    expect(logs.some((entry) => entry.level === 'warn' && /auto_vacuum/.test(entry.message))).toBe(
      true,
    )
    fill(rebuilt, 'fresh', 1, [message(0, 'slimmed search index')])
    expect(find(rebuilt, 'slimmed')).toEqual([['fresh', 0, 1]])
    rebuilt.close()

    const rebuiltBytes = statSync(file).size
    expect(rebuiltBytes).toBeLessThan(legacyBytes / 2)
  })
})
