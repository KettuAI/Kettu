// Plugins that run by themselves, ask the system for something and call one another, with their
// scripts in the real engine behind a whole host. Only main is played by the test.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginSystemAnswer, PluginSystemCall } from '@shared/plugin-system'
import type { PluginPlan } from '@shared/plugins'
import { startTestHost, TestPort, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const WORDS = {
  entry: {
    provides: [{ name: 'shout', description: 'Makes a word loud' }],
  },
  script: `
    exports.shout = (word, { from }) => String(word).toUpperCase() + ' for ' + from.plugin
    exports.hidden = () => 'not offered'
  `,
}

const WATCH = {
  entry: {
    permissions: [
      'background',
      'system.notify',
      'system.open',
      'system.clipboard',
      'system.shortcuts',
      'plugins.call',
      'files.read',
    ],
    background: { start: true, every: '1h' },
    requires: ['local:words'],
    slots: [
      { slot: 'notice.kind', id: 'loud', title: 'Loud words' },
      { slot: 'search.source', id: 'words', title: 'Words' },
    ],
    settings: [
      { type: 'section', title: 'Limits' },
      { key: 'limit', type: 'number', title: 'Limit', min: 1, max: 9 },
      { key: 'days', type: 'multiselect', title: 'Days', options: ['mon', 'tue'].map(named) },
      { key: 'folder', type: 'folder', title: 'Folder', required: true },
    ],
    actions: [
      { id: 'open', title: 'Open' },
      { id: 'read', title: 'Read' },
    ],
  },
  script: `
    const settings = async () => Promise.all(['limit', 'days', 'folder'].map((key) => kettu.call('settings.get', key)))
    kettu.call('system.shortcuts.register', 'Mod+Shift+L').catch((error) => console.error(error.message))
    kettu.on('system.shortcut', async () => {
      await kettu.call('system.open', 'https://example.com/pressed')
      await kettu.call('system.open', 'https://example.com/again').catch((error) => console.error(error.message))
    })
    kettu.on('system.notificationClicked', ({ onClick }) => kettu.call('system.open', onClick))
    kettu.on('action.run', async ({ action }) => {
      if (action === 'open') {
        await kettu.call('system.open', { project: 'PROJECT', path: 'notes.txt' })
        return { notice: 'Opened' }
      }
      const loud = await kettu.call('plugins.call', 'local:words', 'shout', 'hey')
      const hidden = await kettu.call('plugins.call', 'local:words', 'hidden').catch((error) => error.message)
      await kettu.call('background.schedule', 'later', { every: '5m' })
      const { schedules } = await kettu.call('background.list')
      const [limit, days, folder] = await settings()
      await kettu.call('system.notify', { id: 'n', title: loud, onClick: 'https://example.com/clicked' })
      const { shown } = await kettu.call('system.notify', { id: 'k', kind: 'loud', title: loud })
      const kind = await kettu.call('system.notify', { kind: 'words', title: loud }).catch((error) => error.message.slice(0, 40))
      return { notice: JSON.stringify({ loud, shown, kind, hidden, names: schedules.map((s) => s.name), settings: [limit, days, folder === 'PROJECT'], text: (await kettu.call('files.read', { setting: 'folder', path: 'notes.txt' })).text }) }
    })
  `,
}

const offered = (name: string) => ({ name, description: name })

function named(value: string) {
  return { value, title: value }
}

async function started() {
  // A project of the user's is not in Kettu's own data, where the harness would put it.
  const projectDir = await tempFolder('kettu-plugin-project-')
  const host = await startTestHost({ pluginHost: true, projectDir })
  hosts.push(host)
  // A window of the app, whose clicks are the user's.
  const window = new TestPort()
  host.host.connect(window, null, null, 1)
  const asked: PluginSystemCall[] = []
  const answer = (call: PluginSystemCall): PluginSystemAnswer => ({
    ok: true,
    value: call.kind === 'notify' ? call.noticeKind === undefined : null,
  })
  // Main's part: each call the host sends is answered as main would.
  let read = 0
  const main = setInterval(() => {
    for (; read < host.sent.length; read++) {
      const message = host.sent[read]!
      if (message.type !== 'host:plugin-system') continue
      asked.push(message.call)
      host.host.pluginSystem.answered(message.callId, answer(message.call))
    }
  }, 5)
  const stop = host.stop
  host.stop = async () => {
    await stop()
    clearInterval(main)
  }
  const dir = await tempFolder('kettu-plugin-background-')
  const inspect = async (
    name: string,
    { entry, script }: { entry: object; script: string },
  ): Promise<PluginPlan> => {
    const folder = path.join(dir, name)
    await mkdir(folder, { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name,
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1, api: 1, script: './main.js', ...entry } },
      }),
    )
    await writeFile(path.join(folder, 'main.js'), script.replaceAll('PROJECT', host.project))
    return window.request('plugins.inspect', { source: { kind: 'local', path: folder } })
  }
  return { host, window, asked, inspect }
}

const plugin = async (window: TestPort, id: string) =>
  (await window.request('plugins.list', undefined)).plugins.find((item) => item.id === id)!

describe('a plugin that runs in the background', () => {
  it('stays loaded, holds its shortcut, calls the one it needs and is let go when off', async () => {
    const { host, window, asked, inspect } = await started()
    await window.request('projects.add', { path: host.project })
    await writeFile(path.join(host.project, 'notes.txt'), 'Buy milk')
    const alone = await inspect('watch', WATCH)
    expect(alone.requires).toMatchObject([{ plugin: 'local:words', state: 'unavailable' }])
    const words = await window.request('plugins.install', {
      token: (await inspect('words', WORDS)).token,
    })
    const plan = await inspect('watch', WATCH)
    expect(plan.requires).toMatchObject([{ plugin: 'local:words', state: 'installed' }])
    const { id } = await window.request('plugins.install', { token: plan.token })

    // Nobody opened it: the host loaded it, and its shortcut is held and on its page.
    await vi.waitFor(async () => {
      expect((await plugin(window, id)).shortcuts).toEqual(['Mod+Shift+L'])
    }, 10_000)
    const page = await plugin(window, id)
    expect(page.background).toMatchObject({ start: true, schedules: [{ name: 'default' }] })
    expect(page.background!.lastWokeAt).not.toBeNull()
    expect(page.contents.settings.map(({ key, type }) => [key, type])).toEqual([
      ['folder', 'string'],
    ])
    expect(page.contents.allSettings).toHaveLength(3)

    // Settings are checked for their type and for what is on this computer.
    const set = (key: string, value: never) =>
      window.request('plugins.setSetting', { pluginId: id, key, value })
    await expect(set('limit', 12 as never)).rejects.toThrow(/at most 9/)
    await expect(set('folder', '/no/such/folder' as never)).rejects.toThrow()
    await set('limit', 4 as never)
    await set('days', ['tue'] as never)
    await set('folder', host.project as never)

    const { notice } = (await window.request('plugins.actionRun', {
      pluginId: id,
      actionId: 'read',
    })) as { notice: string }
    expect(JSON.parse(notice)).toEqual({
      loud: 'HEY for local:watch',
      // Main said that the user has this kind off, and an entry of another slot is no kind.
      shown: false,
      kind: 'words is not a kind of notification in t',
      hidden: expect.stringContaining('offers no function'),
      names: ['later', 'default'],
      // Only whether the folder matches: a notice is cut at 300 characters, and a path can be long.
      settings: [4, ['tue'], true],
      text: 'Buy milk',
    })
    // The page says what the folder opens: a whole disk is too much.
    expect((await plugin(window, id)).reach).toEqual({ folder: 'open' })
    await set('folder', path.parse(host.project).root as never)
    expect((await plugin(window, id)).reach).toEqual({ folder: 'nothing' })
    const did = async (pluginId: string) =>
      (await window.request('plugins.activity', { pluginId })).entries.map(
        ({ kind, target }) => `${kind} ${target}`,
      )
    expect(await did(id)).toContain('plugin words')
    expect(await did(words.id)).toEqual(['called watch'])

    // A press of its shortcut lets it open one thing, and so does a click on its notification.
    const opened = () => asked.flatMap((call) => (call.kind === 'open-url' ? call.url : []))
    host.host.pluginSystem.happened({ kind: 'shortcut', pluginId: id, accelerator: 'Mod+Shift+L' })
    await vi.waitFor(() => expect(host.pluginLogs.join()).toContain('only for the user'), 10_000)
    expect(opened()).toEqual(['https://example.com/pressed'])
    host.host.pluginSystem.happened({ kind: 'notification-clicked', pluginId: id, id: 'n' })
    await vi.waitFor(() => expect(opened()).toHaveLength(2), 10_000)
    // Nothing the plugin did not register reaches it, whatever main is made to say.
    host.host.pluginSystem.happened({ kind: 'shortcut', pluginId: id, accelerator: 'Mod+Alt+Q' })

    // A click in the window of this computer opens a file of the project, one on a phone does not.
    const done = await window.request('plugins.actionRun', { pluginId: id, actionId: 'open' })
    expect(done).toEqual({ ok: true, notice: 'Opened' })
    expect(asked.at(-1)).toEqual({
      kind: 'open-file',
      path: path.join(host.project, 'notes.txt'),
      root: host.project,
    })
    // Its page names the project, not where that is.
    expect(await did(id)).toContain(`system ${path.basename(host.project)}/notes.txt`)
    const phone = host.connect({ id: 'dev-iphone', name: 'iPhone' })
    expect(
      await phone.request('plugins.actionRun', { pluginId: id, actionId: 'open' }),
    ).toMatchObject({ ok: false, error: { detail: expect.stringContaining('another device') } })

    await window.request('plugins.setEnabled', { pluginId: id, enabled: false })
    await vi.waitFor(
      () => expect(asked.at(-1)).toEqual({ kind: 'shortcut-unregister', pluginId: id }),
      10_000,
    )
    expect((await plugin(window, id)).shortcuts).toBeUndefined()
  })

  it('lends nothing of its own to a plugin it calls, nor gets more than that one offers', async () => {
    const { window, inspect } = await started()
    const install = async (name: string, plugin: { entry: object; script: string }) =>
      window.request('plugins.install', { token: (await inspect(name, plugin)).token })
    await install('narrow', {
      entry: { permissions: ['automation'], provides: ['sessions', 'routines'].map(offered) },
      script: `
        exports.sessions = () => kettu.call('sessions.list')
        exports.routines = async () => (await kettu.call('tools.call', 'list_routines')).failed
      `,
    })
    const { id } = await install('caller', {
      entry: {
        permissions: ['plugins.call', 'sessions.summary'],
        actions: [{ id: 'try', title: 'Try' }],
      },
      script: `
        const said = (call) => call.catch((error) => error.message)
        const other = (fn) => said(kettu.call('plugins.call', 'local:narrow', fn))
        kettu.on('action.run', async () => ({
          notice: JSON.stringify([
            Array.isArray((await kettu.call('sessions.list')).sessions),
            await other('sessions'),
            await said(kettu.call('tools.call', 'list_routines')),
            await other('routines'),
          ]),
        }))
      `,
    })
    const { notice } = (await window.request('plugins.actionRun', {
      pluginId: id,
      actionId: 'try',
    })) as { notice: string }
    expect(JSON.parse(notice)).toEqual([
      true,
      expect.stringContaining('needs the permission "sessions.summary"'),
      expect.stringContaining('needs the permission "automation"'),
      false,
    ])
  })
})
