import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import type { PluginViewContent, PluginViewDecl } from '@shared/plugin-views'
import { viewContext } from '../host/plugin-views'
import type { PluginHostParts } from '../host/plugin-domains'
import { uiDomain } from './domains/ui'
import { PageImages } from './page-images'
import { REFRESH_EVERY_MS, ViewRefreshes } from './view-refreshes'
import { PluginViews } from './views'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-views-'))
  await mkdir(path.join(dir, 'package'))
  await writeFile(path.join(dir, 'package/map.png'), PNG)
  await writeFile(path.join(dir, 'package/page.png'), '<svg onload="alert(1)"/>')
  await writeFile(path.join(dir, 'secret.png'), PNG)
  await symlink(path.join(dir, 'secret.png'), path.join(dir, 'package/link.png'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const DECLS: PluginViewDecl[] = [
  { id: 'page', kind: 'page', title: { en: 'Page' } },
  { id: 'list', kind: 'list', title: { en: 'List' } },
  {
    id: 'own',
    kind: 'custom',
    title: { en: 'Own' },
    entry: './sh.kettu/ui/index.html',
    fallback: 'list',
  },
]

function setup(answer: unknown, context: object | null = null) {
  const asked: unknown[] = []
  const notes: string[] = []
  const fetched: string[] = []
  const sent: { to: string[]; event: HostEvent }[] = []
  const open = new Set(['window', 'phone'])
  const refreshes = new ViewRefreshes({
    open: (portId) => open.has(portId),
    send: (to, event) => void sent.push({ to, event }),
  })
  const views = new PluginViews({
    client: {
      activate: async () => undefined,
      hookReply: async (_id, _event, payload) => {
        asked.push(payload)
        return { answers: [answer], errors: [] }
      },
    },
    views: () => DECLS,
    actions: () => [{ id: 'go', title: { en: 'Go' } }],
    locale: () => 'en',
    log: () => undefined,
    note: (_id, text) => void notes.push(text),
    context: async () => context,
    subjects: { of: async () => null },
    images: new PageImages({
      packageDir: () => path.join(dir, 'package'),
      fetch: async (url) => {
        fetched.push(url)
        return null
      },
      permissions: () => [],
      customOrigins: () => [],
    }),
    page: async (_id, entry) => `<p>${entry}</p>`,
    refreshes,
  })
  return { views, asked, notes, sent, fetched, open, refreshes }
}

async function read(
  views: PluginViews,
  id: string,
  reader?: { portId: string; drawsPages: boolean; drawsFrames: boolean },
) {
  const result = await views.data('p1', id, {}, {}, reader)
  if (!result.ok) throw new Error(result.error.detail)
  return result.view
}

describe('a view that is the plugin’s own page', () => {
  it('goes to a client that draws it, and as the view it names to every other', async () => {
    const { views, asked } = setup({ rows: [{ id: 'a', title: 'A' }] })
    const window = { portId: 'window', drawsPages: true, drawsFrames: true }
    expect(await read(views, 'own', window)).toEqual({
      kind: 'custom',
      html: '<p>./sh.kettu/ui/index.html</p>',
    })
    expect(asked).toEqual([])

    const phone = { portId: 'phone', drawsPages: false, drawsFrames: false }
    expect(await read(views, 'own', phone)).toMatchObject({
      kind: 'list',
      rows: [{ title: 'A' }],
      standsIn: true,
    })
    expect(await read(views, 'list', phone)).not.toHaveProperty('standsIn')
    await views.act('p1', 'own', {}, { action: 'go' })
    expect(asked).toMatchObject([{ view: 'list' }, { view: 'list' }, { view: 'list' }])
  })
})

describe('the views of a plugin', () => {
  it('names what a page left out once in the plugin’s log, not at every read', async () => {
    const { views, notes } = setup({ blocks: [{ type: 'nope' }, { type: 'divider' }] })
    await read(views, 'page')
    await read(views, 'page')
    expect(notes).toEqual(['View page left out blocks[0].type is "nope", no block Kettu draws'])
  })

  it('sends a picture of the package once, and none from outside it or of another kind', async () => {
    const image = (src: string) => ({ type: 'image', alt: src, src })
    const { views, fetched, notes } = setup({
      blocks: ['map.png', 'link.png', 'page.png', 'none.png', 'https://a.example/x.png'].map(image),
    })
    const pictures = (view: PluginViewContent) =>
      view.kind === 'page'
        ? view.blocks.map((block) => block.type === 'image' && block.picture)
        : []
    const [map, ...others] = pictures(await read(views, 'page'))
    expect(map).toMatchObject({
      width: 1,
      height: 1,
      src: expect.stringMatching(/^data:image\/png;/),
    })
    expect(others).toEqual([null, null, null, null])
    expect(fetched).toEqual(['https://a.example/x.png'])
    expect(notes).toHaveLength(4)

    const { hash } = map as { hash: string }
    const again = await views.data('p1', 'page', {}, { known: [hash] })
    expect(again.ok && pictures(again.view)[0]).toEqual({ hash, width: 1, height: 1 })
  })

  it('gives a client that draws no pages a detail, and the first rows of a long list', async () => {
    const old = { portId: 'phone', drawsPages: false, drawsFrames: false }
    const { views } = setup({
      blocks: [
        { type: 'heading', text: 'Deploys', level: 1 },
        { type: 'stats', items: [{ label: 'Open', value: 1200 }] },
        { type: 'text', text: 'Hello **you**' },
        {
          type: 'table',
          columns: [{ key: 'a', label: 'A' }],
          rows: [{ id: '1', cells: { a: 'x|y' }, actions: [{ id: 'open', label: 'Open' }] }],
        },
        { type: 'buttons', actions: [{ id: 'run', label: 'Run' }] },
      ],
    })
    const view = await read(views, 'page', old)
    expect(view).toMatchObject({
      kind: 'detail',
      title: 'Deploys',
      fields: [{ label: 'Open', value: '1,200' }],
      actions: [{ id: 'run', label: 'Run' }],
    })
    expect(view.kind === 'detail' && view.body).toContain('Hello **you**')
    expect(view.kind === 'detail' && view.body).toContain('x\\|y')

    const rows = Array.from({ length: 900 }, (_, i) => ({ id: `${i}`, title: `Row ${i}` }))
    const long = setup({ rows })
    const all = await read(long.views, 'list', {
      portId: 'window',
      drawsPages: true,
      drawsFrames: false,
    })
    const some = await read(long.views, 'list', old)
    expect(all.kind === 'list' && all.rows.length).toBe(900)
    expect(some).toMatchObject({ kind: 'list', truncated: true })
    expect(some.kind === 'list' && some.rows.length).toBe(200)
  })

  it('says nothing of a session to a plugin that may not know of any', async () => {
    const without = setup({ rows: [] })
    await without.views.data('p1', 'list', {}, { sessionId: 's1', projectPath: '/work' })
    await without.views.act('p1', 'list', {}, { action: 'x' }, { sessionId: 's1' })
    await without.views.run('p1', 'go', { sessionId: 's1' })
    expect(JSON.stringify(without.asked)).not.toMatch(/context|s1|work/)

    const told = setup({ rows: [] }, { session: { id: 's1' } })
    await told.views.data('p1', 'list', {}, { sessionId: 's1' })
    expect(told.asked).toEqual([
      { view: 'list', params: {}, locale: 'en', context: { session: { id: 's1' } } },
    ])
  })
})

describe('what a view is told it is shown beside', () => {
  const session = { id: 's1', projectPath: '/work/app', scratch: false } as SessionSummary
  const parts = {
    sessions: { pluginSessions: { get: (id: string) => (id === 's1' ? session : null) } },
    sessionInfos: { one: async () => ({ id: 's1', title: 'Fix it' }) },
    projects: { find: (folder: string) => (folder === '/work/app' ? { path: folder } : undefined) },
    projectRefs: { one: async () => ({ projectKey: 'k1', projectName: 'app' }) },
  } as unknown as Parameters<typeof viewContext>[0]

  it('needs sessions.summary, and projects.paths for the folder', async () => {
    const place = { sessionId: 's1' }
    expect(await viewContext(parts, ['projects.paths', 'sessions.content'], place)).toBeNull()
    expect(await viewContext(parts, ['sessions.summary'], place)).toEqual({
      session: { id: 's1', title: 'Fix it' },
      project: { projectKey: 'k1', projectName: 'app' },
    })
    const paths = await viewContext(parts, ['sessions.summary', 'projects.paths'], place)
    expect(paths?.project).toMatchObject({ projectPath: '/work/app' })
  })

  it('leaves out a session plugins never hear of and a folder that is no project', async () => {
    const may = ['sessions.summary', 'projects.paths']
    const bot = { sessionId: 'private', projectPath: '/work/app' }
    expect(await viewContext(parts, may, bot)).toEqual({})
    expect(await viewContext(parts, may, { projectPath: '/etc' })).toEqual({})
    const fresh = await viewContext(parts, may, { projectPath: '/work/app' })
    expect(fresh).toEqual({
      project: { projectKey: 'k1', projectName: 'app', projectPath: '/work/app' },
    })
  })
})

describe('views.refresh', () => {
  function calls(refreshes: ViewRefreshes, decls = DECLS.slice(0, 2)) {
    const parts = {
      plugins: { views: () => decls },
      pluginViews: { refreshes },
      pluginFrames: { stopped: () => {} },
      badges: { clear: () => {} },
      items: { clear: () => {} },
    } as unknown as PluginHostParts
    const domain = uiDomain(() => parts)
    const refresh = (...args: unknown[]) =>
      domain.calls['views.refresh']!.run(
        { pluginId: 'p1' } as Parameters<(typeof domain.calls)[string]['run']>[0],
        args,
      )
    return { domain, refresh }
  }

  it('tells the windows that read a view of the plugin, once for many calls', async () => {
    vi.useFakeTimers()
    const { views, refreshes, sent, open } = setup({ rows: [] })
    const { domain, refresh } = calls(refreshes)
    refresh()
    expect(sent).toEqual([])
    await read(views, 'list', { portId: 'window', drawsPages: true, drawsFrames: false })
    await read(views, 'list', { portId: 'phone', drawsPages: false, drawsFrames: false })
    vi.advanceTimersByTime(REFRESH_EVERY_MS)
    open.delete('phone')

    for (let i = 0; i < 100; i += 1) refresh({ view: 'list', params: { id: `${i % 2}` } })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      to: ['window'],
      event: {
        type: 'plugins.viewChanged',
        pluginId: 'p1',
        views: [{ view: 'list', params: { id: '0' } }],
      },
    })
    vi.advanceTimersByTime(REFRESH_EVERY_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.event).toMatchObject({ views: [{ view: 'list' }, { view: 'list' }] })

    refresh()
    domain.stopped?.('p1')
    vi.advanceTimersByTime(REFRESH_EVERY_MS * 4)
    expect(sent).toHaveLength(2)
  })

  it('reaches a client that shows the view in place of the plugin’s own page', async () => {
    const { views, refreshes, sent } = setup({ rows: [] })
    await read(views, 'own', { portId: 'phone', drawsPages: true, drawsFrames: false })
    vi.useFakeTimers()
    calls(refreshes, DECLS).refresh({ view: 'list' })
    vi.advanceTimersByTime(REFRESH_EVERY_MS)
    expect(sent.flatMap(({ event }) => ('views' in event ? event.views : []))).toEqual([
      { view: 'list' },
      { view: 'own' },
    ])
  })

  it('takes only a view the manifest declares', () => {
    const { refresh } = calls(setup({}).refreshes)
    expect(() => refresh({ view: 'other' })).toThrow(
      'not a view the plugin’s manifest declares'.replace('’', "'"),
    )
    expect(() => refresh({ view: 3 })).toThrow('view must be the id')
    expect(() => refresh({ params: { a: 'b' } })).toThrow('params needs the view')
    expect(() => refresh({ view: 'list', params: { a: 1 } })).toThrow('params.a')
    expect(() => refresh({ views: ['list'] })).toThrow()
  })
})
