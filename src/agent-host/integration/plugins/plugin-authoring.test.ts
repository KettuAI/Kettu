// What an agent goes through to write a plugin, with the real plugin host: start one, have it
// added, look at its view, break it, load it again and read why it does not work.

import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { EXTERNAL_MCP_CONN_PREFIX, EXTERNAL_MCP_STARTER } from '@shared/external-mcp'
import { pluginCallerId } from '@shared/plugin-caller'
import type { ExtensionTools } from '../../marketplace/extension-tools'
import { startTestHost, type TestHost } from '../../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const textOf = (result: CallToolResult): string =>
  result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')

it('starts a plugin, shows what its view answers and says what a change broke', async () => {
  const host = await startTestHost({ pluginHost: true })
  hosts.push(host)
  const window = host.connect()
  const session = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(session.id)
  await window.untilStatus(session.id, 'ready')
  const { extensionTools } = host.host as unknown as { extensionTools: ExtensionTools }
  const call = (name: string, input: unknown): Promise<CallToolResult> =>
    extensionTools.call({ sessionId: session.id, project: host.project }, name, input)

  expect(textOf(await call('create_plugin', { path: 'first' }))).toContain('Wrote the plugin')
  const folder = path.join(host.project, 'first')
  // Its own test runs with the harness that was put beside it, every file of it included.
  const { stdout } = await promisify(execFile)(process.execPath, ['--test'], {
    cwd: folder,
    env: { PATH: process.env.PATH },
  })
  expect(stdout).toMatch(/pass 1\b/)
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: folder } })
  expect(plan.contents.warnings).toEqual([])
  await window.request('plugins.install', { token: plan.token })

  const shown = await call('check_plugin', { plugin: 'first', view: 'sessions', action: 'open' })
  expect(shown.structuredContent).toMatchObject({
    state: 'ready',
    view: { ok: true, view: { rows: [] } },
    action: { ok: true, open: { view: 'sessions' } },
  })

  const file = path.join(folder, 'sh.kettu', 'main.js')
  const script = await readFile(file, 'utf8')
  await writeFile(file, `console.log('second version')\n${script}`)
  expect(textOf(await call('reload_plugin', { plugin: 'first' }))).toContain('second version')

  // What another caller than a session may do with the same plugin, through the same tools.
  for (const caller of [
    { sessionId: pluginCallerId('p1', 1), project: '' },
    {
      sessionId: `${EXTERNAL_MCP_CONN_PREFIX}1`,
      project: host.project,
      external: { starterId: EXTERNAL_MCP_STARTER, label: 'Client', transport: 'http' as const },
    },
  ]) {
    for (const [name, input] of [
      ['reload_plugin', {}],
      ['check_plugin', { view: 'sessions' }],
      ['check_plugin', { action: 'open' }],
    ] as const) {
      const none = await extensionTools.call(caller, name, { plugin: 'first', ...input })
      expect(none.isError, `${caller.sessionId} ${name}`).toBe(true)
    }
    const state = await extensionTools.call(caller, 'check_plugin', { plugin: 'first' })
    expect(state.structuredContent).toMatchObject({ state: 'ready' })
  }

  // A skill is the user's to agree to when it is new and when it changes, not when it is the same.
  const skill = path.join(folder, 'skills', 'review', 'SKILL.md')
  await mkdir(path.dirname(skill), { recursive: true })
  for (const text of ['Review.', 'Review twice.']) {
    await writeFile(skill, `---\nname: review\ndescription: Reviews.\n---\n${text}\n`)
    const asks = await call('reload_plugin', { plugin: 'first' })
    expect(asks.isError).toBe(true)
    expect(textOf(asks)).toContain('the skill review')
    const agreed = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    await window.request('plugins.install', { token: agreed.token })
    expect((await call('reload_plugin', { plugin: 'first' })).isError).toBeFalsy()
  }

  await writeFile(file, 'const = 1')
  expect(textOf(await call('reload_plugin', { plugin: 'first' }))).toContain('does not load')

  const manifest = path.join(folder, 'plugin.json')
  const grown = (await readFile(manifest, 'utf8')).replace(
    '"sessions.summary"',
    '"sessions.summary", "sessions.start"',
  )
  await writeFile(manifest, grown)
  const refused = await call('reload_plugin', { plugin: 'first' })
  expect(refused.isError).toBe(true)
  expect(textOf(refused)).toContain('sessions.start')
})
