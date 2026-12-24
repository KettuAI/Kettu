// Two apps in different languages use one plugin of a whole host at the same time: its script
// answers each in its own language, and in the host's for one that does not say which it shows.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { Locale } from '@shared/locale'
import type { PortDevice } from '@shared/remote/device'
import { startTestHost, type TestHost, type TestPort } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const BROWSER: PortDevice = { id: 'a'.repeat(32), name: 'Browser', pluginFrames: true }
const FRAMES = ['b'.repeat(32), 'c'.repeat(32)] as const

// Every call waits for a second one of its kind, so both are under way at once, and only then says
// which language it was told. `log` is asked alone.
const SCRIPT = `
  const waiting = {}
  const heard = []
  const both = (kind) => new Promise((resolve) => {
    if (waiting[kind]) {
      waiting[kind]()
      delete waiting[kind]
      resolve()
    } else waiting[kind] = resolve
  })
  const on = (event, answer) => kettu.on(event, async (asked) => {
    const { locale } = asked
    await both(event)
    return answer(locale, asked)
  })
  kettu.on('view.data', async ({ view, locale }) => {
    if (view === 'log') return { title: JSON.stringify(heard) }
    await both('view.data')
    return { title: locale }
  })
  on('view.action', (locale) => ({ notice: locale }))
  on('action.run', (locale) => ({ notice: locale }))
  on('ui.message', (locale, { message }) => { heard.push([message, locale]) })
  on('slot.run', (locale) => ({ notice: locale }))
  on('slot.item', (locale) => ({ text: locale }))
  on('slot.search', (locale) => [{ id: 'a', title: locale }])
  on('slot.export', (locale) => locale)
  on('mention.search', (locale) => ({ items: [{ id: 'a', title: locale }] }))
  on('mention.content', (locale) => ({ text: 'In ' + locale }))
  on('link.card', (locale) => ({ label: 'a', title: locale }))
`

const KETTU = {
  format: 1,
  api: 1,
  script: './main.js',
  views: [
    { id: 'page', kind: 'detail', title: 'Page' },
    { id: 'log', kind: 'detail', title: 'Log' },
    { id: 'own', kind: 'custom', title: 'Own', entry: './sh.kettu/ui/own.html', fallback: 'page' },
  ],
  permissions: ['prompt.attach', 'network:example.com'],
  actions: [{ id: 'go', title: 'Go' }],
  mentions: [{ id: 'things', title: 'Things' }],
  links: [{ id: 'thing', patterns: ['https://example.com/{key}'] }],
  slots: [
    { slot: 'message.action', id: 'click', title: 'Click' },
    { slot: 'statusbar.item', id: 'line', title: 'Line' },
    { slot: 'search.source', id: 'find', title: 'Find' },
    { slot: 'export.format', id: 'file', title: 'File', extension: 'txt' },
  ],
}

let host: TestHost
let pluginId: string
let window: TestPort
let browser: TestPort

beforeEach(async () => {
  host = await startTestHost({ pluginHost: true })
  const dir = await tempFolder('kettu-asker-locale-')
  await writeFile(path.join(dir, 'main.js'), SCRIPT)
  await mkdir(path.join(dir, 'sh.kettu/ui'), { recursive: true })
  await writeFile(path.join(dir, 'sh.kettu/ui/own.html'), '<p>Own</p>')
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'asker',
      version: '1.0.0',
      extensions: { 'sh.kettu': KETTU },
    }),
  )
  window = host.connect()
  browser = host.connect(BROWSER)
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
  pluginId = (await window.request('plugins.install', { token: plan.token })).id
})

afterEach(() => host.stop())

/** What each kind of call answers, as the language its script was told. */
function calls(port: TestPort, asker: { locale?: Locale }) {
  const own = { pluginId, ...asker }
  const at = { ...own, viewId: 'page' }
  const notice = (result: { ok: boolean; notice?: string }) => result.notice
  return {
    'view.data': async () => {
      const shown = await port.request('plugins.viewData', at)
      return shown.ok && shown.view.kind === 'detail' ? shown.view.title : shown
    },
    'view.action': async () =>
      notice(await port.request('plugins.viewAction', { ...at, action: 'save' })),
    'action.run': async () =>
      notice(await port.request('plugins.actionRun', { ...own, actionId: 'go' })),
    'slot.run': async () =>
      notice(
        await port.request('plugins.slotRun', {
          ...own,
          entryId: 'click',
          subject: { kind: 'text', text: 'hi' },
        }),
      ),
    'slot.item': async () => {
      const shows = await port.request('plugins.slotItems', {
        ...own,
        entryId: 'line',
        fresh: true,
      })
      return shows.ok ? shows.items[0]?.text : shows
    },
    'slot.search': async () => {
      const found = await port.request('plugins.slotSearch', {
        ...own,
        entryId: 'find',
        query: 'a',
      })
      return found.ok ? found.rows[0]?.title : found
    },
    'slot.export': async () => {
      const file = { entryId: 'file', of: 'artifact', title: 'A', text: 'a' } as const
      const made = await port.request('plugins.slotExport', { ...own, ...file })
      return made.ok ? made.content[0] : made
    },
    'mention.search': async () => {
      const asked = { ...own, source: 'things', query: '' }
      const found = await port.request('plugins.mentionSearch', asked)
      return found.ok ? found.items[0]?.title : found
    },
    'link.card': async () => {
      const asked = { ...own, link: 'thing', url: 'https://example.com/a' }
      const found = await port.request('plugins.linkCard', asked)
      return found.ok ? found.card.title : found
    },
  }
}

const said = (locale: unknown) =>
  Object.fromEntries(
    Object.keys(calls(window, {})).map((event) => [
      event,
      event === 'slot.export' ? { text: locale } : locale,
    ]),
  )

async function together(...askers: { port: TestPort; locale?: unknown }[]) {
  const asked = askers.map(({ port, ...asker }) => calls(port, asker as { locale?: Locale }))
  const answers = askers.map((): Record<string, unknown> => ({}))
  await Promise.all(
    asked.flatMap((all, i) =>
      Object.entries(all).map(async ([event, ask]) => {
        answers[i]![event] = await ask()
      }),
    ),
  )
  return answers
}

it('answers two apps that ask at once each in its own language', async () => {
  const answers = await together({ port: window, locale: 'en' }, { port: browser, locale: 'zh-CN' })
  expect(answers).toEqual([said('en'), said('zh-CN')])
})

it('answers an app that says no language, or one Kettu does not speak, in the host’s', async () => {
  const answers = await together({ port: window }, { port: browser, locale: 'fr' })
  expect(answers).toEqual([said('en'), said('en')])
})

it('tells the script the language of each message of a page', async () => {
  const pages = [
    { port: window, frame: FRAMES[0], locale: 'en' },
    { port: browser, frame: FRAMES[1], locale: 'zh-CN' },
  ] as const
  await Promise.all(
    pages.map(async ({ port, frame, locale }) => {
      await port.request('plugins.frameOpen', { pluginId, viewId: 'own', frame })
      const message = JSON.stringify(locale)
      const heard = await port.request('plugins.frameSay', { frame, message, locale })
      expect(heard).toEqual({ ok: true })
    }),
  )
  const log = await window.request('plugins.viewData', { pluginId, viewId: 'log' })
  if (!log.ok || log.view.kind !== 'detail') throw new Error(JSON.stringify(log))
  const heard = JSON.parse(log.view.title!) as [string, string][]
  expect(heard.sort()).toEqual([
    ['en', 'en'],
    ['zh-CN', 'zh-CN'],
  ])
})

it('adds a mentioned item to a message in the language of the app that sent it', async () => {
  const project = await tempFolder('kettu-asker-project-')
  const send = async (port: TestPort, locale: Locale) => {
    const ref = { kind: 'plugin', pluginId, source: 'things', item: 'a', word: 'a', name: 'A' }
    const { id } = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: project,
      prompt: [
        { type: 'text', text: 'Read @a' },
        { type: 'ref', ref: { ...ref, locale } as never },
      ],
    })
    await port.open(id)
    return vi.waitFor(
      () => {
        const entry = port.entries(id).find((item) => item.kind === 'user')
        const text = entry?.kind === 'user' && entry.attached?.[0]?.items[0]?.text
        if (!text) throw new Error('Not sent yet')
        return text
      },
      { timeout: 10_000 },
    )
  }
  expect(await Promise.all([send(window, 'en'), send(browser, 'zh-CN')])).toEqual([
    'In en',
    'In zh-CN',
  ])
})

it('keeps the lines of each language apart, and tells only the apps in it', async () => {
  const lines = (port: TestPort) =>
    port.events.filter(
      (event): event is Extract<HostEvent, { type: 'plugins.items' }> =>
        event.type === 'plugins.items',
    )
  const read = async (port: TestPort, locale: Locale) => {
    const shows = await port.request('plugins.slotItems', { pluginId, entryId: 'line', locale })
    return shows.ok && shows.items[0]?.text
  }
  const inEach = () => Promise.all([read(window, 'en'), read(browser, 'zh-CN')])
  expect(await inEach()).toEqual(['en', 'zh-CN'])
  // Kept: asked alone, the script would wait for a second call.
  expect(await read(browser, 'zh-CN')).toBe('zh-CN')
  expect(await read(window, 'en')).toBe('en')
  await vi.waitFor(() => {
    expect(lines(window).map(({ shows }) => shows?.items[0]?.text)).toEqual(['en'])
    expect(lines(browser).map(({ shows }) => shows?.items[0]?.text)).toEqual(['zh-CN'])
  })
})
