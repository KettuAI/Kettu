import { describe, expect, it } from 'vitest'
import type { ArchivedSessionsPage, HostParams, SessionSummary } from './agent-host'
import { searchArchivedMentions, type ArchivedMentionSearch } from './archived-mentions'

type Row = Pick<SessionSummary, 'id' | 'title' | 'parentId' | 'origin' | 'projectPath'>

const row = (id: string, title: string, rest: Partial<Row> = {}): Row => ({
  id,
  title,
  parentId: null,
  origin: 'user',
  projectPath: '/work/app',
  ...rest,
})
const many = (count: number, title: string, rest: Partial<Row> = {}) =>
  Array.from({ length: count }, (_, i) => row(`${title}-${i}`, `${title} ${i}`, rest))

/** A host that archived `rows`, newest first, and the requests it was asked. */
function archive(rows: readonly Row[]) {
  const pages: HostParams<'sessions.listArchived'>[] = []
  const asked: string[] = []
  const search = (query: string, rest: Partial<ArchivedMentionSearch> = {}) =>
    searchArchivedMentions({
      query,
      fetchPage: async (params) => {
        pages.push(params)
        const found = rows.filter(
          (item) =>
            (item.title ?? '').includes(params?.query ?? '') &&
            (params?.projectPath === undefined || item.projectPath === params.projectPath),
        )
        const from = Number(params?.cursor ?? 0)
        const to = from + (params?.limit ?? 50)
        return {
          items: found.slice(from, to).map((summary) => ({ summary })),
          nextCursor: to < found.length ? String(to) : null,
        } as unknown as ArchivedSessionsPage
      },
      fetchSummary: async (id) => {
        asked.push(id)
        return { summary: (rows.find((item) => item.id === id) as SessionSummary) ?? null }
      },
      known: () => undefined,
      mentionable: (summary, lookup) =>
        summary.origin === 'user' &&
        (summary.parentId === null || lookup(summary.parentId)?.origin === 'user'),
      cancelled: () => false,
      ...rest,
    })
  return { search, pages, asked }
}

describe('searchArchivedMentions (#9508)', () => {
  it('has the host search everything it archived, not only its latest sessions', async () => {
    const { search, pages } = archive([...many(3000, 'chat'), row('old', 'Quarterly report')])
    const { matches } = await search('Quarterly')
    expect(matches.map((item) => item.id)).toEqual(['old'])
    expect(pages).toEqual([{ query: 'Quarterly', includeDescendants: true, limit: 100 }])
  })

  it('reads past matches the menu leaves out, and stops once it has enough', async () => {
    const work = many(450, 'report by a Bot', { origin: 'bot_work' })
    const hidden = archive([...work, row('mine', 'report')])
    expect((await hidden.search('report')).matches.map((item) => item.id)).toEqual(['mine'])

    const broad = archive(many(3000, 'report'))
    expect((await broad.search('report')).matches).toHaveLength(100)
    expect(broad.pages).toHaveLength(1)
  })

  it("searches the composer's project on its own when the first matches leave some out", async () => {
    const other = many(150, 'report', { projectPath: '/work/other' })
    const { search } = archive([...other, row('here', 'report')])
    const ids = (await search('report', { projectPath: '/work/app' })).matches.map((s) => s.id)
    expect(ids).toHaveLength(101)
    expect(ids).toContain('here')
  })

  it('reads the parents of sub-sessions, which tell whether they can be listed', async () => {
    const { search, asked } = archive([
      row('child', 'report', { parentId: 'parent' }),
      row('twin', 'report', { parentId: 'parent' }),
      row('private', 'report', { parentId: 'bot' }),
      row('orphan', 'report', { parentId: 'gone' }),
      row('parent', 'Release'),
      row('bot', 'Bot chat', { origin: 'bot_main' }),
    ])
    const { matches, parents } = await search('report')
    expect(matches.map((item) => item.id)).toEqual(['child', 'twin'])
    expect(parents.map((item) => item.id)).toEqual(['parent', 'bot'])
    expect(asked.sort()).toEqual(['bot', 'gone', 'parent'])
  })

  it('asks for nothing more once the query changed, and passes on a refused search', async () => {
    const { search, pages } = archive(many(500, 'x', { origin: 'task' }))
    await search('x', { cancelled: () => true })
    expect(pages).toHaveLength(1)
    const refused = () => Promise.reject(new Error('Unknown parameter'))
    await expect(search('x', { fetchPage: refused })).rejects.toThrow('Unknown parameter')
  })
})
