// @ts-check
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { loadPlugin, loadPluginFromSource } from './testing.mjs'

const SAMPLE_DIR = path.resolve(import.meta.dirname, 'sample')

test('loadPlugin executes sample plugin hooks, views, mentions, links, and network allowlist', async () => {
  const plugin = loadPlugin(SAMPLE_DIR, {
    sessions: [
      {
        id: 's1',
        title: 'Build',
        project: '/proj',
        agent: 'claude',
        state: 'running',
        doing: 'working',
        parentId: null,
        createdAt: 1766188800000,
        updatedAt: 1766188800000,
        archived: false,
      },
      {
        id: 's2',
        title: 'Review',
        project: '/proj',
        agent: 'codex',
        state: 'awaiting_permission',
        doing: 'approval',
        parentId: null,
        createdAt: 1766188860000,
        updatedAt: 1766188860000,
        archived: false,
      },
    ],
    fetch: (req) => {
      assert.equal(req.url, 'https://hooks.example.com/digest')
      assert.equal(req.method, 'POST')
      return { status: 204, body: '' }
    },
  })

  const attached = await plugin.hook('session.beforeSend', { sessionId: 's1' })
  assert.deepEqual(attached, {
    attach: [
      {
        title: 'Working sessions',
        text: JSON.stringify({ running: 1, awaiting_permission: 1 }),
      },
    ],
  })

  const denied = await plugin.hook('session.permissionRequested', {
    request: { command: 'rm -rf /tmp/foo' },
  })
  assert.deepEqual(denied, { deny: 'A recursive delete is not allowed here.' })

  const view = /** @type {any} */ (await plugin.hook('view.data', { view: 'states', params: {} }))
  assert.equal(view.rows.length, 2)

  const action = await plugin.hook('view.action', { action: 'post' })
  assert.deepEqual(action, { notice: 'Posted, the webhook answered 204' })
  assert.equal(plugin.requests.length, 1)

  const card = /** @type {any} */ (await plugin.hook('link.card', { match: { state: 'running' } }))
  assert.equal(card.title, 'Sessions that are running')
})

test('loadPluginFromSource enforces sandbox isolation, permissions, crypto, providers, and quota throttle', async () => {
  const plugin = loadPluginFromSource(
    {
      manifest: {
        name: 'custom-quota-test',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            api: 1,
            script: './sh.kettu/main.js',
            permissions: ['providers.read', 'network.custom', 'tools'],
            settings: [{ key: 'endpoint', type: 'url', title: 'Endpoint' }],
            quotaSource: { id: 'demo-quota', title: 'Demo Quota' },
            tools: [{ name: 'ping', description: 'Ping', arguments: {} }],
          },
        },
      },
      source: `
        exports.globals = () => ({
          hasProcess: typeof process !== 'undefined',
          hasIntl: typeof Intl !== 'undefined',
          hasWasm: typeof WebAssembly !== 'undefined',
        })
        exports.ping = async () => {
          const providers = await kettu.call('providers.list')
          const digest = await kettu.call('crypto.sha256', { data: 'hello' })
          const b64 = await kettu.call('encoding.base64Encode', { data: 'hello', urlSafe: true })
          const decoded = await kettu.call('encoding.base64Decode', { data: b64.base64 })
          const first = await kettu.call('quota.invalidate')
          const second = await kettu.call('quota.invalidate')
          return { providers, digest: digest.hex, decoded: decoded.text, first, second }
        }
        exports.scheduleTick = () => {
          setTimeout(() => kettu.call('status.set', 'ticked'), 1000)
        }
      `,
    },
    {
      settings: { endpoint: 'http://127.0.0.1:8787' },
      providers: [
        {
          id: 'prov-1',
          name: 'Local Proxy',
          kind: 'local',
          presetId: null,
          isLocal: true,
          endpoints: { chat: 'http://127.0.0.1:8787' },
          models: ['gpt-5'],
        },
      ],
      fetch: () => ({ status: 200, body: { ok: true } }),
    },
  )

  const globalsFn = /** @type {() => Record<string, boolean>} */ (plugin.exports.globals)
  assert.deepEqual(
    { ...globalsFn() },
    {
      hasProcess: false,
      hasIntl: false,
      hasWasm: false,
    },
  )

  const res = /** @type {any} */ (await plugin.tool('ping', {}))
  assert.equal(res.providers.length, 1)
  assert.equal(res.digest, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  assert.equal(res.decoded, 'hello')
  assert.deepEqual(res.first, { accepted: true })
  assert.deepEqual(res.second, { accepted: false })

  // Custom URL setting origin is allowed via network.custom; unrelated hosts are rejected.
  const okResp = /** @type {any} */ (
    await plugin.call('network.fetch', 'http://127.0.0.1:8787/v1/quota')
  )
  assert.equal(okResp.status, 200)
  await assert.rejects(
    () => plugin.call('network.fetch', 'https://unlisted.example.com/data'),
    /not among the domains/,
  )

  // Missing permission is rejected.
  await assert.rejects(
    () => plugin.call('sessions.list'),
    /needs the permission "sessions.summary"/,
  )

  // Deterministic clock advances timers and unlocks quota.invalidate after 5 seconds.
  const scheduleTick = /** @type {() => void} */ (plugin.exports.scheduleTick)
  scheduleTick()
  assert.equal(plugin.pendingTimers(), 1)
  await plugin.advance(1000)
  assert.equal(plugin.pendingTimers(), 0)
  assert.deepEqual(plugin.statuses, ['ticked'])

  await plugin.advance(4000)
  const third = await plugin.call('quota.invalidate')
  assert.deepEqual(third, { accepted: true })
})

test('files of a Bot message reach a channel plugin as handles that end with the listener', async () => {
  const manifest = {
    name: 'chat',
    extensions: {
      'sh.kettu': {
        permissions: ['network:api.example.com', 'bots.bridge'],
        botChannels: [{ id: 'chat', title: 'Chat', capabilities: { outboundFiles: true } }],
      },
    },
  }
  const source = `
    module.exports.handles = []
    const send = (url, handle) => kettu.call('network.upload', {
      url, file: { handle, field: 'document' }, fields: { chat_id: '42' },
    })
    module.exports.send = send
    kettu.on('botChannel.reply', async ({ payload }) => {
      for (const file of payload.files ?? []) {
        module.exports.handles.push(file.handle)
        await send('https://api.example.com/upload', file.handle)
      }
      return payload.files ?? null
    })
  `
  const plugin = loadPluginFromSource({ manifest, source }, { fetch: () => ({ status: 200 }) })
  const event = {
    channel: 'chat',
    payload: { body: 'Here', files: [{ name: 'a.png', mimeType: 'image/png', bytes: 'png' }] },
  }
  const [files] = /** @type {any} */ (await plugin.emit('botChannel.reply', event))
  assert.equal(files[0].size, 3)
  assert.equal(files[0].bytes, undefined)
  assert.deepEqual(plugin.requests[0]?.upload, {
    field: 'document',
    name: 'a.png',
    contentType: 'image/png',
    fields: { chat_id: '42' },
    bytes: Buffer.from('png'),
  })
  const { handles, send } = /** @type {any} */ (plugin.exports)
  await assert.rejects(send('https://api.example.com/upload', handles[0]), /already done/)
  await assert.rejects(send('https://evil.example.org/upload', handles[0]), /not among the domains/)

  const plain = structuredClone(manifest)
  plain.extensions['sh.kettu'].botChannels[0].capabilities.outboundFiles = false
  const old = loadPluginFromSource({ manifest: plain, source })
  assert.deepEqual(await old.emit('botChannel.reply', event), [null])
})
