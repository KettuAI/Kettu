import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/agents'
import { FakeAppServer } from './testing/fake-app-server'
import {
  startTestHost,
  type TestHost,
  type TestHostOptions,
  type TestPort,
} from './testing/harness'
import { tempFolder } from './testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

async function writePlugin(
  folder: string,
  options: {
    name?: string
    script: string
    tools?: { name: string; description: string }[]
    views?: { id: string; kind: string; title: string; page?: boolean; pane?: boolean }[]
    links?: { id: string; patterns: string[] }[]
    settings?: Record<string, unknown>[]
    permissions?: string[]
  },
): Promise<string> {
  await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
  await writeFile(
    path.join(folder, 'plugin.json'),
    JSON.stringify({
      $schema: SCHEMA,
      name: options.name ?? 'acme',
      version: '1.0.0',
      extensions: {
        'sh.kettu': {
          format: 1,
          script: './sh.kettu/main.js',
          api: 1,
          permissions: options.permissions ?? ['tools', 'network:tracker.example.com'],
          ...(options.tools ? { tools: options.tools } : {}),
          ...(options.views ? { views: options.views } : {}),
          ...(options.links ? { links: options.links } : {}),
          ...(options.settings ? { settings: options.settings } : {}),
        },
      },
    }),
  )
  await writeFile(path.join(folder, 'sh.kettu', 'main.js'), options.script)
  return folder
}

async function startHost(options: TestHostOptions = {}) {
  const host = await startTestHost({ pluginHost: true, ...options })
  hosts.push(host)
  const window = host.connect()
  const install = async (folder: string) => {
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    return window.request('plugins.install', { token: plan.token })
  }
  return { host, window, install }
}

async function readySession(window: TestPort, agentId: AgentId, project: string): Promise<string> {
  const { id } = await window.request('sessions.create', { agentId, projectPath: project })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return id
}

function countChangedEvents(window: TestPort): number {
  return window.events.filter((event) => event.type === 'plugins.changed').length
}

it('reloads an active development plugin without an Unknown plugin race window on plugins.changed', async () => {
  const { window, install } = await startHost()
  const dir = await tempFolder('kettu-plugin-reload-race-')
  const folder = path.join(dir, 'tracker')
  const manifest = {
    name: 'tracker',
    permissions: ['network:tracker.example.com'],
    views: [{ id: 'status', kind: 'detail', title: 'Status', page: true }],
    links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
  }
  const makeScript = (tag: string) => `
    kettu.on('view.data', () => ({ title: 'Status ${tag}' }))
    kettu.on('link.card', ({ match }) => ({ label: match.key, title: 'Card ${tag}:' + match.key }))
  `
  await writePlugin(folder, { ...manifest, script: makeScript('v1') })
  const installed = await install(folder)

  // Wake the plugin so reload must deactivate the running QuickJS instance before re-registering.
  expect(
    await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
  ).toMatchObject({ ok: true, view: { kind: 'detail', title: 'Status v1' } })
  expect(
    await window.request('plugins.linkCard', {
      pluginId: installed.id,
      link: 'issue',
      url: 'https://tracker.example.com/issues/T-42',
    }),
  ).toMatchObject({ ok: true, card: { label: 'T-42', title: 'Card v1:T-42' } })
  const beforeRefs = await window.request('plugins.refs', undefined)
  const beforeRev = beforeRefs.plugins[0]?.revision
  expect(beforeRev).toBeTruthy()

  // Update the script on disk and reload. Immediately read viewData and linkCard when
  // plugins.changed arrives; neither may fail with not_found / Unknown plugin.
  await writePlugin(folder, { ...manifest, script: makeScript('v2') })
  const eventsBefore = countChangedEvents(window)
  const reloadPromise = window.request('plugins.reload', { pluginId: installed.id })

  await window.until(() => countChangedEvents(window) > eventsBefore)
  const [refsAfter, viewAfter, cardAfter, reloaded] = await Promise.all([
    window.request('plugins.refs', undefined),
    window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
    window.request('plugins.linkCard', {
      pluginId: installed.id,
      link: 'issue',
      url: 'https://tracker.example.com/issues/T-42',
    }),
    reloadPromise,
  ])

  expect(reloaded.updatedAt).toBeGreaterThan(installed.updatedAt)
  expect(refsAfter.plugins[0]?.revision).not.toBe(beforeRev)
  expect(viewAfter).toMatchObject({ ok: true, view: { kind: 'detail', title: 'Status v2' } })
  expect(cardAfter).toMatchObject({ ok: true, card: { label: 'T-42', title: 'Card v2:T-42' } })
})

it('refreshes views, link cards, updatedAt and ref revisions when settings or secrets change or clear', async () => {
  const { window, install } = await startHost()
  const dir = await tempFolder('kettu-plugin-settings-refresh-')
  const folder = path.join(dir, 'creds')
  const script = `
    let settingsEvents = 0
    kettu.on('settings.changed', () => { settingsEvents++ })
    kettu.on('view.data', async () => {
      const appId = await kettu.call('settings.get', 'appId')
      const secret = await kettu.call('settings.secret', 'appSecret')
      const ready = Boolean(appId && secret)
      return {
        title: ready ? 'Ready:' + appId + ':' + secret.length : 'Missing credentials',
        subtitle: 'events=' + settingsEvents,
        actions: [{ id: 'test', label: 'Test connection', disabled: !ready }],
      }
    })
    kettu.on('link.card', async ({ match }) => {
      const appId = await kettu.call('settings.get', 'appId')
      const secret = await kettu.call('settings.secret', 'appSecret')
      if (!appId || !secret) throw new Error('Credentials not configured')
      return { label: match.key, title: appId + ':' + secret.length + ':' + match.key }
    })
  `
  await writePlugin(folder, {
    name: 'creds',
    permissions: ['network:tracker.example.com'],
    settings: [
      { key: 'appId', type: 'string', title: 'App ID', required: true },
      { key: 'appSecret', type: 'secret', title: 'App Secret', required: true },
    ],
    views: [{ id: 'status', kind: 'detail', title: 'Status', page: true }],
    links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
    script,
  })
  const installed = await install(folder)

  // Initial state: missing settings keep the action button disabled and the link card failed.
  const initialView = await window.request('plugins.viewData', {
    pluginId: installed.id,
    viewId: 'status',
  })
  expect(initialView).toMatchObject({
    ok: true,
    view: {
      title: 'Missing credentials',
      actions: [{ id: 'test', disabled: true }],
    },
  })
  const initialCard = await window.request('plugins.linkCard', {
    pluginId: installed.id,
    link: 'issue',
    url: 'https://tracker.example.com/issues/K-1',
  })
  expect(initialCard).toEqual({
    ok: false,
    error: { code: 'failed', detail: 'Credentials not configured' },
  })
  const rev0 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision

  // Setting appId bumps updatedAt, updates ref revision, delivers settings.changed and broadcasts.
  const events1 = countChangedEvents(window)
  const afterId = await window.request('plugins.setSetting', {
    pluginId: installed.id,
    key: 'appId',
    value: 'app-1',
  })
  await window.until(() => countChangedEvents(window) > events1)
  expect(afterId.updatedAt).toBeGreaterThan(installed.updatedAt)
  const rev1 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
  expect(rev1).not.toBe(rev0)

  // Setting appSecret unlocks the action button and lets the link card succeed without restarting.
  const events2 = countChangedEvents(window)
  const afterSecret = await window.request('plugins.setSecret', {
    pluginId: installed.id,
    key: 'appSecret',
    value: 'sec-1111',
  })
  await window.until(() => countChangedEvents(window) > events2)
  expect(afterSecret.updatedAt).toBeGreaterThan(afterId.updatedAt)
  expect(afterSecret.secretsSet).toEqual(['appSecret'])
  const rev2 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
  expect(rev2).not.toBe(rev1)
  expect(
    await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
  ).toMatchObject({
    ok: true,
    view: {
      title: 'Ready:app-1:8',
      subtitle: 'events=2',
      actions: [{ id: 'test' }],
    },
  })
  const unlockedView = await window.request('plugins.viewData', {
    pluginId: installed.id,
    viewId: 'status',
  })
  expect(unlockedView.ok && unlockedView.view.actions?.[0]?.disabled).toBeFalsy()
  expect(
    await window.request('plugins.linkCard', {
      pluginId: installed.id,
      link: 'issue',
      url: 'https://tracker.example.com/issues/K-1',
    }),
  ).toMatchObject({ ok: true, card: { title: 'app-1:8:K-1' } })

  // Rotating appSecret to a different value still bumps updatedAt and ref revision.
  const events3 = countChangedEvents(window)
  const afterRotate = await window.request('plugins.setSecret', {
    pluginId: installed.id,
    key: 'appSecret',
    value: 'sec-22222222',
  })
  await window.until(() => countChangedEvents(window) > events3)
  expect(afterRotate.updatedAt).toBeGreaterThan(afterSecret.updatedAt)
  const rev3 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
  expect(rev3).not.toBe(rev2)
  expect(
    await window.request('plugins.linkCard', {
      pluginId: installed.id,
      link: 'issue',
      url: 'https://tracker.example.com/issues/K-1',
    }),
  ).toMatchObject({ ok: true, card: { title: 'app-1:12:K-1' } })

  // Clearing appSecret bumps updatedAt and ref revision again and disables the action button.
  const events4 = countChangedEvents(window)
  const afterClear = await window.request('plugins.setSecret', {
    pluginId: installed.id,
    key: 'appSecret',
    value: null,
  })
  await window.until(() => countChangedEvents(window) > events4)
  expect(afterClear.updatedAt).toBeGreaterThan(afterRotate.updatedAt)
  expect(afterClear.secretsSet).toEqual([])
  const rev4 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
  expect(rev4).not.toBe(rev3)
  expect(
    await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
  ).toMatchObject({
    ok: true,
    view: {
      title: 'Missing credentials',
      subtitle: 'events=4',
      actions: [{ id: 'test', disabled: true }],
    },
  })
})

it('notifies running MCP sessions when plugin tools change via install, toolAgents, toggle, reload and uninstall', async () => {
  const server = new FakeAppServer()
  const { host, window, install } = await startHost({ fakeAppServer: server })
  await readySession(window, 'codex', host.project)

  const kettu = (
    server.sent('thread/start')[0]!.config as {
      mcp_servers: Record<string, { url: string; http_headers: Record<string, string> }>
    }
  ).mcp_servers.kettu!

  let listChangedCount = 0
  const client = new Client({ name: 'codex', version: '1' })
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChangedCount++
  })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(kettu.url), {
      requestInit: { headers: kettu.http_headers },
    }),
  )

  const waitForNotification = async (after: number) => {
    await vi.waitFor(() => expect(listChangedCount).toBeGreaterThan(after))
  }
  const toolNames = async () => (await client.listTools()).tools.map((tool) => tool.name)

  try {
    expect(await toolNames()).not.toContain('acme__lookup')

    // 1. Install a plugin with a tool while the session is already running.
    const dir = await tempFolder('kettu-plugin-mcp-hot-')
    const folder = path.join(dir, 'acme')
    await writePlugin(folder, {
      name: 'acme',
      permissions: ['tools'],
      tools: [{ name: 'lookup', description: 'Looks up an item.' }],
      script: `exports.lookup = () => 'found-v1'`,
    })
    let seen = listChangedCount
    const plugin = await install(folder)
    await waitForNotification(seen)
    expect(await toolNames()).toContain('acme__lookup')
    expect(await client.callTool({ name: 'acme__lookup', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'found-v1' }],
    })

    // 2. Restrict toolAgents away from codex, then grant back to all agents.
    seen = listChangedCount
    await window.request('plugins.setToolAgents', {
      pluginId: plugin.id,
      agents: ['claude-code'],
    })
    await waitForNotification(seen)
    expect(await toolNames()).not.toContain('acme__lookup')

    seen = listChangedCount
    await window.request('plugins.setToolAgents', { pluginId: plugin.id, agents: 'all' })
    await waitForNotification(seen)
    expect(await toolNames()).toContain('acme__lookup')

    // 3. Disable and re-enable the plugin.
    seen = listChangedCount
    await window.request('plugins.setEnabled', { pluginId: plugin.id, enabled: false })
    await waitForNotification(seen)
    expect(await toolNames()).not.toContain('acme__lookup')

    seen = listChangedCount
    await window.request('plugins.setEnabled', { pluginId: plugin.id, enabled: true })
    await waitForNotification(seen)
    expect(await toolNames()).toContain('acme__lookup')

    // 4. Reload with an additional tool declared.
    await writePlugin(folder, {
      name: 'acme',
      permissions: ['tools'],
      tools: [
        { name: 'lookup', description: 'Looks up an item.' },
        { name: 'ping', description: 'Pings the plugin.' },
      ],
      script: `
        exports.lookup = () => 'found-v2'
        exports.ping = () => 'pong'
      `,
    })
    seen = listChangedCount
    await window.request('plugins.reload', { pluginId: plugin.id })
    await waitForNotification(seen)
    const afterReload = await toolNames()
    expect(afterReload).toContain('acme__lookup')
    expect(afterReload).toContain('acme__ping')
    expect(await client.callTool({ name: 'acme__ping', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    })

    // 5. Uninstall the plugin.
    seen = listChangedCount
    await window.request('plugins.uninstall', { pluginId: plugin.id })
    await waitForNotification(seen)
    const afterUninstall = await toolNames()
    expect(afterUninstall).not.toContain('acme__lookup')
    expect(afterUninstall).not.toContain('acme__ping')
  } finally {
    await client.close()
  }
})
