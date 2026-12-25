import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { sessionsFile, type SessionRecord, type SessionsFile } from './storage'
import { tempFolder } from './testing/temp'
import { UnreadableEntries, unreadableNotices } from './unreadable'

const log = (): void => {}
let dir: string
let state: string
let file: string

beforeEach(async () => {
  dir = await tempFolder('kettu-unreadable-')
  state = path.join(dir, 'state')
  file = path.join(state, 'sessions.json')
  await mkdir(state, { recursive: true })
})

const session = (id: string): SessionRecord => ({
  id,
  agentId: 'codex',
  acpSessionId: `acp-${id}`,
  projectPath: '/repo',
  title: id,
  createdAt: 1,
  updatedAt: 1,
  lastViewedAt: 1,
  parentId: null,
  origin: 'user',
  description: null,
  branch: null,
})

const listOf = (...sessions: unknown[]): string => JSON.stringify({ version: 1, sessions })
const copies = async (): Promise<string[]> =>
  (await readdir(state)).filter((name) => name.includes('.corrupt-'))
const onDisk = async (): Promise<string[]> =>
  (JSON.parse(await readFile(file, 'utf8')) as SessionsFile).sessions.map(({ id }) => id)

async function load() {
  const store = sessionsFile(dir, log)
  const { sessions } = await store.load()
  return { store, ids: sessions.map(({ id }) => id), unreadable: store.unreadable! }
}

describe('a session list with a damaged entry', () => {
  const damaged = { ...session('b'), createdAt: 'yesterday' }

  it('keeps every other session, and the original before it is written again', async () => {
    const original = listOf(session('a'), damaged, session('c'))
    await writeFile(file, original)
    const { ids, unreadable } = await load()
    expect(ids).toEqual(['a', 'c'])
    expect(await onDisk()).toEqual(['a', 'c'])
    const [copy] = await copies()
    expect(await readFile(path.join(state, copy!), 'utf8')).toBe(original)
    expect(unreadable.notices()).toEqual([
      { id: copy, kind: 'sessions', entries: 1, copy: path.join(state, copy!) },
    ])
  })

  it('knows in later runs that the session is not gone', async () => {
    await writeFile(file, listOf(session('a'), damaged))
    await load()
    const { unreadable } = await load()
    expect(unreadable.any).toBe(true)
    expect(unreadable.mayHold('b')).toBe(true)
    expect(unreadable.mayHold('x')).toBe(false)
  })

  it('takes any session for the one whose id did not read', async () => {
    await writeFile(file, listOf(session('a'), null))
    expect((await load()).unreadable.mayHold('x')).toBe(true)
  })

  it('tells of a copy once, and makes one of the same damage once', async () => {
    const original = listOf(session('a'), damaged)
    for (let start = 0; start < 3; start++) {
      await writeFile(file, original)
      const { unreadable } = await load()
      const notices = await unreadableNotices([unreadable])
      expect(notices).toHaveLength(start === 0 ? 1 : 0)
      await unreadableNotices(
        [unreadable],
        notices.map(({ id }) => id),
      )
    }
    expect(await copies()).toHaveLength(1)
    await writeFile(file, listOf(session('a'), { ...session('d'), origin: 7 }))
    expect((await load()).unreadable.notices()).toHaveLength(1)
    expect(await copies()).toHaveLength(2)
  })

  it('brings back an entry this version can read', async () => {
    await writeFile(file, listOf(session('a'), { ...session('b'), agentId: 'later-agent' }))
    await load()
    // As a version that knows the agent finds it.
    const kept = path.join(state, 'sessions-unreadable.json')
    await writeFile(kept, (await readFile(kept, 'utf8')).replace('later-agent', 'codex'))
    const { ids, unreadable } = await load()
    expect(ids).toEqual(['a', 'b'])
    expect(await onDisk()).toEqual(['a', 'b'])
    expect(unreadable.any).toBe(false)
    expect((await load()).ids).toEqual(['a', 'b'])
  })

  it('reads an entry with fields it does not know', async () => {
    await writeFile(file, listOf({ ...session('a'), later: { much: true } }))
    const { ids, unreadable } = await load()
    expect(ids).toEqual(['a'])
    expect(unreadable.any).toBe(false)
    expect(await copies()).toEqual([])
  })
})

describe('a session list that is not JSON', () => {
  it('leaves one copy however often it is read, and says so in later runs', async () => {
    await writeFile(file, '{"version":1,"sess')
    expect((await load()).ids).toEqual([])
    const { store, unreadable } = await load()
    expect(await copies()).toHaveLength(1)
    expect(await readFile(path.join(state, (await copies())[0]!), 'utf8')).toBe(
      '{"version":1,"sess',
    )
    expect(unreadable.notices()).toMatchObject([{ entries: null }])
    store.save({ version: 1, sessions: [session('new')] })
    await store.flush()
    const later = await load()
    expect(later.ids).toEqual(['new'])
    expect(later.unreadable.mayHold('x')).toBe(true)
  })

  it('holds nothing back once the user removed the copy', async () => {
    await writeFile(file, 'broken')
    const { store } = await load()
    store.save({ version: 1, sessions: [] })
    await store.flush()
    await rm(path.join(state, (await copies())[0]!))
    expect((await load()).unreadable.any).toBe(false)
  })
})

describe('the entries kept aside', () => {
  const kept = (): string => path.join(state, 'sessions-unreadable.json')

  it('count as lost when their own file is damaged', async () => {
    await writeFile(file, listOf(session('a')))
    await writeFile(kept(), 'broken')
    const { ids, unreadable } = await load()
    expect(ids).toEqual(['a'])
    expect(unreadable.mayHold('x')).toBe(true)
    expect(await copies()).toHaveLength(1)
  })

  it('are left alone when a newer version wrote them', async () => {
    const newer = JSON.stringify({ version: 2, more: [] })
    await writeFile(kept(), newer)
    await writeFile(file, listOf(session('a'), null))
    const { unreadable } = await load()
    expect(unreadable.mayHold('x')).toBe(true)
    expect(await readFile(kept(), 'utf8')).toBe(newer)
    expect(await copies()).toHaveLength(1)
  })

  it('take on the copies of a damaged database once', async () => {
    const entries = new UnreadableEntries(
      path.join(state, 'bots-requests.json'),
      'botRequests',
      log,
    )
    for (const suffix of ['', '-wal', '-shm']) {
      await writeFile(path.join(state, `bots.db.corrupt-2026${suffix}`), '')
    }
    await entries.noteDatabase('bots.db', 'botRecords')
    await entries.noteDatabase('bots.db', 'botRecords')
    expect(entries.notices()).toMatchObject([{ kind: 'botRecords', entries: null }])
    expect(entries.any).toBe(false)
  })

  it('tracks live untouched notices for files that could not be read and clears them on reload', async () => {
    const entries = new UnreadableEntries(path.join(state, 'providers.json'), 'providers', log)
    entries.noteUntouched()
    entries.noteUntouched()
    expect(entries.any).toBe(true)
    expect(entries.notices()).toEqual([
      {
        id: 'providers.json:unreadable',
        kind: 'providers',
        entries: null,
        copy: path.join(state, 'providers.json'),
        untouched: true,
      },
    ])
    await entries.seen(new Set(['providers.json:unreadable']))
    expect(entries.notices()).toEqual([])
    entries.clearUntouched()
    expect(entries.any).toBe(false)
  })
})
