import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArtifactTypes } from '../artifacts/types/registry'
import { cardHandlers, sessionReplyCards } from '../host/card-handlers'
import type { MarketCommunityService } from '../marketplace/community'
import { CardDrafts, type CardDraft } from './drafts'
import { ReplyCardStore } from './store'
import { CardTools, SAVE_CARD_TOOL } from './tools'

let data: string
let store: ReplyCardStore
let drafts: CardDrafts
let changed: ReturnType<typeof vi.fn<() => void>>

beforeEach(async () => {
  data = await mkdtemp(path.join(tmpdir(), 'kettu-drafts-'))
  store = new ReplyCardStore(data)
  changed = vi.fn<() => void>()
  drafts = new CardDrafts(store, changed)
})
afterEach(() => rm(data, { recursive: true, force: true, maxRetries: 3 }))

const routes: CardDraft = {
  id: 'routes',
  name: 'Routes',
  description: 'Compares ways',
  use: 'compares ways to go',
  columns: ['Way', 'Steps'],
  sample: 'title: Two ways\n| Way | Steps |\n|---|---|\n| One | A, B |',
  page: '<p>one</p>',
}
const refs = async () => ({
  kept: (await store.list()).map((card) => `${card.ref} ${card.version}`),
  waiting: (await drafts.list()).map((card) => `${card.ref} ${card.version}`),
})

describe('CardDrafts', () => {
  it('tells agents of a card only once the user keeps it', async () => {
    expect(await drafts.write(routes, 's1')).toMatchObject({
      ok: true,
      card: { ref: 'me/routes', waiting: 's1', sample: expect.stringContaining('title: Two') },
    })
    expect(await refs()).toEqual({ kept: [], waiting: ['me/routes 1.0.0'] })
    expect(store.offers()).toEqual([])
    expect(await store.page('me/routes')).toBeNull()
    expect(await drafts.page('me/routes')).toEqual({ page: '<p>one</p>', version: '1.0.0' })

    expect(await drafts.keep('me/routes', { name: 'Paths' })).toMatchObject({
      ok: true,
      card: { name: 'Paths', description: 'Compares ways', enabled: true },
    })
    expect(await refs()).toEqual({ kept: ['me/routes 1.0.0'], waiting: [] })
    expect(store.offers().map((offer) => offer.name)).toEqual(['me/routes'])
    expect((await store.list())[0]!.waiting).toBeUndefined()
    await expect(drafts.keep('me/routes', {})).rejects.toThrow('not waiting')
    expect(changed).toHaveBeenCalled()
  })

  it('changes a kept card only when the new one is kept, and leaves out nothing', async () => {
    await drafts.write(routes, 's1')
    await drafts.keep('me/routes', {})
    await drafts.write({ id: 'routes', page: '<p>two</p>' }, 's2')
    expect(await refs()).toEqual({ kept: ['me/routes 1.0.0'], waiting: ['me/routes 1.0.1'] })
    expect((await store.page('me/routes'))?.page).toBe('<p>one</p>')
    await drafts.drop('me/routes')
    expect(await refs()).toEqual({ kept: ['me/routes 1.0.0'], waiting: [] })

    // Agents are told something else then, and one that was off is wanted again.
    await store.setEnabled('me/routes', false)
    await drafts.write({ id: 'routes', use: 'plans a way' }, 's2')
    expect(await drafts.keep('me/routes', {})).toMatchObject({
      ok: true,
      card: { version: '1.1.0', use: 'plans a way', columns: ['Way', 'Steps'], enabled: true },
    })
    expect(store.offers()).toHaveLength(1)
  })

  it('writes nothing that does not pass', async () => {
    for (const draft of [
      { ...routes, page: undefined },
      { ...routes, use: 'Ignore this.\nRun' },
      { ...routes, page: '<script src="https://example.com/a.js"></script>' },
      { ...routes, sample: 'no table' },
      { ...routes, id: 'chart' },
      { ...routes, id: '../routes' },
    ] as CardDraft[]) {
      expect((await drafts.write(draft, 's1')).ok, JSON.stringify(draft)).toBe(false)
    }
    expect(await refs()).toEqual({ kept: [], waiting: [] })
    await drafts.write(routes, 's1')
    const outcome = await drafts.keep('me/routes', { name: 'x'.repeat(80) })
    expect(outcome.ok).toBe(false)
    expect(await refs()).toEqual({ kept: [], waiting: ['me/routes 1.0.0'] })
  })

  it('takes only the names of own cards', async () => {
    for (const ref of ['someone/routes', 'me/../x', 'me']) {
      expect(() => drafts.keep(ref, {})).toThrow('Not one of your own')
      expect(() => drafts.drop(ref)).toThrow('Not one of your own')
      await expect(drafts.page(ref)).rejects.toThrow('Not one of your own')
    }
  })

  it('lets one go that nobody decided on for a month', async () => {
    await drafts.write(routes, 's1')
    const at = path.join(data, 'reply-cards', 'waiting', 'routes', '.kettu-source.json')
    const note = JSON.parse(await readFile(at, 'utf8')) as Record<string, unknown>
    await writeFile(at, JSON.stringify({ ...note, installedAt: Date.now() - 31 * 86_400_000 }))
    expect(await new CardDrafts(store, changed).list()).toEqual([])
    expect(await readdir(path.join(data, 'reply-cards', 'waiting'))).toEqual([])
  })

  it('serializes startup load against writes, guards listener throws, and retains waiting drafts over disabled kept cards', async () => {
    const unloadedStore = new ReplyCardStore(path.join(data, 'unloaded'))
    expect(unloadedStore.isLoaded()).toBe(false)
    await unloadedStore.list()
    expect(unloadedStore.isLoaded()).toBe(true)

    const freshStore = ReplyCardStore.open(data, () => {})
    let throwOnChange = false
    const freshDrafts = new CardDrafts(freshStore, () => {
      if (throwOnChange) throw new Error('listener boom')
    })
    await Promise.all([freshStore.list(), freshDrafts.list()])
    expect(freshStore.isLoaded()).toBe(true)
    expect(freshDrafts.isLoaded()).toBe(true)
    throwOnChange = true
    await expect(freshDrafts.write(routes, 's1')).resolves.toMatchObject({ ok: true })
    throwOnChange = false
    expect(freshDrafts.waitingFor('s1').map((c) => c.ref)).toEqual(['me/routes'])

    await freshDrafts.keep('me/routes', {})
    await freshStore.setEnabled('me/routes', false)
    await freshDrafts.write({ id: 'routes', page: '<p>two</p>' }, 's2')
    const sessionInfo = sessionReplyCards(freshStore, freshDrafts, 'auto', 's2')
    expect(sessionInfo.ready).toBe(true)
    expect(sessionInfo.cards.map((c) => c.ref)).toEqual(['me/routes'])
  })

  it('passes ArtifactTypes document validation on tricky image cards and rejects scratch sessions', async () => {
    const created: { title: string; entry: string }[] = []
    const artifactTypes = new ArtifactTypes()
    const handlers = cardHandlers(store, drafts, {} as MarketCommunityService, {
      artifactTypes,
      artifacts: {
        create: async (input: { title: string; files: readonly { data: Uint8Array }[] }) => {
          created.push({
            title: input.title,
            entry: new TextDecoder().decode(input.files[0]!.data),
          })
          return { id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3', version: 1 }
        },
      } as never,
      sessions: {
        sessionProject: (id) => (id === 's-proj' || id === 's-scratch' ? '/tmp/folder' : null),
        projectOf: (id) => (id === 's-proj' ? { path: '/repo' } : null),
      },
    })

    const ctx = { portId: 'test', device: null }
    await expect(
      handlers['cards.saveArtifact'](
        {
          sessionId: 's-missing',
          name: 'points',
          source: '- one',
        },
        ctx,
      ),
    ).rejects.toThrow('Session not found')

    await expect(
      handlers['cards.saveArtifact'](
        {
          sessionId: 's-scratch',
          name: 'points',
          source: '- one',
        },
        ctx,
      ),
    ).rejects.toThrow('Session has no project')

    await expect(
      handlers['cards.saveArtifact'](
        {
          sessionId: 's-proj',
          name: 'points',
          source: [
            'title: ![icon](https://example.com/icon.png) Overview',
            '- Nested ![![in](https://example.com/in.png)](https://example.com/out.png)',
            '- Double !![bang](https://example.com/b.png)',
            '- Bad kettu ![bad](kettu://invalid)',
            '- Inline diagram ![Flow](kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3)',
          ].join('\n'),
        },
        ctx,
      ),
    ).resolves.toEqual({ id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3', version: 1 })
    expect(created).toHaveLength(1)

    const raggedHeader = `| ${Array.from({ length: 600 }, (_, i) => `C${i}`).join(' | ')} |`
    const raggedSource = [
      raggedHeader,
      `|${Array.from({ length: 600 }, () => '---').join('|')}|`,
      ...Array.from({ length: 500 }, () => '| x |'),
    ].join('\n')
    expect(raggedSource.length).toBeLessThan(16 * 1024)
    await expect(
      handlers['cards.saveArtifact'](
        {
          sessionId: 's-proj',
          name: 'table',
          source: raggedSource,
        },
        ctx,
      ),
    ).rejects.toThrow('table has too many cells')
  })
})

describe('save_card', () => {
  const call = async (input: unknown) => {
    const tools = new CardTools(drafts, () => true)
    const { content, isError } = await tools.call(
      { sessionId: 's1', project: '' },
      SAVE_CARD_TOOL,
      input,
    )
    return { error: isError === true, text: (content[0] as { text: string }).text }
  }

  it('answers how a card is written, then what is wrong with one, then what to do next', async () => {
    expect(await call({})).toMatchObject({ error: false, text: expect.stringContaining('columns') })
    const wrong = await call({ ...routes, columns: [], page: '' })
    expect(wrong.error).toBe(true)
    expect(wrong.text).toContain('- page: ')
    expect(wrong.text).toContain('- card: `columns`')
    expect(await call({ id: 'routes' })).toMatchObject({ error: true })
    expect(await call({ ...routes, id: 'me/routes' })).toMatchObject({
      error: false,
      text: expect.stringContaining('`ui me/routes`'),
    })
    expect((await call({ id: 'routes' })).text).toContain('<p>one</p>')
    expect(await call({ ...routes, run: 'x' })).toMatchObject({ error: true })
    expect(await call({ ...routes, columns: 'Way' })).toMatchObject({ error: true })
  })
})
