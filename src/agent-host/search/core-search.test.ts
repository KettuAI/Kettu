import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { queryWords } from '@shared/search-fold'
import type { ThreadEntry } from '@shared/thread'
import { CoreProgram } from '../core/program'
import { coreProgram } from '../testing/core-program'
import { answeringCore } from '../testing/core-script'
import { tempFolder } from '../testing/temp'
import { inThreadWorker } from '../testing/thread-worker'
import type { ThreadWrite } from '../threads/model'
import { ThreadStore } from '../threads/store'
import { CORE_INDEX_FILE, CoreSearch, indexedWrite } from './core-search'

const stores: ThreadStore[] = []
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())))

async function open(folder: string, core: CoreProgram | undefined): Promise<ThreadStore> {
  const store = new ThreadStore({
    file: path.join(folder, 'threads.db'),
    createWorker: (data) => inThreadWorker(data, { startDelayMs: 0, sliceRestMs: 0 }),
    log: () => {},
    core,
  })
  stores.push(store)
  await store.ready
  return store
}

const head = { agentId: 'claude-code', acpSessionId: 'acp' } as const
const user = (id: string, text: string): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})
const agent = (id: string, markdown: string, streaming = false): ThreadEntry => ({
  kind: 'agent',
  id,
  markdown,
  attachments: [],
  streaming,
})
const tool = (id: string, output: string, running = false): ThreadEntry => ({
  kind: 'tool',
  id,
  title: 'Run a command',
  toolKind: 'execute',
  status: running ? 'in_progress' : 'completed',
  content: [{ type: 'markdown', markdown: output }],
  locations: [],
  permission: null,
  permissionResult: null,
})
const write = (from: number, ...entries: ThreadEntry[]): ThreadWrite => ({
  head,
  entries: entries.map((entry, i) => ({ pos: from + i, entry })),
})

it('tells of entries once they have settled, and of the mark the index has to be at', () => {
  const told: unknown[] = []
  const program = {
    open: () => ({
      send: (message: object) => told.push(message),
      close: () => Promise.resolve(),
    }),
  } as unknown as CoreProgram
  const search = new CoreSearch(program, {
    file: '',
    threads: '',
    excluded: [],
    log: () => {},
    failed: () => {},
  })
  const next = (change: ThreadWrite, before: number | null, after: number): unknown => {
    told.length = 0
    search.written('s1', indexedWrite(change), { before, after })
    search.shrinkMemory() // Any message takes the writes along.
    const [message] = told as { op: string; changes?: unknown[] }[]
    return message?.changes?.[0]
  }
  const written = { session: 's1' }
  // Of a new thread the index needs nothing from before.
  expect(next(write(0, user('u', 'a'), agent('a', 'b', true)), null, 10)).toEqual({
    ...written,
    at: [0],
    from: null,
    to: 10,
    open: true,
  })
  expect(next(write(1, agent('a', 'b c', true)), 10, 20)).toBeUndefined()
  expect(next(write(2, tool('t', 'd', true)), 20, 30)).toBeUndefined()
  // What was left out since 10 is told now but for the tool, which still runs.
  expect(next(write(1, agent('a', 'b c d')), 30, 40)).toEqual({
    ...written,
    at: [1],
    from: 9,
    to: 40,
    open: true,
  })
  expect(next(write(2, tool('t', 'd')), 40, 50)).toEqual({
    ...written,
    at: [2],
    from: 9,
    to: 50,
    open: false,
  })
  expect(next(write(3, user('v', 'e')), 50, 60)).toMatchObject({ from: 50, to: 60, open: false })
  // An edit takes what still ran with it.
  expect(next(write(4, agent('b', 'f', true)), 60, 70)).toBeUndefined()
  expect(next({ ...write(3, user('w', 'g')), cut: 3 }, 70, 80)).toEqual({
    ...written,
    cut: 3,
    at: [3],
    from: 60,
    to: 80,
    open: false,
  })
  expect(next({ ...write(0, user('x', 'h')), replace: true }, 80, 90)).toEqual({
    ...written,
    cut: 0,
    at: [0],
    from: null,
    to: 90,
    open: false,
  })
})

it.skipIf(process.platform === 'win32')(
  'has the workers search once the program fails',
  async () => {
    const file = await answeringCore(`
      const { service, op } = message
      if (op === 'search') process.exit(5)
      if (service.startsWith('threads:')) say({ service, type: 'ready', status: 'unavailable' })`)
    const store = await open(
      await tempFolder('kettu-core-search-'),
      new CoreProgram(file, () => {}),
    )
    await store.write('s1', write(0, user('u', 'left to the workers')))
    const found = async (word: string): Promise<string[]> =>
      (await store.search([word])).candidates.map((candidate) => candidate.sessionId)
    await expect.poll(() => found('workers')).toEqual(['s1'])
    await store.write('s2', write(0, user('u', 'written later')))
    expect(await found('later')).toEqual(['s2'])
    await store.rebuildSearchIndex()
    expect(await found('workers')).toEqual(['s1'])
  },
)

describe.skipIf(!process.env.KETTU_TEST_CORE)('the index of kettu-core', () => {
  it('goes on with the file it left, and makes a damaged one again', async () => {
    const folder = await tempFolder('kettu-core-search-')
    const found = async (store: ThreadStore): Promise<string[]> =>
      (await store.search(['shared'])).candidates.map((candidate) => candidate.sessionId).sort()
    const first = await open(folder, coreProgram())
    await first.write('s1', write(0, user('u', 'Shared'), tool('t', 'the output of a tool')))
    expect(await found(first)).toEqual(['s1'])
    await first.close()
    const without = await open(folder, undefined)
    await without.write('s2', write(0, user('u', 'sháred')))
    await without.close()
    const second = await open(folder, coreProgram())
    expect(await found(second)).toEqual(['s1'])
    await second.rebuildSearchIndex()
    expect(await found(second)).toEqual(['s1', 's2'])
    expect((await second.find('s1', ['output'], 10)).matches).toMatchObject([{ pos: 1 }])
    expect((await second.find('s1', ['output'], 10, true)).matches).toEqual([])
    await second.close()
    writeFileSync(path.join(folder, CORE_INDEX_FILE), 'no database')
    const third = await open(folder, coreProgram())
    await expect.poll(() => found(third), { timeout: 10_000 }).toEqual(['s1', 's2'])
  })

  it('answers as the workers do, whatever becomes of the threads', async () => {
    let seed = 7
    const random = (below: number): number => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const WORDS = [
      'the',
      'Index',
      'café',
      'cafe\u0301',
      '会话',
      '话',
      'ΟΔΟΣ',
      'οδος',
      '각',
      '😀',
      'x',
    ]
    const some = (most: number): string =>
      Array.from({ length: 1 + random(most) }, () => WORDS[random(WORDS.length)]).join(' ')
    const folder = (): Promise<string> => tempFolder('kettu-core-search-')
    const both = [await open(await folder(), undefined), await open(await folder(), coreProgram())]
    const each = <T>(run: (store: ThreadStore) => Promise<T>): Promise<T[]> =>
      Promise.all(both.map(run))
    const threads = new Map<string, number>()
    let made = 0
    const entry = (): ThreadEntry => {
      const id = `e${made++}`
      const kinds = [user, agent, tool, (id: string, text: string) => tool(id, text.repeat(900))]
      return kinds[random(kinds.length)]!(id, some(12))
    }
    for (let step = 0; step < 150; step++) {
      const id = `s${random(8)}`
      const end = threads.get(id) ?? 0
      const act = random(10)
      if (act === 0) {
        threads.delete(id)
        await each((store) => store.remove([id]))
      } else if (act === 1) {
        await each((store) => store.excludeSearchSessions([id]))
        await each((store) => store.includeSearchSessions([id]))
      } else {
        const from = act === 2 ? random(end + 1) : end
        const entries = Array.from({ length: 1 + random(act === 3 ? 60 : 3) }, entry)
        const change = {
          ...write(act === 4 ? 0 : from, ...entries),
          ...(act === 2 ? { cut: from } : {}),
          ...(act === 4 ? { replace: true } : {}),
        }
        threads.set(id, (act === 4 ? 0 : from) + entries.length)
        await each((store) => store.write(id, change))
      }
      const words = queryWords(some(2))
      const answers = async (): Promise<unknown[]> =>
        each(async (store) => {
          const found = (await store.search(words)).candidates
            .map(({ sessionId, pos, matches }) => ({ sessionId, pos, matches }))
            .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
          const { matches, capped } = await store.find(id, words, 20, step % 2 === 0)
          return { found, matches, capped, snippets: await store.snippets(words, found) }
        })
      // A session that was left out is read in again in the background.
      await expect
        .poll(
          async () => {
            const [workers, core] = await answers()
            return JSON.stringify(core) === JSON.stringify(workers) || { workers, core, words, id }
          },
          { timeout: 10_000, interval: 20 },
        )
        .toBe(true)
    }
  }, 60_000)
})
