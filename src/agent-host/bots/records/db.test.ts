import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { BotPageCursor } from '@shared/bot-paging'
import { tempFolder } from '../../testing/temp'
import type { BotRequestRow } from './calls'
import { BOT_RECORDS_FILE, BotRecordsDb } from './db'
import { BOT_RECORDS_SCHEMA } from './schema'

const opened: BotRecordsDb[] = []

function open(file: string): BotRecordsDb {
  const db = BotRecordsDb.open(
    file,
    () => {},
    () => 0,
  )
  opened.push(db)
  return db
}

const tempFile = async () =>
  path.join(await tempFolder('kettu-bot-records-'), 'state', BOT_RECORDS_FILE)

afterEach(() => {
  for (const db of opened.splice(0)) db.close()
})

function requestRow(id: string, over: Partial<BotRequestRow> = {}): BotRequestRow {
  const row = {
    id,
    botId: 'bot-1',
    hostId: null,
    sessionId: `s-${id}`,
    taskId: id,
    open: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    sourceSessionId: null,
    threadId: null,
    outside: false,
    ...over,
  }
  return { ...row, json: JSON.stringify({ id, projectName: 'app' }) }
}

const idsOf = (rows: readonly string[]) =>
  rows.map((json) => (JSON.parse(json) as { id: string }).id)

describe('the Bots database', () => {
  it('keeps a list in the order its entries were added, changed ones in place', async () => {
    const file = await tempFile()
    const db = open(file)
    const put = (id: string, at: number, json = `"${id}"`) => ({ id, at, json })
    const list = { kind: 'chat', owner: 'bot-1' } as const
    db.run({ name: 'saveList', params: { ...list, put: [put('a', 1), put('b', 2)], remove: [] } })
    db.run({
      name: 'saveList',
      params: { ...list, put: [put('a', 9, '"new"'), put('c', 3)], remove: ['b'] },
    })
    db.run({
      name: 'saveList',
      params: { kind: 'channel_group', owner: 'bot-1', put: [put('g', 1)], remove: [] },
    })
    db.close()

    expect(open(file).run({ name: 'lists', params: { kind: 'chat' } })).toEqual([
      { owner: 'bot-1', rows: [put('a', 9, '"new"'), put('c', 3)] },
    ])
  })

  it('pages requests of one time without missing or repeating any', async () => {
    const db = open(await tempFile())
    const put = Array.from({ length: 7 }, (_, n) =>
      requestRow(`r${n}`, { createdAt: n < 5 ? 10 : 20 }),
    )
    db.run({
      name: 'saveRequests',
      params: { put: [...put, requestRow('other', { botId: 'bot-2' })], remove: [] },
    })
    const seen: string[] = []
    let before: BotPageCursor | null = null
    do {
      const page: { rows: string[]; before: BotPageCursor | null } = db.run({
        name: 'requestPage',
        params: { botId: 'bot-1', before, limit: 3 },
      })
      seen.push(...idsOf(page.rows))
      before = page.before
    } while (before)
    expect(seen).toEqual(['r6', 'r5', 'r4', 'r3', 'r2', 'r1', 'r0'])
  })

  it('starts with the newest, the recent and every open request, and says where the rest are', async () => {
    const db = open(await tempFile())
    db.run({
      name: 'saveRequests',
      params: {
        put: [
          requestRow('old', { createdAt: 1, sourceSessionId: 'chat', outside: true }),
          requestRow('old-open', { createdAt: 2, open: true }),
          requestRow('recent', { createdAt: 50 }),
          requestRow('newer', { createdAt: 60 }),
          requestRow('newest', { createdAt: 70 }),
        ],
        remove: [],
      },
    })
    const window = db.run({ name: 'requestWindow', params: { perBot: 2, since: 50 } })
    expect(idsOf(window.rows).sort()).toEqual(['newer', 'newest', 'old-open', 'recent'])
    expect(window.starts).toEqual([
      {
        id: 'old',
        botId: 'bot-1',
        hostId: null,
        sessionId: 's-old',
        parentId: null,
        sourceSessionId: 'chat',
        outside: true,
      },
    ])
    const tail = window.tails['bot-1']!
    const next = db.run({
      name: 'requestPage',
      params: { botId: 'bot-1', before: tail, limit: 10 },
    })
    expect(idsOf(next.rows)).toContain('old')
  })

  it('moves a damaged file aside and starts empty', async () => {
    const file = await tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'not a database, but long enough to be read as one'.repeat(20))
    const db = open(file)
    expect(db.run({ name: 'lists', params: { kind: 'chat' } })).toEqual([])
    const kept = readdirSync(path.dirname(file)).filter((name) => name.includes('.corrupt-'))
    expect(kept).toHaveLength(1)
  })

  it('leaves a database of a newer version as it is', async () => {
    const file = await tempFile()
    open(file).close()
    const raw = new DatabaseSync(file)
    raw.exec(`PRAGMA user_version = ${BOT_RECORDS_SCHEMA.length + 1}`)
    raw.close()
    expect(() => open(file)).toThrow(expect.objectContaining({ code: 'unavailable' }))
    expect(existsSync(file)).toBe(true)
    expect(readdirSync(path.dirname(file)).some((name) => name.includes('corrupt'))).toBe(false)
  })
})
