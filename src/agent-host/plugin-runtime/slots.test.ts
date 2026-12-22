import { describe, expect, it, vi } from 'vitest'
import type { PluginSlotDecl, PluginSlotRunRequest } from '@shared/plugin-slots'
import type { PluginViewDecl } from '@shared/plugin-views'
import { PluginSlots, type PluginSlotClick, type PluginSlotsDeps } from './slots'

const title = { en: 'Act' }
const SLOTS: PluginSlotDecl[] = [
  { slot: 'sidebar.page', id: 'page', title, view: 'board' },
  { slot: 'message.action', id: 'text', title },
  { slot: 'artifact.action', id: 'artifact', title },
  { slot: 'browser.action', id: 'site', title },
]
const VIEWS: PluginViewDecl[] = [
  { id: 'board', kind: 'list', title },
  { id: 'about', kind: 'detail', title, page: true },
]
const SESSION = { id: 's1', title: 'Secret plan', project: '/work' }

function slots(options: { permissions?: string[]; answer?: unknown } = {}) {
  const ask = vi.fn<PluginSlotsDeps['ask']>(async () => ({
    ok: true,
    reply: { answers: [options.answer ?? null], errors: [] },
  }))
  const deps: PluginSlotsDeps = {
    slots: (id) => (id === 'on' ? SLOTS : []),
    views: () => VIEWS,
    permissions: () => options.permissions ?? [],
    artifact: async (id) => (id === 'a1' ? { title: 'Report', type: 'document' } : null),
    session: async (id, permissions) =>
      id === 's1' ? ({ ...SESSION, permissions } as never) : null,
    ask,
    locale: () => 'en',
    log: () => {},
  }
  const host = new PluginSlots(deps)
  const run = (click: Partial<PluginSlotClick>) =>
    host.run({ pluginId: 'on', entryId: 'text', subject: { kind: 'text', text: 'hi' }, ...click })
  return { run, ask, sent: () => ask.mock.calls.at(-1)?.[3] as PluginSlotRunRequest }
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

  it('is nothing for what the entry does not take, and for what is gone', async () => {
    const { run, ask } = slots({ permissions: ['sessions.summary'] })
    const refused = { ok: false, error: { code: 'not_found' } }
    // One subject in place of another would tell it more than the button it was clicked on.
    expect(await run({ entryId: 'text', subject: site })).toEqual(refused)
    expect(await run({ entryId: 'site', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'artifact', subject: text })).toEqual(refused)
    expect(await run({ entryId: 'page', subject: text })).toEqual(refused)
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
