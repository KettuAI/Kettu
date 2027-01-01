// @ts-check
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadPlugin, loadPluginFromSource } from './testing.mjs'

const SAMPLE_DIR = path.resolve(import.meta.dirname, 'sample')
const SAMPLE_CHANNEL_DIR = path.resolve(import.meta.dirname, 'sample-channel')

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

  // Posting changed what the page says, so its script has it read again.
  assert.deepEqual(plugin.refreshes, [{ view: 'digest' }])
  const page = /** @type {any} */ (await plugin.hook('view.data', { view: 'digest', params: {} }))
  assert.deepEqual(
    page.blocks.map((/** @type {any} */ block) => block.type),
    ['stats', 'table', 'buttons'],
  )
  await assert.rejects(plugin.call('views.refresh', { view: 'other' }), /not a view/)
  await assert.rejects(plugin.call('views.refresh', { params: {} }), /needs the view/)

  const card = /** @type {any} */ (await plugin.hook('link.card', { match: { state: 'running' } }))
  assert.equal(card.title, 'Sessions that are running')
})

/**
 * The sample channel after it took one message in a topic from each of a member, a guest and a bot.
 * @param {{ olderKettu?: boolean }} [options]
 */
async function runSampleChannel(options) {
  const topic = { id: 'topic-7', name: 'Login fails' }
  const from = { id: 'u1', name: 'Alex', guest: false, bot: false }
  const messages = [
    { id: 'm1', room: 'r1', topic, text: 'Why does it fail?', from },
    { id: 'm2', room: 'r1', topic, text: 'Hi', from: { ...from, id: 'u2', guest: true } },
    { id: 'm3', room: 'r1', topic, text: 'Beep', from: { ...from, id: 'u3', bot: true } },
  ]
  const plugin = loadPlugin(SAMPLE_CHANNEL_DIR, {
    ...options,
    credentials: { c1: { token: 'demo' } },
    fetch: ({ url }) => ({
      body: url.endsWith('/me')
        ? { id: 'b1', name: '@dev' }
        : { messages: url.endsWith('/messages') ? messages.splice(0) : [] },
    }),
  })
  const connection = { id: 'c1', botId: 'bot-1', botName: 'Dev', botHandle: 'dev' }
  await plugin.emit('botChannel.start', { channel: 'example-chat', connection })
  await plugin.advance(0)
  return { plugin, connection }
}

test('the sample channel passes on a key, a role and whether a bot wrote', async () => {
  const { plugin, connection } = await runSampleChannel()
  assert.deepEqual(
    plugin.inbounds.map(({ key, keyTitle, role, fromBot }) => [key, keyTitle, role, fromBot]),
    [
      ['topic-7', 'Login fails', 'member', undefined],
      ['topic-7', 'Login fails', 'guest', undefined],
      ['topic-7', 'Login fails', 'member', true],
    ],
  )
  const tested = await plugin.hook('botChannel.test', { channel: 'example-chat', connection })
  assert.deepEqual(tested, { ok: true, identity: { id: 'b1', label: '@dev' } })

  await plugin.emit('botChannel.reply', {
    channel: 'example-chat',
    connection: 'c1',
    chatId: 'r1',
    threadId: 'topic-7',
    payload: { body: 'Fixed' },
  })
  const sent = plugin.requests.at(-1)
  assert.equal(sent?.url, 'https://chat.example.com/send')
  assert.deepEqual(sent?.body, { room: 'r1', topic: 'topic-7', text: 'Fixed' })

  await plugin.emit('botChannel.stop', { channel: 'example-chat', connection: 'c1' })
  await plugin.advance(5000)
  assert.equal(plugin.pendingTimers(), 0)
})

test('an older Kettu says nothing of roles and gets no message of a bot', async () => {
  const { plugin } = await runSampleChannel({ olderKettu: true })
  const listed = await plugin.call('bots.list', { channel: 'example-chat', connection: 'c1' })
  assert.equal(/** @type {any} */ (listed).roles, undefined)
  assert.deepEqual(
    plugin.inbounds.map(({ dedupId, key, role }) => [dedupId, key, role]),
    [
      ['m1', undefined, undefined],
      ['m2', undefined, undefined],
    ],
  )
})

test('channel messages and roles are read as Kettu reads them', async () => {
  const plugin = loadPlugin(SAMPLE_CHANNEL_DIR, { credentials: { c1: { token: 'demo' } } })
  const place = { channel: 'example-chat', connection: 'c1' }
  /** @param {object} message @returns {Promise<any>} */
  const send = (message) => plugin.call('bots.inbound', { ...place, senderId: 'u1', ...message })
  const silent = { accepted: false, action: 'ignored', reason: 'The sender gets no answer' }
  const bot = { accepted: false, action: 'ignored', reason: 'Bots are not answered' }

  assert.equal((await send({ key: ' k ', keyTitle: 'A\n B', role: 'member' })).action, 'routed')
  assert.equal(plugin.inbounds[0]?.key, 'k')
  assert.equal(plugin.inbounds[0]?.keyTitle, 'A B')
  assert.equal((await send({})).action, 'routed')
  assert.equal((await send({ key: 'k'.repeat(200) })).action, 'routed')
  await assert.rejects(send({ key: 'k'.repeat(201) }), /key must be at most 200 characters/)
  assert.deepEqual(await send({ role: 'guest' }), silent)
  assert.deepEqual(await send({ role: 'Team member' }), silent)
  assert.deepEqual(await send({ role: 'member', fromBot: true }), bot)

  /** @param {unknown} roles */
  const report = (roles) =>
    plugin.call('bots.channelStatus', {
      ...place,
      state: 'connected',
      identity: { id: 'b1', label: '@dev' },
      roles,
    })
  await report([{ id: 'staff', title: 'Staff', default: 'act' }])
  assert.deepEqual(await send({ senderId: 'b1', role: 'staff' }), bot)
  assert.equal((await send({ role: 'staff' })).action, 'routed')
  assert.deepEqual(await send({ role: 'member' }), silent)
  await report([])
  assert.equal((await send({ role: 'member' })).action, 'routed')

  const staff = { id: 'staff', title: 'Staff', default: 'ask' }
  await assert.rejects(report([{ ...staff, id: 'Staff' }]), /roles\[0\]\.id is not valid/)
  await assert.rejects(report([staff, staff]), /roles\[1\]\.id is not valid/)
  await assert.rejects(report([{ ...staff, title: ' ' }]), /roles\[0\]\.title is not valid/)
  await assert.rejects(report([{ ...staff, default: 'full' }]), /roles\[0\]\.default is not valid/)
  await assert.rejects(
    report([{ ...staff, choices: ['ignore', 'act'] }]),
    /roles\[0\]\.choices is not valid/,
  )

  const tester = loadPluginFromSource({
    manifest: plugin.manifest,
    source: `kettu.on('botChannel.test', ({ connection }) => ({
      ok: true,
      roles: [{ id: connection.id, title: 'Staff', default: 'ask' }],
    }))`,
  })
  const test = (/** @type {string} */ id) =>
    tester.hook('botChannel.test', { channel: 'example-chat', connection: { id } })
  await test('c1')
  const answer = await tester.call('bots.inbound', { ...place, senderId: 'u1', role: 'c1' })
  assert.equal(/** @type {any} */ (answer).action, 'routed')
  await assert.rejects(test('C1'), /roles\[0\]\.id is not valid/)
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

test('create.mjs starts a plugin whose own test passes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kettu-create-'))
  try {
    const plugin = path.join(root, 'my-first')
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'create.mjs'), plugin])
    assert.equal(
      JSON.parse(readFileSync(path.join(plugin, 'plugin.json'), 'utf8')).name,
      'my-first',
    )
    mkdirSync(path.join(plugin, 'node_modules', '@kettuai'), { recursive: true })
    symlinkSync(
      import.meta.dirname,
      path.join(plugin, 'node_modules', '@kettuai', 'plugin-api'),
      'junction',
    )
    const env = { ...process.env }
    // Set for the tests of this run; a run of its own must not report into it.
    delete env.NODE_TEST_CONTEXT
    execFileSync(process.execPath, ['--test'], { cwd: plugin, env })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files, programs and Git work on a computer the test makes up', async () => {
  const manifest = {
    name: 'changelog',
    extensions: {
      'sh.kettu': {
        permissions: ['files.read', 'files.write', 'process.run', 'git.read', 'git.write'],
      },
    },
  }
  const source = `
    const app = { project: 'app' }
    module.exports.seen = []
    module.exports.release = async (version) => {
      const file = { ...app, path: 'CHANGELOG.md' }
      const { text, version: read } = await kettu.call('files.read', file)
      const { stdout } = await kettu.call('process.run', { ...app, command: 'npm', args: ['test'] })
      await kettu.call('files.write', { ...file, text: '## ' + version + '\\n' + text, version: read })
      await kettu.call('git.commit', { ...app, message: 'Release ' + version })
      return stdout
    }
    module.exports.serve = async () => {
      await kettu.call('files.watch', app)
      return kettu.call('process.start', { ...app, command: 'npm', args: ['start'] })
    }
    kettu.on('files.changed', ({ paths }) => { module.exports.seen.push(...paths) })
    kettu.on('process.output', ({ text }) => { module.exports.seen.push(text) })
    kettu.on('process.exit', ({ signal }) => { module.exports.seen.push(signal) })
  `
  const file = { project: 'app', path: 'CHANGELOG.md' }
  const plugin = loadPluginFromSource(
    { manifest, source },
    {
      files: { projects: { app: { 'CHANGELOG.md': 'old', 'src/a.ts': 'one\ntwo' } } },
      processRun: ({ args }) => ({ stdout: `ran ${args?.[0]}` }),
    },
  )
  const { release, serve, seen } = /** @type {any} */ (plugin.exports)
  assert.equal(await release('2.0'), 'ran test')
  assert.equal(plugin.files.text(file), '## 2.0\nold')
  assert.deepEqual(plugin.gitCalls, [
    { call: 'git.commit', options: { project: 'app', message: 'Release 2.0' } },
  ])

  const { id } = await serve()
  await plugin.files.change(file, 'by hand')
  await plugin.programs[0]?.output('ready')
  await plugin.call('process.kill', { id })
  assert.deepEqual([...seen], ['CHANGELOG.md', 'ready', 'SIGTERM'])
  assert.deepEqual(await plugin.call('process.list'), [])

  // The same refusals as in Kettu.
  const write = (/** @type {object} */ options) =>
    plugin.call('files.write', { ...file, text: 'x', ...options })
  await assert.rejects(write({ version: 'old' }), /changed since/)
  await assert.rejects(write({ mode: 'create' }), /already something/)
  await assert.rejects(write({ path: '../x' }), /\.\./)
  await assert.rejects(write({ path: '.git/config' }), /\.git/)
  await assert.rejects(plugin.call('files.read', { path: '/etc/hosts' }), /files\.anywhere/)
  assert.deepEqual(await plugin.call('files.search', { project: 'app', query: 'TWO' }), {
    matches: [{ path: 'src/a.ts', line: 2, text: 'two' }],
    nextCursor: null,
    more: false,
  })
  const reader = loadPluginFromSource({
    manifest: { name: 'reader', extensions: { 'sh.kettu': { permissions: ['files.read'] } } },
    source,
  })
  await assert.rejects(reader.call('files.write', file), /"files.write"/)
  await assert.rejects(reader.call('process.run', { command: 'ls' }), /"process.run"/)
})

test('a part of a file too short for its next character is refused', async () => {
  const permissions = ['files.read']
  const plugin = loadPluginFromSource(
    { manifest: { name: 'parts', extensions: { 'sh.kettu': { permissions } } }, source: '' },
    { files: { projects: { app: { 'smile.txt': '\u{1f642}abc' } } } },
  )
  /** @param {number} offset @param {number} length @returns {Promise<any>} */
  const read = async (offset, length) => {
    const options = { project: 'app', path: 'smile.txt', offset, length }
    const part = /** @type {any} */ (await plugin.call('files.read', options))
    return [part.text, part.nextOffset]
  }
  for (const length of [1, 2, 3]) {
    await assert.rejects(read(0, length), /length is too short.*4 or more/)
  }
  await assert.rejects(read(1, 1), /middle of a character/)
  assert.deepEqual(await read(0, 4), ['\u{1f642}', 4])
  assert.deepEqual(await read(4, 1), ['a', 5])
  assert.deepEqual(await read(6, 1), ['c', null])
  assert.deepEqual(await read(7, 1), ['', null])
})

test('options Kettu refuses are refused with its words', async () => {
  const { calls } = JSON.parse(
    readFileSync(path.join(import.meta.dirname, 'capabilities.json'), 'utf8'),
  )
  const permissions = [
    'files.read',
    'files.write',
    'process.run',
    'git.read',
    'git.write',
    'sessions.summary',
    'sessions.content',
    'sessions.start',
    'sessions.control',
    'workspace.read',
    'usage.read',
  ]
  const plugin = loadPluginFromSource(
    {
      manifest: { name: 'strict', extensions: { 'sh.kettu': { permissions } } },
      source: '',
    },
    { files: { projects: { app: { 'a.txt': 'one', 'b.txt': 'two' } } } },
  )
  const app = { project: 'app' }
  const text = 'must be non-blank text of at most'
  /** @type {[string, unknown, string][]} */
  const refused = [
    ['files.list', { ...app, cursor: '' }, `cursor ${text} 8192 characters`],
    ['files.list', { ...app, limit: null }, 'limit must be a whole number from 1 to 5000'],
    ['files.list', { ...app, recursive: 'yes' }, 'recursive must be true or false'],
    [
      'files.search',
      { ...app, query: 'a', cursor: 'x' },
      'cursor must be the nextCursor of the answer before',
    ],
    ['files.write', { ...app, path: 'a', base64: '?' }, 'base64 is not valid base64'],
    ['process.run', { command: 'ls', env: { A: 1 } }, 'env.A must be text'],
    ['git.log', { ...app, cursor: ' ' }, `cursor ${text} 20 characters`],
    ['git.changes', { ...app, commit: null }, `commit ${text} 64 characters`],
    [
      'git.commit',
      { ...app, message: 'x', paths: ['../a'] },
      "paths[0] must be a path from the repository's top folder, as git.changes gives it",
    ],
    ['sessions.start', { prompt: 'Hi', project: 'app' }, "app is not a project of the user's"],
    [
      'sessions.start',
      { prompt: 'Hi', project: 'github.com/a/b' },
      "github.com/a/b is not a project of the user's",
    ],
    ['sessions.start', { project: '/code/app' }, `prompt ${text} 100000 characters`],
    ['sessions.start', { prompt: 'Hi', model: 'x' }, 'The options has no option model'],
    ['sessions.list', { limit: 1_000 }, 'limit must be a whole number from 1 to 200'],
    [
      'sessions.read',
      { id: 's1', toolOutput: 1 },
      'toolOutput cuts the output of tool calls; ask for them with tools: true',
    ],
    ['sessions.usage', { id: 's1' }, `id ${text} 200 characters`],
    ['sessions.stop', {}, `id ${text} 200 characters`],
    ['workspace.tasks', { cursor: 1 }, `cursor ${text} 200 characters`],
    ['workspace.agents', { limit: 1 }, 'The options has no option limit'],
    ['usage.buckets.list', { from: 0 }, 'to is missing: give a time in milliseconds'],
  ]
  for (const [call, options, message] of refused) {
    await assert.rejects(plugin.call(call, options), { message }, call)
  }
  // No call that takes its options as one object lets a misspelled one through.
  const checked = Object.keys(calls).filter(
    (call) =>
      /^(?:files|process|git|sessions|workspace)\./.test(call) &&
      !['process.list', 'sessions.get', 'sessions.limits', 'sessions.usage'].includes(call),
  )
  for (const call of [...checked, 'usage.buckets.list']) {
    await assert.rejects(plugin.call(call, { misspelled: 1 }), /has no option misspelled/, call)
  }

  await plugin.call('sessions.start', { prompt: 'Hi', project: '/code/app' })
  assert.equal(plugin.sessionActions.length, 1)
  const first = /** @type {any} */ (await plugin.call('files.list', { ...app, limit: 1 }))
  const { entries } = /** @type {any} */ (
    await plugin.call('files.list', { ...app, limit: 1, cursor: first.nextCursor })
  )
  assert.equal(entries[0].path, 'b.txt')
})

test('a loop that starts with a null cursor reads every page', async () => {
  const plugin = loadPluginFromSource(
    {
      manifest: {
        name: 'pages',
        extensions: {
          'sh.kettu': { permissions: ['files.read', 'git.read', 'workspace.read', 'usage.read'] },
        },
      },
      source: '',
    },
    {
      files: { projects: { app: { 'a.txt': 'hit', 'b.txt': 'hit', 'c.txt': 'hit' } } },
      usageBuckets: [{ quarterMs: 900_000 }, { quarterMs: 1_800_000 }, { quarterMs: 2_700_000 }],
      workspace: {
        tasks: /** @type {any} */ ([{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
        artifacts: /** @type {any} */ ([{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
      },
    },
  )
  const app = { project: 'app' }
  /** @type {[string, Record<string, unknown>, string, number][]} */
  const paged = [
    ['files.list', app, 'entries', 3],
    ['files.search', { ...app, query: 'txt', in: 'names' }, 'matches', 3],
    ['files.search', { ...app, query: 'hit' }, 'matches', 3],
    // The harness holds no repository, so these two have one empty page.
    ['git.changes', app, 'files', 0],
    ['git.log', app, 'commits', 0],
    ['workspace.tasks', {}, 'tasks', 3],
    ['workspace.artifacts', {}, 'artifacts', 3],
    ['usage.buckets.list', { from: 0, to: 10_000_000 }, 'buckets', 3],
  ]
  for (const [call, options, key, count] of paged) {
    const seen = []
    let pages = 0
    let cursor = null
    do {
      const page = /** @type {any} */ (await plugin.call(call, { ...options, limit: 1, cursor }))
      seen.push(...page[key])
      pages += 1
      cursor = page.nextCursor
    } while (cursor && pages < 10)
    assert.deepEqual([seen.length, pages], [count, count || 1], call)
  }
})

test('every call of the plugin API has a stand-in', async () => {
  const { calls } = JSON.parse(
    readFileSync(path.join(import.meta.dirname, 'capabilities.json'), 'utf8'),
  )
  const plugin = loadPluginFromSource({
    manifest: { name: 'empty', extensions: { 'sh.kettu': {} } },
    source: '',
  })
  for (const call of Object.keys(calls)) {
    const said = await plugin.call(call).then(String, String)
    assert.doesNotMatch(said, /has no call/, call)
  }
})

test('shows sessions, use and what Kettu holds only as the permissions allow', async () => {
  const source = {
    source: '',
    manifest: {
      name: 'reader',
      extensions: {
        'sh.kettu': {
          script: 'main.js',
          permissions: ['sessions.summary', 'usage.read', 'workspace.read'],
        },
      },
    },
  }
  const wider = structuredClone(source)
  wider.manifest.extensions['sh.kettu'].permissions.push('sessions.content', 'projects.paths')
  /** @type {import('./testing.d.ts').PluginHarnessOptions} */
  const options = {
    sessions: [
      {
        id: 's1',
        projectKey: 'app',
        projectPath: '/code/app',
        activity: { entry: 't1', kind: 'execute', startedAt: 1, title: 'pnpm test' },
      },
      { id: 's2', origin: 'subagent', parentId: 's1' },
    ],
    turns: {
      s1: [
        { number: 1, agent: 'codex', user: 'Fix the clock', assistant: 'Done' },
        { number: 2, agent: 'codex', user: 'Thanks', assistant: 'The clock runs' },
      ],
    },
    sessionUsage: {
      s1: { context: { used: 18, size: 40 }, tokens: null, speed: null, lastRequest: null },
    },
    usageBuckets: [{ quarterMs: 900_000 }, { quarterMs: 900_000 }, { quarterMs: 1_800_000 }],
    workspace: {
      tasks: /** @type {any} */ ([
        { id: 'a', projectPath: '/code/app', archived: false },
        { id: 'b', projectPath: '/code/app', archived: false },
      ]),
    },
  }
  const plugin = loadPluginFromSource(source, options)
  const wide = loadPluginFromSource(wider, options)
  const list = /** @type {any} */ (await plugin.call('sessions.list'))
  assert.deepEqual(
    list.sessions.map((/** @type {any} */ session) => session.id),
    ['s1'],
  )
  assert.equal(list.sessions[0].projectPath, undefined)
  assert.deepEqual(list.sessions[0].activity, { entry: 't1', kind: 'execute', startedAt: 1 })
  const all = /** @type {any} */ (await wide.call('sessions.list', { includeSubagents: true }))
  assert.equal(all.sessions.length, 2)
  assert.equal(all.sessions[0].projectPath, '/code/app')
  assert.equal(all.sessions[0].activity.title, 'pnpm test')
  await assert.rejects(() => plugin.call('sessions.search', { id: 's1', text: 'clock' }))
  const found = /** @type {any} */ (await wide.call('sessions.search', { id: 's1', text: 'CLOCK' }))
  assert.deepEqual(
    found.matches.map((/** @type {any} */ match) => [match.turn, match.role]),
    [
      [2, 'assistant'],
      [1, 'user'],
    ],
  )
  for (const permission of ['usage.read', 'sessions.summary']) {
    const one = loadPluginFromSource({
      manifest: { name: 'one', extensions: { 'sh.kettu': { permissions: [permission] } } },
      source: '',
    })
    await assert.rejects(() => one.call('sessions.usage', 's1'), /needs the permission/)
  }
  assert.deepEqual(await plugin.call('sessions.usage', 's1'), options.sessionUsage?.s1)
  await assert.rejects(() => plugin.call('sessions.usage', 'unknown'), /No session/)
  const range = { from: 0, to: 10_000_000, limit: 1 }
  const page = /** @type {any} */ (await plugin.call('usage.buckets.list', range))
  assert.equal(page.buckets.length, 2)
  const rest = /** @type {any} */ (
    await plugin.call('usage.buckets.list', { ...range, cursor: page.nextCursor })
  )
  assert.deepEqual([rest.buckets.length, rest.nextCursor], [1, null])
  const tasks = /** @type {any} */ (await plugin.call('workspace.tasks', { limit: 1 }))
  assert.deepEqual(tasks, { tasks: [{ id: 'a', archived: false }], nextCursor: 'a' })
})

test('slots run on a click, which alone lets the script take the user somewhere', async () => {
  const plugin = loadPlugin(SAMPLE_DIR)
  const counted = await plugin.hook('slot.run', {
    slot: 'message.action',
    id: 'count-words',
    text: 'three plain words',
  })
  assert.deepEqual(counted, { notice: '3 words' })

  const jumper = loadPluginFromSource({
    manifest: {
      name: 'jumper',
      extensions: {
        'sh.kettu': {
          format: 1,
          views: [{ id: 'board', kind: 'list', title: 'Board' }],
          slots: [
            { slot: 'sidebar.page', id: 'board', title: 'Board', view: 'board' },
            { slot: 'message.action', id: 'go', title: 'Go' },
          ],
        },
      },
    },
    source: `kettu.on('slot.run', async ({ id }) => {
      await kettu.call('ui.focusSession', id)
      await kettu.call('ui.toast', 'Went\\nthere', 'success')
      await kettu.call('ui.setBadge', 'board', 2)
    })`,
  })
  await assert.rejects(jumper.call('ui.focusSession', 's1'), /answer to a user's click/)
  assert.deepEqual(await jumper.call('ui.openView', 'board'), { opened: false })
  await jumper.emit('slot.run', { slot: 'message.action', id: 'go' })
  await assert.rejects(jumper.call('ui.openArtifact', 'a1'), /answer to a user's click/)
  assert.deepEqual(jumper.opened, [
    { kind: 'view', view: 'board', params: {}, clicked: false },
    { kind: 'session', id: 'go' },
  ])
  assert.deepEqual(jumper.toasts, [{ text: 'Went there', tone: 'success' }])
  assert.deepEqual([...jumper.badges], [['board', 2]])
  await assert.rejects(jumper.call('ui.setBadge', 'go', 1), /shows a badge/)
})

test('opens New session with ui.compose on a click and validates project and workflow', async () => {
  const composer = loadPluginFromSource(
    {
      manifest: {
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            slots: [{ slot: 'topbar.action', id: 'start', title: 'Start' }],
          },
        },
      },
      source: `kettu.on('slot.run', async () => {
        await kettu.call('ui.compose', {
          project: 'repo:app',
          workflowId: 'bugfix',
          text: 'Fix #10552',
        })
      })`,
    },
    {
      workspace: {
        projects: [
          {
            projectKey: 'repo:app',
            projectName: 'App',
            projectPath: '/work/app',
            missing: false,
            pinned: false,
            archived: false,
            lastActivityAt: null,
          },
          {
            projectKey: 'repo:gone',
            projectName: 'Gone',
            missing: true,
            pinned: false,
            archived: false,
            lastActivityAt: null,
          },
        ],
        workflows: [
          {
            id: 'bugfix',
            name: 'Bugfix',
            source: 'user',
            enabled: true,
            approval: 'approved',
            usable: true,
          },
          {
            id: 'draft-wf',
            name: 'Draft',
            source: 'user',
            enabled: true,
            approval: 'pending',
            usable: true,
          },
        ],
      },
    },
  )
  await assert.rejects(
    composer.call('ui.compose', { project: 'repo:app', text: 'Hi' }),
    /answer to a user's click/,
  )
  await composer.emit('slot.run', { slot: 'topbar.action', id: 'start' })
  assert.deepEqual(composer.opened, [
    {
      kind: 'compose',
      project: 'repo:app',
      workflowId: 'bugfix',
      text: 'Fix #10552',
      focus: true,
    },
  ])
  await assert.rejects(
    composer.call('ui.compose', { project: null, workflowId: 'bugfix' }),
    /cannot be used with project: null/,
  )
  await assert.rejects(composer.call('ui.compose', { text: '   ' }), /non-blank/)
  await assert.rejects(composer.call('ui.compose', { focus: 'yes' }), /true or false/)

  const validator = loadPluginFromSource(
    {
      manifest: {
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            slots: [{ slot: 'topbar.action', id: 'check', title: 'Check' }],
          },
        },
      },
      source: `exports.errors = []
      kettu.on('slot.run', async () => {
        for (const args of [
          { project: '/work/app' },
          { project: 'repo:missing' },
          { project: 'repo:gone' },
          { workflowId: 'draft-wf' },
        ]) {
          try {
            await kettu.call('ui.compose', args)
          } catch (e) {
            exports.errors.push(e.message)
          }
        }
        await kettu.call('ui.compose', { project: 'repo:app', focus: false })
      })`,
    },
    {
      workspace: {
        projects: [
          {
            projectKey: 'repo:app',
            projectName: 'App',
            projectPath: '/work/app',
            missing: false,
            pinned: false,
            archived: false,
            lastActivityAt: null,
          },
          {
            projectKey: 'repo:gone',
            projectName: 'Gone',
            missing: true,
            pinned: false,
            archived: false,
            lastActivityAt: null,
          },
        ],
        workflows: [
          {
            id: 'draft-wf',
            name: 'Draft',
            source: 'user',
            enabled: true,
            approval: 'pending',
            usable: true,
          },
        ],
      },
    },
  )
  await validator.emit('slot.run', { slot: 'topbar.action', id: 'check' })
  const errors = /** @type {string[]} */ (validator.exports.errors)
  assert.equal(errors.length, 4)
  assert.match(errors[0], /projects\.paths/)
  assert.match(errors[1], /No project here has the key/)
  assert.match(errors[2], /not available/)
  assert.match(errors[3], /not approved/)
  assert.deepEqual(validator.opened, [{ kind: 'compose', project: 'repo:app', focus: false }])
})

test('talks to the pages of a plugin and takes their message as a click', async () => {
  const plugin = loadPluginFromSource({
    manifest: {
      extensions: {
        'sh.kettu': {
          format: 1,
          script: './sh.kettu/main.js',
          api: 1,
          views: [
            {
              id: 'board',
              kind: 'custom',
              title: 'Board',
              entry: './sh.kettu/ui/index.html',
              fallback: 'all',
            },
            { id: 'all', kind: 'list', title: 'All' },
          ],
        },
      },
    },
    source: `kettu.on('ui.message', async ({ view, message }) => {
      const pages = await kettu.call('ui.postMessage', { got: message.type }, { view })
      if (pages > 0) await kettu.call('ui.focusSession', 's1')
    })`,
  })
  await plugin.emit('ui.message', { view: 'board', message: { type: 'open' } })
  assert.deepEqual(plugin.posted, [{ message: { got: 'open' }, view: 'board' }])
  assert.deepEqual(plugin.opened, [{ kind: 'session', id: 's1' }])
  await assert.rejects(plugin.call('ui.postMessage', 1, { view: 'all' }), /not a custom view/)
  await assert.rejects(plugin.call('ui.postMessage', 'x'.repeat(1024 * 1024)), /larger than 1 MB/)
})

test('an entry shows what the script sets, and a source and a format answer', async () => {
  const plugin = loadPlugin(SAMPLE_DIR, {
    sessions: [{ id: 's1', state: 'awaiting_permission' }],
  })
  await plugin.emit('session.needsUser', {})
  const line = { text: 'Waiting', value: '1', tone: 'warning' }
  assert.deepEqual([...plugin.items], [['waiting', line]])
  assert.deepEqual(await plugin.hook('slot.item', { slot: 'statusbar.item', id: 'waiting' }), line)
  await plugin.call('ui.setItem', 'waiting', null)
  assert.equal(plugin.items.size, 0)
  await assert.rejects(plugin.call('ui.setItem', 'digest', line), /shows an item/)
  await assert.rejects(plugin.call('ui.setItem', 'waiting', [line, line]), /shows 1 at most/)

  const found = /** @type {any} */ (await plugin.hook('slot.search', { query: 'await' }))
  assert.equal(found[0].title, 'awaiting_permission')
  const asked = { title: 'Plan', text: '# Plan\nWords\n## Next\n', part: 1, parts: 1 }
  assert.deepEqual(await plugin.hook('slot.export', asked), {
    name: 'Plan.md',
    text: '# Plan\n## Next\n',
  })
})

test('the session stand-ins keep what a script changes, and refuse what it may not reach', async () => {
  /** @param {string[]} permissions @param {import('./testing.d.ts').PluginHarnessOptions} [options] */
  const load = (permissions, options) =>
    loadPluginFromSource(
      {
        manifest: {
          name: 'steer-test',
          version: '1.0.0',
          extensions: { 'sh.kettu': { format: 1, api: 1, script: './main.js', permissions } },
        },
        source: '',
      },
      options,
    )
  const session = {
    id: 's1',
    title: 'Build',
    project: '/proj',
    agent: 'claude',
    state: /** @type {const} */ ('ready'),
    doing: null,
    parentId: null,
    createdAt: 1766188800000,
    updatedAt: 1766188800000,
    archived: false,
  }

  const starter = load(['sessions.start'], {
    sessions: [session],
    sessionLimits: { perDay: 1 },
  })
  const own = /** @type {any} */ (await starter.call('sessions.start', { prompt: 'Hi' }))
  assert.deepEqual(await starter.call('sessions.send', { id: own.id, text: 'More' }), {
    id: own.id,
    delivered: 'sent',
  })
  await assert.rejects(starter.call('sessions.start', { prompt: 'Again' }), /1 sessions a day/)
  await assert.rejects(starter.call('sessions.send', { id: 's1', text: 'x' }), /did not start/)
  await assert.rejects(starter.call('sessions.stop', { id: own.id }), /"sessions.control"/)

  const queued = { id: 'q1', at: 1, from: /** @type {const} */ ('user'), own: false, text: 'Later' }
  const pilot = load(['sessions.control', 'sessions.summary'], {
    sessions: [session],
    sessionQueues: { s1: [queued] },
  })
  await pilot.call('sessions.rename', { id: 's1', title: 'Ship' })
  await pilot.call('sessions.archive', { id: 's1' })
  const { sessions } = /** @type {any} */ (
    await pilot.call('sessions.list', { includeArchived: true })
  )
  assert.deepEqual([sessions[0]?.title, sessions[0]?.archived], ['Ship', true])
  assert.deepEqual(await pilot.call('sessions.queue', { id: 's1' }), {
    paused: true,
    items: [{ ...queued, text: null }],
  })
  assert.deepEqual(await pilot.call('sessions.clearQueue', { id: 's1' }), { id: 's1', cleared: 1 })
  await assert.rejects(pilot.call('sessions.pin', { id: 'gone' }), /No session gone/)
  assert.deepEqual(
    pilot.sessionActions.map(({ call }) => call),
    ['sessions.rename', 'sessions.archive', 'sessions.clearQueue'],
  )
})

test('Kettu’s own tools need their permission and a session, as Kettu checks them', async () => {
  const manifest = {
    name: 'night-shift',
    extensions: {
      'sh.kettu': {
        permissions: ['tools', 'terminal', 'browser.control', 'extensions.register'],
        tools: [{ name: 'check', description: 'Checks a page.' }],
      },
    },
  }
  const source = `
    const tool = (name, input, options) => kettu.call('tools.call', name, input, options)
    module.exports.tool = tool
    module.exports.check = async (_, { session }) => {
      const { parts } = await tool('browser_take_screenshot', {}, { session })
      let base64 = ''
      for (let offset = 0; offset !== null; ) {
        const piece = await kettu.call('tools.read', parts[0].id, { offset })
        base64 += piece.data
        offset = piece.next
      }
      await tool('post_inbox', { kind: 'report', title: 'Checked' }, { session })
      return base64
    }
  `
  const image = Buffer.alloc(700_000, 1)
  const plugin = loadPluginFromSource(
    { manifest, source },
    {
      toolsCall: ({ name }) =>
        name === 'browser_take_screenshot'
          ? { parts: [{ kind: 'image', mimeType: 'image/png', body: image }] }
          : { text: 'ok' },
    },
  )
  assert.equal(await plugin.tool('check', {}, { session: 's1' }), image.toString('base64'))
  assert.deepEqual(plugin.toolCalls.at(-1), {
    name: 'post_inbox',
    input: { kind: 'report', title: 'Checked' },
    options: { session: 's1' },
  })

  const { tool } = /** @type {any} */ (plugin.exports)
  await assert.rejects(tool('create_artifact'), /needs the permission "artifacts"/)
  await assert.rejects(tool('marketplace_publish'), /closed to plugins/)
  await assert.rejects(tool('add_mcp_server'), /Use extensions.addMcpServer/)
  await assert.rejects(tool('nothing_like_it'), /There is no tool/)
  await assert.rejects(tool('post_inbox'), /has to name one/)
  await assert.rejects(tool('terminal_run', {}, { session: 's1' }), /session may name only/)
  const { tools } = /** @type {any} */ (await plugin.call('tools.list'))
  assert.ok(tools.some((/** @type {any} */ item) => item.name === 'terminal_run'))
  assert.ok(!tools.some((/** @type {any} */ item) => item.name === 'create_artifact'))
})

test('asChild requires start_session and a calling, started or controlled parent', async () => {
  let next = 0
  /** @param {boolean} [control] @param {any} [extra] */
  const load = (control = false, extra = {}) =>
    loadPluginFromSource(
      {
        manifest: {
          name: 'child-tools',
          extensions: {
            'sh.kettu': {
              permissions: extra.permissions ?? [
                'sessions.start',
                'tools',
                ...(control ? ['sessions.control'] : []),
              ],
              tools: [{ name: 'work', description: 'Starts a child.' }],
            },
          },
        },
        source: `exports.work = (_, {session}) => kettu.call('tools.call', 'start_session', {}, {session, asChild:true})`,
      },
      {
        toolsCall: ({ options }) => ({
          data: { id: options.asChild ? `child-${++next}` : 'owned' },
        }),
        ...extra,
      },
    )
  const plugin = load()
  const child = { session: 'owned', asChild: true }
  await assert.rejects(plugin.call('tools.call', 'start_session', {}, child), /With asChild/)
  const fromApi = /** @type {{ id: string }} */ (
    await plugin.call('sessions.start', { prompt: 'parent' })
  )
  await plugin.call('tools.call', 'start_session', {}, { session: fromApi.id, asChild: true })
  assert.deepEqual(plugin.toolCalls.at(-1)?.options, { session: fromApi.id, asChild: true })
  const fromCall = /** @type {{ failed: boolean, data: { id: string } }} */ (
    await plugin.tool('work', {}, { session: 'calling' })
  )
  assert.equal(fromCall.failed, false)
  // Direct grandchild call without sessions.control is authorized via ownership but fails depth-1.
  const nestedOwned = /** @type {{ failed: boolean, text: string }} */ (
    await plugin.call(
      'tools.call',
      'start_session',
      {},
      { session: fromCall.data.id, asChild: true },
    )
  )
  assert.equal(nestedOwned.failed, true)
  assert.match(nestedOwned.text, /top-level/i)
  // Grandchild call while the child is calling a plugin tool (working path) also fails depth-1.
  const nestedWorking = /** @type {{ failed: boolean, text: string }} */ (
    await plugin.tool('work', {}, { session: fromCall.data.id })
  )
  assert.equal(nestedWorking.failed, true)
  assert.match(nestedWorking.text, /top-level/i)
  await plugin.call('tools.call', 'start_session', {})
  await plugin.call('tools.call', 'start_session', {}, child)
  assert.deepEqual(plugin.toolCalls.at(-1)?.options, child)
  const limits = /** @type {{ working: number, startedToday: number }} */ (
    await plugin.call('sessions.limits')
  )
  assert.equal(limits.working, 1)
  assert.equal(limits.startedToday, 5)
  const second = /** @type {{ id: string }} */ (
    await plugin.call('sessions.start', { prompt: 'second' })
  )
  assert.ok(second.id)
  const custom = load(false, {
    sessionsStart: () => ({
      id: 'custom-parent',
      title: 'Custom',
      project: '/p',
      agent: 'claude',
      state: 'running',
      doing: 'working',
      parentId: null,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    }),
  })
  await custom.call('sessions.start', { prompt: 'custom' })
  await custom.call('tools.call', 'start_session', {}, { session: 'custom-parent', asChild: true })
  assert.equal(
    /** @type {{ startedToday: number }} */ (await custom.call('sessions.limits')).startedToday,
    2,
  )
  const limited = load(false, { sessionLimits: { perDay: 1 } })
  await limited.call('tools.call', 'start_session', {})
  assert.equal(
    /** @type {{ startedToday: number }} */ (await limited.call('sessions.limits')).startedToday,
    1,
  )
  await assert.rejects(limited.call('sessions.start', { prompt: 'blocked' }), /1 sessions a day/)
  // Separate instances sharing the same permissions array reference do not leak ownership.
  const sharedPerms = ['sessions.start', 'tools']
  const isoA = load(false, { permissions: sharedPerms })
  const isoB = load(false, { permissions: sharedPerms })
  await isoA.call('tools.call', 'start_session', {})
  await assert.rejects(isoB.call('tools.call', 'start_session', {}, child), /With asChild/)
  await assert.rejects(
    plugin.call('tools.call', 'start_session', {}, { ...child, asChild: false }),
    /session may name only/,
  )
  await assert.rejects(
    plugin.call('tools.call', 'start_session', {}, { asChild: true }),
    /requires/,
  )
  await assert.rejects(plugin.call('tools.call', 'post_inbox', {}, child), /applies only/)
  await assert.rejects(
    plugin.call('tools.call', 'start_session', {}, { ...child, asChild: 'yes' }),
    /true or false/,
  )
  const controlled = load(true, {
    sessions: [
      {
        id: 'pre-child',
        title: 'Child',
        project: '/p',
        agent: 'claude',
        state: 'ready',
        doing: null,
        parentId: 'pre-parent',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
  await controlled.call('tools.call', 'start_session', {}, { session: 'sidebar', asChild: true })
  const nestedControlled = /** @type {{ failed: boolean, text: string }} */ (
    await controlled.call(
      'tools.call',
      'start_session',
      {},
      { session: 'pre-child', asChild: true },
    )
  )
  assert.equal(nestedControlled.failed, true)
  assert.match(nestedControlled.text, /top-level/i)
  const madeChild = /** @type {{ data: { id: string } }} */ (
    await controlled.call('tools.call', 'start_session', {}, { session: 'sidebar', asChild: true })
  )
  const nestedMade = /** @type {{ failed: boolean, text: string }} */ (
    await controlled.call(
      'tools.call',
      'start_session',
      {},
      { session: madeChild.data.id, asChild: true },
    )
  )
  assert.equal(nestedMade.failed, true)
  assert.match(nestedMade.text, /top-level/i)
  await assert.rejects(
    controlled.call('tools.call', 'start_session', {}, { session: '   ', asChild: true }),
    /requires/,
  )
})

test('what a script adds is checked, listed and taken back', async () => {
  const manifest = {
    name: 'adder',
    extensions: { 'sh.kettu': { permissions: ['extensions.register'] } },
  }
  const plugin = loadPluginFromSource({ manifest, source: '' })
  const server = { name: 'tracker', type: 'streamable-http', url: 'https://example.com/mcp' }
  await plugin.call('extensions.addMcpServer', server)
  await plugin.call('extensions.addMcpServer', { ...server, url: 'https://example.com/v2' })
  await plugin.call('extensions.addSkill', {
    text: '---\nname: house-style\ndescription: How we write.\n---\nUse tabs.\n',
  })
  await assert.rejects(plugin.call('extensions.addSkill', { text: 'No frontmatter' }), /SKILL.md/)
  await assert.rejects(plugin.call('extensions.addCommand', { name: '../up', text: 'x' }), /valid/)
  assert.deepEqual(
    plugin.extensions.map(({ kind, name, runs }) => ({ kind, name, runs })),
    [
      { kind: 'mcp', name: 'tracker', runs: 'https://example.com/v2' },
      { kind: 'skill', name: 'house-style', runs: undefined },
    ],
  )
  const item = { kind: 'mcp', name: 'tracker' }
  assert.equal(await plugin.call('extensions.remove', item), true)
  assert.equal(await plugin.call('extensions.remove', item), false)
  assert.equal(plugin.extensions.length, 1)
})

test('a server names only the secrets its plugin declares', async () => {
  const settings = [
    { key: 'token', type: 'secret', title: 'Token' },
    { key: 'team', type: 'string', title: 'Team' },
  ]
  const manifest = {
    name: 'adder',
    extensions: { 'sh.kettu': { permissions: ['extensions.register'], settings } },
  }
  const plugin = loadPluginFromSource({ manifest, source: '' })
  /** @param {string} value */
  const add = (value, url = 'https://example.com/mcp') =>
    plugin.call('extensions.addMcpServer', {
      name: 'tracker',
      type: 'streamable-http',
      url,
      headers: { Authorization: value },
    })
  await add('Bearer {{secret:token}}')
  await add('Bearer ${TOKEN}')
  await assert.rejects(add('{{secret:team}}'), /"team" is not a setting of the type "secret"/)
  await assert.rejects(add('{{secret:other}}'), /"other" is not a setting/)
  await assert.rejects(add('{{ secret.token }}'), /Write a secret as/)
  await assert.rejects(add('x', 'https://example.com/?k={{secret:token}}'), /only be named in/)
})

test('network:*, parts, a listener, models, providers and agents have a stand-in', async () => {
  const plugin = loadPluginFromSource(
    {
      manifest: {
        name: 'network-demo',
        extensions: {
          'sh.kettu': {
            script: 'main.js',
            permissions: [
              'network:*',
              'network.listen',
              'models.ask',
              'providers.register',
              'agents.register',
            ],
            settings: [{ key: 'apiKey', type: 'secret', title: 'API key' }],
          },
        },
      },
      source: `
        kettu.on('network.request', async (request) => {
          if (request.path === '/stream') {
            Promise.resolve().then(async () => {
              await new Promise((resolve) => setTimeout(resolve, 10))
              await kettu.call('network.write', request.id, 'second')
              await kettu.call('network.finish', request.id)
            })
            return { headers: { 'Content-Type': 'text/plain' }, body: 'first,', more: true }
          }
          return { status: 201, body: request.query.name + ' ' + request.body }
        })
        exports.parts = async () => {
          const { handle } = await kettu.call('network.open', 'https://any.example/events')
          const parts = []
          for (;;) {
            const part = await kettu.call('network.read', handle)
            parts.push(part.data)
            if (part.done) return parts
          }
        }
      `,
    },
    {
      fetch: ({ url, raw }) =>
        url.endsWith('/events')
          ? { parts: ['data: 1\n\n', 'data: 2\n\n'] }
          : url.endsWith('/moved')
            ? { status: 302, headers: { Location: '/here' } }
            : { body: `${url} ${raw ?? ''}` },
      modelsAsk: () => ({ text: '{"ok":true}', model: 'small' }),
    },
  )
  const { parts } = /** @type {any} */ (plugin.exports)
  assert.deepEqual([...(await parts())], ['data: 1\n\n', 'data: 2\n\n'])
  const moved = /** @type {any} */ (await plugin.call('network.fetch', 'https://any.example/moved'))
  assert.equal(moved.url, 'https://any.example/here')
  await assert.rejects(plugin.call('network.fetch', 'http://127.0.0.1/'), /private network/)

  const { handle } = /** @type {any} */ (
    await plugin.call('network.start', 'https://any.example/upload')
  )
  await plugin.call('network.write', handle, 'one ')
  await plugin.call('network.write', handle, 'two')
  await plugin.call('network.finish', handle)
  const answer = await plugin.call('network.read', handle)
  assert.deepEqual(answer, { data: 'https://any.example/upload one two', done: true })

  await plugin.call('network.listen', { name: 'Hook' })
  const said = await plugin.request('Hook', { method: 'POST', path: '/?name=Ada', body: 'hello' })
  assert.deepEqual(said, { status: 201, headers: {}, body: 'Ada hello' })
  const streamed = plugin.request('Hook', { path: '/stream' })
  await plugin.advance(20)
  assert.equal((await streamed).body, 'first,second')

  const asked = /** @type {any} */ (
    await plugin.call('models.ask', { prompt: 'Well?', format: 'json' })
  )
  assert.deepEqual(asked.json, { ok: true })
  const provider = { id: 'mine', name: 'Mine', protocol: 'chat', models: ['a'] }
  await assert.rejects(
    plugin.call('providers.register', { ...provider, baseUrl: 'http://localhost:1' }),
    /public host/,
  )
  await plugin.call('providers.register', {
    ...provider,
    baseUrl: 'https://api.example.com/v1',
    keySetting: 'apiKey',
  })
  await plugin.call('agents.register', { id: 'helper', name: 'Helper', command: 'helper' })
  assert.deepEqual(
    [[...plugin.providers.keys()], [...plugin.agents.keys()]],
    [['mine'], ['helper']],
  )
})

test('what the user chose in a setting opens to the file calls, and nothing around it', async () => {
  const manifest = {
    name: 'notes',
    extensions: {
      'sh.kettu': {
        permissions: ['files.read', 'files.write'],
        settings: [
          { key: 'notes', type: 'folder', title: 'Notes', default: '~/preset' },
          { key: 'words', type: 'file', title: 'Words' },
        ],
      },
    },
  }
  const anywhere = { '~/notes/a.md': 'first', '~/words.txt': 'one', '~/secret.txt': 'no' }
  const plugin = loadPluginFromSource(
    {
      manifest,
      source: `kettu.on('files.changed', ({ setting, paths }) => paths.map((at) => setting + ':' + at))`,
    },
    { files: { anywhere }, settings: { words: '~/words.txt' } },
  )
  const at = (/** @type {string} */ path) => ({ setting: 'notes', path })
  /** @param {string} name @param {unknown} options @returns {Promise<any>} */
  const call = (name, options) => plugin.call(name, options)
  await assert.rejects(plugin.call('files.read', at('a.md')), /did not choose/)
  plugin.setSetting('notes', '~')
  await assert.rejects(plugin.call('files.read', at('notes/a.md')), /opens nothing/)
  plugin.setSetting('notes', '~/notes')
  await plugin.call('files.write', { ...at('b/c.md'), text: 'second' })
  assert.equal(plugin.files.text({ path: '~/notes/b/c.md' }), 'second')
  const { entries } = await call('files.list', { setting: 'notes', recursive: true })
  assert.deepEqual(
    entries.map((/** @type {any} */ entry) => entry.path),
    ['a.md', 'b/c.md'],
  )
  await assert.rejects(plugin.call('files.read', at('../secret.txt')), /must not contain/)
  await assert.rejects(plugin.call('files.read', { path: '~/secret.txt' }), /files.anywhere/)

  const words = await call('files.read', { setting: 'words' })
  assert.deepEqual([words.path, words.text], ['words.txt', 'one'])
  await assert.rejects(plugin.call('files.read', { setting: 'words', path: 'secret.txt' }), /leave/)
  await assert.rejects(plugin.call('files.read', { setting: 'other' }), /declares no/)

  const { watch } = await call('files.watch', { setting: 'notes' })
  plugin.setSetting('notes', '~/elsewhere')
  assert.deepEqual(await plugin.call('files.unwatch', { watch }), { stopped: false })
})

test('a plugin wakes, notifies, opens something for a click and calls another plugin', async () => {
  const manifest = {
    name: 'watch',
    extensions: {
      'sh.kettu': {
        permissions: [
          'background',
          'system.notify',
          'system.open',
          'system.clipboard',
          'system.shortcuts',
          'plugins.call',
        ],
        background: { every: '15m' },
        provides: [{ name: 'latest', description: 'The last thing it saw' }],
        slots: [
          { slot: 'notice.kind', id: 'new', title: 'New' },
          { slot: 'notice.kind', id: 'old', title: 'Old' },
        ],
        settings: [
          { key: 'limit', type: 'number', title: 'Limit' },
          { key: 'labels', type: 'multiselect', title: 'Labels', options: [] },
        ],
      },
    },
  }
  const source = `
    const wakes = []
    exports.latest = async (args, { from }) => ({ args, by: from.plugin })
    kettu.on('background.wake', async (wake) => {
      wakes.push(wake.name)
      await kettu.call('storage.set', 'wakes', wakes)
      const word = await kettu.call('plugins.call', 'acme/words', 'pick', { at: wake.due })
      await kettu.call('system.notify', { id: 'n', title: word, onClick: { url: 'https://example.com/a' } })
    })
    kettu.on('system.notificationClicked', ({ onClick }) => kettu.call('system.open', onClick.url))
    kettu.on('system.shortcut', () => kettu.call('system.clipboard.write', 'pressed'))
  `
  const plugin = loadPluginFromSource(
    { manifest, source },
    {
      plugins: { 'acme/words': { pick: () => 'Hello' } },
      takenShortcuts: ['Mod+Shift+T'],
      kindsOff: ['old'],
    },
  )
  assert.equal(await plugin.call('settings.get', 'limit'), null)
  assert.deepEqual(await plugin.call('settings.get', 'labels'), [])

  const ofKind = (/** @type {string} */ kind) =>
    plugin.call('system.notify', { id: 'k', title: 'Word', kind })
  assert.deepEqual(await ofKind('new'), { id: 'k', shown: true })
  assert.deepEqual(plugin.notices.splice(0), [{ title: 'Word', body: '', id: 'k', kind: 'new' }])
  assert.deepEqual(await ofKind('old'), { id: 'k', shown: false })
  assert.equal(plugin.notices.length, 0)
  await assert.rejects(ofKind('other'), /not a kind of notification/)

  await plugin.advance(16 * 60_000)
  assert.deepEqual(await plugin.call('storage.get', 'wakes'), ['default'])
  assert.equal(plugin.notices[0]?.title, 'Hello')
  await assert.rejects(plugin.call('system.open', 'https://example.com'), /only for the user/)
  await plugin.clickNotice('n')
  assert.deepEqual(plugin.opened, [{ kind: 'url', url: 'https://example.com/a' }])

  await assert.rejects(plugin.call('background.schedule', 'often', { every: '30s' }), /from "1m"/)
  await plugin.call('background.schedule', 'once', { at: plugin.clock.now + 60_000 })
  assert.equal(await plugin.call('background.cancel', 'default'), true)
  await plugin.advance(3_600_000)
  assert.deepEqual(await plugin.call('storage.get', 'wakes'), ['default', 'once'])

  await assert.rejects(plugin.call('system.shortcuts.register', 'Mod+Shift+T'), /taken/)
  await plugin.call('system.shortcuts.register', 'Mod+Shift+K')
  await plugin.pressShortcut('Mod+Shift+K')
  assert.equal(plugin.clipboard(), 'pressed')

  await assert.rejects(plugin.call('plugins.call', 'acme/words', 'other'), /offers no function/)
  await assert.rejects(plugin.call('plugins.call', 'acme/none', 'pick'), /not installed/)
  const from = { publisher: 'acme', name: 'words', plugin: 'acme/words' }
  assert.deepEqual(await plugin.callAs(from, 'latest', 1), { args: 1, by: 'acme/words' })
  await assert.rejects(plugin.callAs(from, 'hidden'), /offers no function/)

  const server = loadPluginFromSource({ manifest, source }, { system: false })
  assert.deepEqual(await server.call('system.available'), {
    notify: false,
    open: false,
    clipboard: false,
    shortcuts: false,
  })
  await assert.rejects(server.call('system.notify', { title: 'x' }), /without a desktop/)
})

test("a plugin's own program is what the test says", async () => {
  const manifest = {
    name: 'pulse',
    extensions: { 'sh.kettu': { permissions: ['native', 'sessions.summary'] } },
  }
  const source = `
    module.exports.outcomes = []
    kettu.on('native.message', async ({ message }) => {
      if (message.type !== 'hello') return
      const { sessions } = await kettu.call('sessions.list')
      await kettu.call('native.send', { type: 'sessions', count: sessions.length })
    })
    kettu.on('native.exited', ({ outcome }) => module.exports.outcomes.push(outcome))
  `
  const plugin = loadPluginFromSource(
    { manifest, source },
    {
      sessions: [{ id: 's1', state: 'running' }],
      nativeStart: (native) => native.say({ type: 'hello' }),
    },
  )
  await assert.rejects(plugin.call('native.send', { type: 'early' }), /does not run/)
  await plugin.native.start()
  assert.deepEqual(plugin.native.sent, [{ type: 'sessions', count: 1 }])
  await plugin.native.exit({ exitCode: 1, outcome: 'restarting' })
  assert.equal(plugin.native.starts, 2)
  await plugin.call('native.stop')
  assert.equal(plugin.native.running, false)
  const { outcomes } = /** @type {any} */ (plugin.exports)
  assert.deepEqual([...outcomes], ['restarting', 'stopped'])
  await assert.rejects(plugin.call('native.start', 'Pulse.app'), /no arguments/)
})

test('a file preview reads its file where the subject says it is', async () => {
  const plugin = loadPluginFromSource(
    {
      manifest: {
        name: 'preview',
        extensions: { 'sh.kettu': { permissions: ['files.read'] } },
      },
      source: `kettu.on('view.data', async ({ subject }) => {
        const { text } = await kettu.call('files.read', subject.file.at)
        return { markdown: text }
      })`,
    },
    { files: { projects: { app: { 'a.csv': 'one' } }, sessions: { s1: { 'a.csv': 'two' } } } },
  )
  for (const [at, text] of [
    [{ project: 'app', path: 'a.csv' }, 'one'],
    [{ session: 's1', path: 'a.csv' }, 'two'],
  ]) {
    const file = { name: 'a.csv', path: 'a.csv', at, size: 3 }
    const subject = { slot: 'file.preview', id: 'csv', file }
    assert.deepEqual(await plugin.hook('view.data', { view: 'v', params: {}, subject }), {
      markdown: text,
    })
  }
})
