// A real plugin in a whole host: a session's project key leads its file, program and Git calls to
// that project, and what it started ends with the host.

import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGitService } from '../../git/service'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const NODE = JSON.stringify(process.execPath)
const script = (elsewhere: string): string => `
  const ask = async (name, options) => {
    try {
      const value = await kettu.call(name, options)
      console.log('SEEN ' + JSON.stringify({ name, value }))
      return value
    } catch (error) {
      console.log('SEEN ' + JSON.stringify({ name, refused: String(error.message) }))
    }
  }
  kettu.on('action.run', async () => {
    const { sessions } = await kettu.call('sessions.list')
    const project = sessions[0].projectKey
    await ask('files.read', { project, path: 'note.txt' })
    await ask('git.status', { project })
    const args = ['-e', 'console.log(process.cwd(), process.env.MY_API_KEY)']
    await ask('process.run', { project, command: ${NODE}, args })
    await ask('files.write', { path: ${JSON.stringify(path.join(elsewhere, '.zshrc'))}, text: 'x' })
    await ask('process.start', { command: ${NODE}, args: ['-e', 'setInterval(() => {}, 1000)'] })
    await ask('process.list')
  })
`

interface Seen {
  name: string
  value?: Record<string, unknown>
  refused?: string
}

describe('plugin-computer', () => {
  const hosts: TestHost[] = []
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function install(host: TestHost, elsewhere: string): Promise<string> {
    const folder = path.join(await tempFolder('kettu-plugin-computer-'), 'computer')
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    const extension = {
      format: 1,
      script: './sh.kettu/main.js',
      api: 1,
      permissions: [
        'sessions.summary',
        'files.read',
        'files.write',
        'files.anywhere',
        'process.run',
        'git.read',
      ],
      actions: [{ id: 'go', title: { en: 'Go' } }],
    }
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'computer',
        version: '1.0.0',
        extensions: { 'sh.kettu': extension },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), script(elsewhere))
    const window = host.connect()
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    return (await window.request('plugins.install', { token: plan.token })).id
  }

  it('works on the project of a session, and leaves nothing running', async () => {
    const folder = async (name: string) => realpath(await tempFolder(`kettu-${name}-`))
    // The home folder of a test host is Kettu's data folder too, so what is open is outside it.
    const [projectDir, elsewhere] = [await folder('project'), await folder('shell')]
    const host = await startTestHost({
      pluginHost: true,
      projectDir,
      git: createGitService({ env: process.env, log: () => {} }),
      agentEnv: { MY_API_KEY: 'a-credential', ZDOTDIR: elsewhere },
    })
    hosts.push(host)
    const pluginId = await install(host, elsewhere)
    const window = host.connect()
    await window.request('projects.add', { path: projectDir })
    await writeFile(path.join(projectDir, 'note.txt'), 'hello')
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectDir,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('plugins.actionRun', { pluginId, actionId: 'go' })
    const seen = await vi.waitFor(
      () => {
        const all = host.pluginLogs.flatMap((line) => {
          const at = line.indexOf(' SEEN ')
          return at < 0 ? [] : [JSON.parse(line.slice(at + 6)) as Seen]
        })
        expect(all.map((item) => item.name)).toContain('process.list')
        return new Map(all.map((item) => [item.name, item]))
      },
      { timeout: 30_000, interval: 100 },
    )
    expect(seen.get('files.read')?.value).toMatchObject({ text: 'hello' })
    expect(seen.get('git.status')).toEqual({ name: 'git.status', value: null })
    expect(seen.get('process.run')?.value).toMatchObject({ exitCode: 0 })
    expect(String(seen.get('process.run')?.value?.stdout).trim()).toBe(`${projectDir} undefined`)
    expect(seen.get('files.write')?.refused).toMatch(/process\.run/)

    const { pid } = seen.get('process.start')!.value as { pid: number }
    expect(() => process.kill(pid, 0)).not.toThrow()
    await host.stop()
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 })
  })
})
