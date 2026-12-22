// The sample plugin with a program of its own in a whole host: the program starts with it, is told
// of a session, answers a permission request for the user, and is gone when the plugin is off.

import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const SAMPLE = path.resolve('packages/plugin-api/sample-native')

/**
 * Stands in for the window: writes what it is told to show to a file of its own folder, and
 * presses Allow Once as soon as a request is shown.
 */
const PROGRAM = `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const note = (value) => appendFileSync('shown.txt', JSON.stringify(value) + '\\n')
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
note({ pid: process.pid, env: Object.keys(process.env), args: process.argv.slice(2) })
let rest = ''
let answered = null
process.stdin.setEncoding('utf8').on('data', (text) => {
  rest += text
  for (let at; (at = rest.indexOf('\\n')) >= 0; rest = rest.slice(at + 1)) {
    const show = JSON.parse(rest.slice(0, at))
    note(show)
    if (show.request && show.request.id !== answered) {
      answered = show.request.id
      say({ type: 'answer', id: answered, allow: true })
    }
  }
}).on('end', () => process.exit(0))
say({ type: 'hello' })
`

interface Shown {
  pid?: number
  env?: string[]
  args?: string[]
  type?: string
  sessions?: { id: string; state: string }[]
  request?: { id: string; text: string } | null
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A program that is a file of its own is a script here, which only Linux starts like that.
describe.runIf(process.platform === 'linux')('plugin-native', () => {
  const hosts: TestHost[] = []
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function pluginFolder(entry: Record<string, unknown> = {}): Promise<string> {
    const folder = path.join(await tempFolder('kettu-plugin-native-'), 'pulse')
    await cp(SAMPLE, folder, { recursive: true })
    await mkdir(path.join(folder, 'build'), { recursive: true })
    await writeFile(path.join(folder, 'build', 'pulse'), PROGRAM)
    await chmod(path.join(folder, 'build', 'pulse'), 0o755)
    const file = path.join(folder, 'plugin.json')
    const manifest = JSON.parse(await readFile(file, 'utf8')) as {
      extensions: { 'sh.kettu': { native: Record<string, unknown>; permissions: string[] } }
    }
    const kettu = manifest.extensions['sh.kettu']
    const { native } = kettu
    if (entry.background) kettu.permissions.push('background')
    Object.assign(kettu, entry)
    // The test host has no screen, as the daemon.
    native.headless = true
    native.programs = [{ platform: 'linux', arch: process.arch, path: './build/pulse' }]
    await writeFile(file, JSON.stringify(manifest))
    return folder
  }

  it('shows a session, answers its request, and leaves nothing running', async () => {
    const userDataPath = await tempFolder('kettu-host-')
    const agentEnv = { SAMPLE_API_KEY: 'a-credential' }
    const host = await startTestHost({ pluginHost: true, userDataPath, agentEnv })
    hosts.push(host)
    const window = host.connect()
    const { token } = await window.request('plugins.inspect', {
      source: { kind: 'local', path: await pluginFolder() },
    })
    expect(existsSync(path.join(userDataPath, 'marketplace', 'kettu-plugins'))).toBe(false)
    const { id: pluginId, program } = await window.request('plugins.install', { token })
    expect(program).toMatchObject({ bar: null })
    const own = path.join(userDataPath, 'marketplace', 'kettu-plugins', pluginId)
    const shown = async (): Promise<Shown[]> =>
      (await readFile(path.join(own, 'data', 'shown.txt'), 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Shown)
    const pids = async (): Promise<number[]> =>
      (await shown()).flatMap(({ pid }) => (pid ? [pid] : []))
    const state = async (): Promise<string | undefined> =>
      (await window.request('plugins.list', undefined)).plugins.find(({ id }) => id === pluginId)
        ?.program?.state

    await vi.waitFor(async () => expect(await shown()).toHaveLength(2), { timeout: 20_000 })
    const [started, first] = await shown()
    expect(started!.args).toEqual([])
    const names = started!.env!.filter((name) => /KETTU|ELECTRON|API_KEY|TOKEN/.test(name))
    expect(names).toEqual(['KETTU_PLUGIN_PROGRAM'])
    expect(first).toEqual({ type: 'show', sessions: [], request: null })
    expect(await state()).toBe('running')

    await window.request('plugins.setChannelKinds', {
      pluginId,
      channel: 'menu-bar',
      kinds: ['permission'],
    })
    await window.request('projects.add', { path: host.project })
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await vi.waitFor(
      async () => {
        const all = await shown()
        expect(all.some((show) => show.sessions?.some((session) => session.id === id))).toBe(true)
        expect(all.some((show) => show.request)).toBe(true)
        expect(all.at(-1)!.request).toBeNull()
      },
      { timeout: 20_000, interval: 100 },
    )
    // The turn goes on with the answer, which the thread says came from the plugin.
    await window.untilStatus(id, 'ready')
    expect(JSON.stringify(window.entries(id))).toContain('the menu bar')

    const [pid] = await pids()
    await window.request('plugins.setEnabled', { pluginId, enabled: false })
    await vi.waitFor(() => expect(alive(pid!)).toBe(false), { timeout: 10_000 })
    await window.request('plugins.setEnabled', { pluginId, enabled: true })
    await vi.waitFor(async () => expect(await pids()).toHaveLength(2), { timeout: 20_000 })

    // Quitting ends it too, and the next start of Kettu brings it back.
    const second = (await pids())[1]!
    await host.stop()
    await vi.waitFor(() => expect(alive(second)).toBe(false), { timeout: 10_000 })
    const again = await startTestHost({ pluginHost: true, userDataPath, agentEnv })
    hosts.push(again)
    await vi.waitFor(async () => expect(await pids()).toHaveLength(3), { timeout: 20_000 })
    const third = (await pids())[2]!
    await again.connect().request('plugins.uninstall', { pluginId })
    await vi.waitFor(() => expect(alive(third)).toBe(false), { timeout: 10_000 })
    expect(existsSync(own)).toBe(false)
  })

  it('comes back once with a script that stays loaded', async () => {
    const userDataPath = await tempFolder('kettu-host-')
    const host = await startTestHost({ pluginHost: true, userDataPath })
    hosts.push(host)
    const window = host.connect()
    const { token } = await window.request('plugins.inspect', {
      source: { kind: 'local', path: await pluginFolder({ background: { start: true } }) },
    })
    const { id: pluginId } = await window.request('plugins.install', { token })
    const own = path.join(userDataPath, 'marketplace', 'kettu-plugins', pluginId)
    const pids = async (): Promise<number[]> =>
      (await readFile(path.join(own, 'data', 'shown.txt'), 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => (JSON.parse(line) as Shown).pid ?? [])
    const { pluginHost } = host.host as unknown as {
      pluginHost: { loaded(id: string): boolean; release(): void }
    }
    /** One more was started, the ones before are gone, and no other follows. */
    const once = async (count: number): Promise<void> => {
      await vi.waitFor(async () => expect(await pids()).toHaveLength(count), { timeout: 20_000 })
      // Longer than either waits before it brings the script back.
      await new Promise((resolve) => setTimeout(resolve, 3_500))
      const all = await pids()
      expect(all).toHaveLength(count)
      expect(all.map(alive)).toEqual(all.map((_, index) => index === count - 1))
      expect(pluginHost.loaded(pluginId)).toBe(true)
    }
    await once(1)
    await window.request('plugins.reload', { pluginId })
    await once(2)
    // As when the process of the scripts ends by itself.
    pluginHost.release()
    await once(3)
    await window.request('plugins.setEnabled', { pluginId, enabled: false })
    await vi.waitFor(async () => expect((await pids()).filter(alive)).toEqual([]))
  })
})
