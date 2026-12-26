import { describe, expect, it, vi } from 'vitest'
import type { PluginSlotRunRequest, PluginSlotSubject } from '@shared/plugin-slot-content'
import { slotOffered, type PluginSlotDecl } from '@shared/plugin-slots'
import type { PluginViewDecl } from '@shared/plugin-views'
import { PluginItemBoard } from './slot-items'
import { PluginSlots, textParts, type PluginSlotClick, type PluginSlotsDeps } from './slots'

const title = { en: 'Act' }
const SLOTS: PluginSlotDecl[] = [
  { slot: 'sidebar.page', id: 'page', title, view: 'board' },
  { slot: 'message.action', id: 'text', title },
  { slot: 'artifact.action', id: 'artifact', title },
  { slot: 'browser.action', id: 'site', title },
  { slot: 'composer.action', id: 'draft', title },
  { slot: 'topbar.action', id: 'top', title },
  { slot: 'menu.item', id: 'menu', title, when: { in: ['session', 'project'] } },
  { slot: 'menu.item', id: 'composer-menu', title, when: { in: ['composer'] } },
  { slot: 'statusbar.item', id: 'line', title },
  { slot: 'board.status', id: 'rows', title },
  { slot: 'tray.widget', id: 'tile', title, icon: 'bug' },
  { slot: 'search.source', id: 'find', title },
  { slot: 'export.format', id: 'file', title },
]
const VIEWS: PluginViewDecl[] = [
  { id: 'board', kind: 'list', title },
  { id: 'about', kind: 'detail', title, page: true },
]
const SESSION = { id: 's1', title: 'Secret plan', project: '/work' }

function slots(
  options: { permissions?: string[]; answer?: unknown; answers?: unknown[] | null } = {},
) {
  const left = options.answers ? [...options.answers] : null
  const ask = vi.fn<PluginSlotsDeps['ask']>(async () => {
    const answers =
      options.answers === null ? [] : left ? [left.shift() ?? null] : [options.answer ?? null]
    return { ok: true, reply: { answers, errors: [] } }
  })
  const board = new PluginItemBoard(() => {})
  const deps: PluginSlotsDeps = {
    slots: (id) => (id === 'on' ? SLOTS : []),
    views: () => VIEWS,
    permissions: () => options.permissions ?? [],
    plugins: () => [
      { id: 'on', title: 'On' },
      { id: 'off', title: 'Off' },
    ],
    artifact: async (id) => (id === 'a1' ? { title: 'Report', type: 'document' } : null),
    session: async (id, permissions) =>
      id === 's1' ? ({ ...SESSION, permissions } as never) : null,
    project: async (path, permissions) =>
      path === '/work'
        ? {
            projectKey: 'k1',
            projectName: 'Work',
            ...(permissions.includes('projects.paths') ? { projectPath: '/work' } : {}),
          }
        : null,
    ask,
    board,
    locale: () => 'en',
    log: () => {},
  }
  const host = new PluginSlots(deps)
  const run = (click: Partial<PluginSlotClick>) =>
    host.run({ pluginId: 'on', entryId: 'text', subject: { kind: 'text', text: 'hi' }, ...click })
  return { host, board, run, ask, sent: () => ask.mock.calls.at(-1)?.[3] as PluginSlotRunRequest }
}

const text = { kind: 'text', text: 'the passage' } as const
const site = { kind: 'page', url: 'https://example.com/', title: 'Example' } as const
const artifact = { kind: 'artifact', id: 'a1' } as const

describe('what an action is told', () => {
  it('is only what it was clicked on', async () => {
    const { run, ask, sent } = slots()
    const common = (id: string, slot: string) => ({ id, slot, locale: 'en' })
    await run({ entryId: 'text', subject: text })
    expect(sent()).toEqual({ ...common('text', 'message.action'), text: 'the passage' })
    await run({ entryId: 'text', subject: { ...text, cut: true } })
    expect(sent()).toEqual({ ...common('text', 'message.action'), text: 'the passage', cut: true })
    await run({ entryId: 'site', subject: site })
    expect(sent()).toEqual({
      ...common('site', 'browser.action'),
      page: { url: 'https://example.com/', title: 'Example' },
    })
    await run({ entryId: 'artifact', subject: artifact })
    expect(sent()).toEqual({
      ...common('artifact', 'artifact.action'),
      artifact: { id: 'a1', title: 'Report', type: 'document' },
    })
    expect(ask).toHaveBeenLastCalledWith('on', 'slot:artifact', 'slot.run', sent(), 'action')
  })

  it('is the session too, only with the permission to see sessions', async () => {
    for (const permissions of [[], ['sessions.content'], ['prompt.attach', 'tools']]) {
      const { run, sent } = slots({ permissions })
      await run({ sessionId: 's1' })
      expect(sent(), permissions.join()).not.toHaveProperty('session')
      expect(JSON.stringify(sent())).not.toContain('s1')
    }
    const permissions = ['sessions.summary']
    const { run, sent } = slots({ permissions })
    await run({ sessionId: 's1' })
    expect(sent().session).toEqual({ ...SESSION, permissions })
    await run({ sessionId: 'gone' })
    expect(sent()).not.toHaveProperty('session')
  })

  it('names a session or a project of a menu by what the plugin may see of it', async () => {
    const inSession = { kind: 'session', id: 's1' } as const
    const refused = { ok: false, error: { code: 'not_found' } }
    const none = slots()
    expect(await none.run({ entryId: 'menu', subject: inSession })).toEqual(refused)
    expect(none.ask).not.toHaveBeenCalled()
    const { run, sent } = slots({ permissions: ['sessions.summary'] })
    await run({ entryId: 'menu', subject: inSession })
    expect(sent()).toMatchObject({ in: 'session', session: { id: 's1' } })
    await run({ entryId: 'menu', subject: { kind: 'project', path: '/work' } })
    expect(sent()).toEqual({
      slot: 'menu.item',
      id: 'menu',
      locale: 'en',
      in: 'project',
      project: { projectKey: 'k1', projectName: 'Work' },
    })
    expect(await run({ entryId: 'menu', subject: { kind: 'project', path: '/etc' } })).toEqual(
      refused,
    )
    // It says it stands in those two menus, and in no other.
    expect(await run({ entryId: 'menu', subject: text })).toEqual(refused)
  })

  it('is nothing for what the entry does not take, and for what is gone', async () => {
    const { run, ask } = slots({ permissions: ['sessions.summary'] })
    const refused = { ok: false, error: { code: 'not_found' } }
    // One subject in place of another would tell it more than the button it was clicked on.
    expect(await run({ entryId: 'text', subject: site })).toEqual(refused)
    expect(await run({ entryId: 'site', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'artifact', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'page', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'top', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'top', subject: { kind: 'draft', text: 'x' } })).toEqual(refused)
    expect(await run({ entryId: 'line', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'nope' })).toEqual(refused)
    expect(await run({ pluginId: 'off' })).toEqual(refused)
    expect(await run({ entryId: 'artifact', subject: { kind: 'artifact', id: 'gone' } })).toEqual(
      refused,
    )
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('what an action answers', () => {
  it('is a notice, an error or a view of the plugin’s outside its own page', async () => {
    expect(await slots({ answer: { notice: 'Done' } }).run({})).toEqual({
      ok: true,
      notice: 'Done',
    })
    expect(await slots().run({})).toEqual({ ok: true })
    expect(await slots({ answer: { open: { view: 'board' } } }).run({})).toMatchObject({
      ok: true,
      open: { view: 'board' },
    })
    expect(await slots({ answer: { error: 'No key' } }).run({})).toMatchObject({
      ok: false,
      error: { detail: 'No key' },
    })
    for (const answer of [{ open: { view: 'about' } }, { open: { view: 'nope' } }, { notice: 7 }]) {
      expect(await slots({ answer }).run({})).toMatchObject({
        ok: false,
        error: { code: 'invalid' },
      })
    }
  })
})

describe('what an action does to the draft', () => {
  const draft: PluginSlotSubject = { kind: 'draft', text: 'fix it' }

  it('is only in the composer, and only text', async () => {
    const answer = { insert: ' please', replace: 'Fix it.' }
    expect(await slots({ answer }).run({ entryId: 'draft', subject: draft })).toMatchObject(answer)
    expect(await slots({ answer }).run({})).toEqual({ ok: true })
    for (const wrong of [{ insert: 7 }, { replace: ['a'] }, { insert: 'x'.repeat(150_001) }]) {
      expect(
        await slots({ answer: wrong }).run({ entryId: 'draft', subject: draft }),
      ).toMatchObject({ ok: false, error: { code: 'invalid' } })
    }
  })

  it('tells New session composer actions the chosen project only by permission (#10951)', async () => {
    const withProject: PluginSlotSubject = {
      kind: 'draft',
      text: 'fix it',
      projectPath: '/work',
    }

    for (const entryId of ['draft', 'composer-menu'] as const) {
      // Without workspace.read or sessions.summary (including projects.paths alone), nothing is sent.
      for (const permissions of [[], ['prompt.attach'], ['projects.paths']]) {
        const { run, sent } = slots({ permissions })
        expect(await run({ entryId, subject: withProject })).toEqual({ ok: true })
        expect(sent(), `${entryId}:${permissions.join(',')}`).not.toHaveProperty('project')
        expect(JSON.stringify(sent())).not.toContain('projectKey')
        expect(JSON.stringify(sent())).not.toContain('/work')
      }

      // With workspace.read or sessions.summary, projectKey and projectName are sent, without projectPath.
      for (const basePermission of ['workspace.read', 'sessions.summary']) {
        const withoutPath = slots({ permissions: [basePermission] })
        expect(await withoutPath.run({ entryId, subject: withProject })).toEqual({ ok: true })
        expect(withoutPath.sent().project).toEqual({ projectKey: 'k1', projectName: 'Work' })
        expect(withoutPath.sent().project).not.toHaveProperty('projectPath')

        // Adding projects.paths adds projectPath.
        const withPath = slots({ permissions: [basePermission, 'projects.paths'] })
        expect(await withPath.run({ entryId, subject: withProject })).toEqual({ ok: true })
        expect(withPath.sent().project).toEqual({
          projectKey: 'k1',
          projectName: 'Work',
          projectPath: '/work',
        })
      }
    }

    // No project chosen, unknown path, or an open session: no project field is added, and clicks still run.
    const allowed = slots({ permissions: ['workspace.read', 'sessions.summary', 'projects.paths'] })
    expect(await allowed.run({ entryId: 'draft', subject: draft })).toEqual({ ok: true })
    expect(allowed.sent()).not.toHaveProperty('project')

    expect(
      await allowed.run({
        entryId: 'draft',
        subject: { kind: 'draft', text: 'fix it', projectPath: '/etc' },
      }),
    ).toEqual({ ok: true })
    expect(allowed.sent()).not.toHaveProperty('project')

    expect(await allowed.run({ entryId: 'draft', subject: withProject, sessionId: 's1' })).toEqual({
      ok: true,
    })
    expect(allowed.sent()).not.toHaveProperty('project')
    expect(allowed.sent().session).toBeDefined()
  })
})

describe('the lines an entry shows', () => {
  it('are what its script set last, and asked for while it set none', async () => {
    const { host, board, ask, sent } = slots({ answer: { text: ' 3  open ', tone: 'warning' } })
    const shown = { ok: true, items: [{ text: '3 open', tone: 'warning' }] }
    expect(await host.items('on', 'line', 's1')).toEqual(shown)
    expect(sent()).toEqual({ slot: 'statusbar.item', id: 'line', locale: 'en' })
    await host.items('on', 'line', 's1')
    expect(ask).toHaveBeenCalledTimes(1)
    await host.items('on', 'line', 's1', true)
    expect(ask).toHaveBeenCalledTimes(2)
    board.set('on', 'line', 's1', { items: [] })
    expect(await host.items('on', 'line', 's1')).toEqual({ ok: true, items: [] })
    // In another language only what it answered is asked for again.
    board.forgetAnswers()
    expect(await host.items('on', 'line', 's1')).toEqual({ ok: true, items: [] })
    expect(ask).toHaveBeenCalledTimes(2)
    // Another session is another line.
    await host.items('on', 'line', 's2')
    expect(ask).toHaveBeenCalledTimes(3)
    board.forgetAnswers()
    await host.items('on', 'line', 's2')
    expect(ask).toHaveBeenCalledTimes(4)
  })

  it('keep an answer given without a session to where there is none', async () => {
    const { host, board, ask } = slots({ answers: [null, { text: 'one' }, { text: 'none' }] })
    const shows = (text: string) => ({ ok: true, items: [{ text }] })
    expect(await host.items('on', 'rows')).toEqual({ ok: true, items: [] })
    expect(await host.items('on', 'rows', 's1')).toEqual(shows('one'))
    await host.items('on', 'rows')
    expect(ask).toHaveBeenCalledTimes(2)
    // What the plugin sets everywhere shows everywhere, and stays when it is asked again.
    board.set('on', 'rows', null, { items: [{ text: 'all' }] })
    expect(await host.items('on', 'rows')).toEqual(shows('all'))
    expect(await host.items('on', 'rows', 's2')).toEqual(shows('all'))
    expect(await host.items('on', 'rows', undefined, true)).toEqual(shows('none'))
    expect(await host.items('on', 'rows')).toEqual(shows('none'))
    expect(await host.items('on', 'rows', 's2')).toEqual(shows('all'))
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('are what is set everywhere later, in place of every answer before it', async () => {
    const answers = [null, { text: 'one' }, { text: 'eins' }, { text: 'other' }]
    const { host, board, ask } = slots({ answers })
    const shows = (text: string) => ({ ok: true, items: [{ text }] })
    const read = (session?: string, locale?: 'zh-CN') =>
      host.items('on', 'line', session, false, locale)
    expect(await read('s1')).toEqual({ ok: true, items: [] })
    expect(await read('s2')).toEqual(shows('one'))
    expect(await read('s2', 'zh-CN')).toEqual(shows('eins'))
    expect(await host.items('on', 'rows', 's2')).toEqual(shows('other'))
    board.set('on', 'line', null, { items: [{ text: 'later' }] })
    for (const session of [undefined, 's1', 's2', 's3']) {
      expect(await read(session), session).toEqual(shows('later'))
      expect(await read(session, 'zh-CN'), session).toEqual(shows('later'))
    }
    // Another entry keeps its answer.
    expect(await host.items('on', 'rows', 's2')).toEqual(shows('other'))
    expect(ask).toHaveBeenCalledTimes(4)
  })

  it('stay what was set for one session when another or all are set later', async () => {
    const { host, board, ask } = slots({ answers: [{ text: 'asked' }, { text: 'two' }] })
    const shows = (text: string) => ({ ok: true, items: [{ text }] })
    board.set('on', 'line', 's1', { items: [{ text: 'own' }] })
    // An answer covers what was set before it, and goes when something is set after it.
    expect(await host.items('on', 'line', 's1', true)).toEqual(shows('asked'))
    expect(await host.items('on', 'line', 's2')).toEqual(shows('two'))
    board.set('on', 'line', 's3', { items: [{ text: 'three' }] })
    expect(await host.items('on', 'line', 's1')).toEqual(shows('asked'))
    expect(await host.items('on', 'line', 's2')).toEqual(shows('two'))
    board.set('on', 'line', null, { items: [{ text: 'all' }] })
    expect(await host.items('on', 'line', 's1')).toEqual(shows('own'))
    expect(await host.items('on', 'line', 's2')).toEqual(shows('all'))
    expect(await host.items('on', 'line', 's3')).toEqual(shows('three'))
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('are answered in each language by itself, and set for all of them', async () => {
    const { host, board, ask, sent } = slots({ answers: [{ text: 'open' }] })
    const read = (locale?: 'en' | 'zh-CN') => host.items('on', 'line', 's1', false, locale)
    await read('zh-CN')
    expect(sent()).toMatchObject({ locale: 'zh-CN' })
    // One that says none is told the host's.
    await read()
    expect(sent()).toMatchObject({ locale: 'en' })
    await read('en')
    await read('zh-CN')
    expect(ask).toHaveBeenCalledTimes(2)
    board.set('on', 'line', 's1', { items: [{ text: 'set' }] })
    const set = { ok: true, items: [{ text: 'set' }] }
    expect([await read('en'), await read('zh-CN')]).toEqual([set, set])
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('are none for a script that gives none, and an error for one that answers badly', async () => {
    expect(await slots({ answers: null }).host.items('on', 'line')).toEqual({ ok: true, items: [] })
    const wrong: unknown[] = [
      'text',
      { text: '' },
      { text: 'a', progress: 101 },
      { text: 'a', url: 'file:///etc/passwd' },
      { text: 'a', url: 'javascript:alert(1)' },
      { text: 'a', open: { view: 'about' } },
      [{ text: 'a' }, { text: 'b' }],
    ]
    for (const answer of wrong) {
      expect(
        await slots({ answer }).host.items('on', 'line'),
        JSON.stringify(answer),
      ).toMatchObject({ ok: false, error: { code: 'invalid' } })
    }
    const rows = [{ text: 'a' }, { text: 'b' }]
    expect(await slots({ answer: rows }).host.items('on', 'rows')).toMatchObject({ items: rows })
    const { host, ask } = slots({ answer: { text: 'a' } })
    for (const entry of ['text', 'page', 'nope']) {
      expect(await host.items('on', entry)).toMatchObject({ error: { code: 'not_found' } })
    }
    expect(ask).not.toHaveBeenCalled()
  })

  it('lead nowhere, not to an error, when the script listens to no click', async () => {
    const { run } = slots({ answers: null })
    expect(await run({ entryId: 'line', subject: { kind: 'item' } })).toEqual({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(await run({})).toMatchObject({ error: { code: 'failed' } })
  })

  it('are named for the menu bar without waking a script', () => {
    const { host, ask } = slots({ answer: { text: 'a' } })
    expect(host.placed('tray.widget')).toEqual([
      { pluginId: 'on', entryId: 'tile', plugin: 'On', title: 'Act', icon: 'bug' },
    ])
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('the results of a source', () => {
  it('are the first of what it gives, each with its own id', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, title: `Row ${i}` }))
    const { host, sent } = slots({ answer: rows })
    const found = await host.search('on', 'find', 'row')
    expect(found).toMatchObject({ ok: true, rows: rows.slice(0, 20) })
    expect(sent()).toEqual({ id: 'find', query: 'row', locale: 'en' })
    expect(await slots().host.search('on', 'find', 'x')).toEqual({ ok: true, rows: [] })
    for (const answer of [[rows[0], rows[0]], [{ id: 'a' }], { rows }]) {
      expect(await slots({ answer }).host.search('on', 'find', 'x')).toMatchObject({ ok: false })
    }
  })
})

describe('a file in a plugin’s format', () => {
  const given = { of: 'conversation', title: 'Plan', text: 'one' } as const

  it('is made of what it gives for each part of the text, in their order', async () => {
    const long = `${'a'.repeat(399_999)}\u{1f600}${'b'.repeat(10)}`
    expect(textParts(long).join('')).toBe(long)
    expect(textParts(long)[0]).toHaveLength(399_999)
    expect(textParts('')).toEqual([''])
    const { host, ask } = slots({
      answers: [{ text: 'A', name: '../a/plan.html' }, { base64: 'Qg==' }],
    })
    expect(await host.export('on', 'file', { ...given, text: long })).toEqual({
      ok: true,
      name: '.. a plan.html',
      content: [{ text: 'A' }, { base64: 'Qg==' }],
    })
    expect(ask.mock.calls.map((call) => (call[3] as { part: number }).part)).toEqual([1, 2])
  })

  it('is an error when it gives none, or what is not a file', async () => {
    for (const answer of [
      null,
      { name: 'a.txt' },
      { text: 7 },
      { base64: '<>' },
      { error: 'No' },
    ]) {
      expect(await slots({ answer }).host.export('on', 'file', given)).toMatchObject({ ok: false })
    }
  })
})

describe('the base64 of a file', () => {
  const given = { of: 'conversation', title: 'Plan', text: 'one' } as const

  it('is taken exactly when the window can decode it', async () => {
    const decodes = (text: string) => {
      try {
        return atob(text) !== undefined
      } catch {
        return false
      }
    }
    const texts = ['', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef'].flatMap((text) =>
      ['', '=', '==', '==='].map((end) => text + end),
    )
    expect(texts.filter(decodes)).toEqual(expect.arrayContaining(['ab', 'abc', 'ab==', 'abc=']))
    for (const base64 of texts) {
      const made = await slots({ answer: { base64 } }).host.export('on', 'file', given)
      expect(made, base64).toMatchObject(
        decodes(base64)
          ? { ok: true, content: [{ base64 }] }
          : { ok: false, error: { code: 'invalid' } },
      )
    }
  })
})

describe('an entry that is only offered', () => {
  it('is one of a slot nothing takes on its own, and every further way to the same view', () => {
    const entry = (slot: PluginSlotDecl['slot'], id: string, more = {}): PluginSlotDecl => ({
      slot,
      id,
      title,
      ...more,
    })
    const all = [
      entry('statusbar.item', 'line', { view: 'board' }),
      entry('sidebar.page', 'page', { view: 'board' }),
      entry('board.status', 'rows', { view: 'other' }),
      entry('composer.action', 'draft', { of: 'page' }),
      entry('tray.widget', 'tile'),
      entry('message.action', 'text'),
    ]
    expect(all.filter((item) => slotOffered(item, all)).map((item) => item.id)).toEqual([
      'line',
      'draft',
      'tile',
    ])
  })
})
