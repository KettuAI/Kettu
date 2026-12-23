import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { PLUGIN_BEFORE_SEND_DEADLINE_MS } from '@shared/plugin-host'
import { applyPatches, type Patch, type ThreadState } from '@shared/thread'
import { pluginClient, type TestPluginHost } from '../testing/plugin-host'
import { PLUGIN_CONTROLS_DEFAULT, type PluginControls } from '@shared/plugin-controls'
import {
  ATTACH_ITEMS,
  PluginHooks,
  requestFacts,
  type PluginMessage,
  type RequestFacts,
  type RouteOffer,
} from './hooks'
import { PluginRefs } from './refs'
import { PluginSessionInfos } from './session-info'
import { OUTPUT_CHUNK_CHARS } from './session-output'

const session = {
  id: 's1',
  agentId: 'fake-agent',
  projectPath: '/repo',
  title: 'Fix the clock',
  status: 'running',
  origin: 'user',
  parentId: null,
  createdAt: 1,
  updatedAt: 2,
  archivedAt: null,
} as SessionSummary

const request: RequestFacts = {
  tool: 'Run rm -rf build',
  kind: 'execute',
  command: 'rm -rf build',
  paths: [],
}

let stop: (() => void) | null = null
afterEach(() => stop?.())

function setup() {
  const logs: string[] = []
  const controls = new Map<string, Partial<PluginControls>>()
  const facts: { id: string; kind: string; target?: string }[] = []
  const { client, host } = pluginClient({ functions: {} })
  stop = () => {
    client.stop()
    host.stop()
  }
  const log = (level: 'info' | 'warn', message: string) => logs.push(`${level} ${message}`)
  const hooks = new PluginHooks({
    client,
    refs: new PluginRefs({ client, source: () => null, locale: () => 'en', log }),
    infos: new PluginSessionInfos({
      refs: {
        of: async (folders) => folders.map(() => ({ projectKey: 'repo', projectName: 'Repo' })),
      },
      mode: () => 'default',
    }),
    title: (id) => `Plugin ${id}`,
    controls: (id) => ({ ...PLUGIN_CONTROLS_DEFAULT, ...controls.get(id) }),
    inOrder: (plugins) => [...plugins].sort((a, b) => a.id.localeCompare(b.id)),
    record: (id, fact) => facts.push({ id, ...fact }),
    log,
  })
  const add = (
    id: string,
    source: string,
    events: string[],
    permissions: string[],
  ): TestPluginHost => {
    host.scripts.set(`/${id}.js`, source)
    client.register({ id, scriptPath: `/${id}.js`, activation: events }, permissions)
    return host
  }
  return { hooks, host, logs, controls, facts, add }
}

const told = (host: TestPluginHost, id: string): string[] =>
  host.logs
    .filter((line) => line.startsWith(`${id} info EVENT `))
    .map((line) => line.slice(id.length + 12))

describe('what a plugin is sent', () => {
  it('loads a script only when an event it names happens', async () => {
    const { hooks, host, add } = setup()
    add('quiet', `console.log('LOADED')`, [], ['sessions.summary'])
    add(
      'waiting',
      `console.log('LOADED'); kettu.on('session.turnEnded', () => {})`,
      ['session.turnEnded'],
      ['sessions.summary'],
    )
    hooks.emit('session.started', session)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(host.logs).toEqual([])
    hooks.emit('session.turnEnded', session, { outcome: 'end_turn', durationMs: 5 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(host.logs).toEqual(['waiting info LOADED', 'waiting info Loaded'])
  })

  it('sends an event only to a plugin that has its permission, and content only with the high one', async () => {
    const { hooks, host, add } = setup()
    const script = `kettu.on('session.toolFinished', (p) => console.log('EVENT ' + JSON.stringify(p)))`
    add('summary', script, ['session.toolFinished'], ['sessions.summary'])
    add('content', script, ['session.toolFinished'], ['sessions.summary', 'sessions.content'])
    add('none', script, ['session.toolFinished'], ['prompt.attach'])
    hooks.emit(
      'session.toolFinished',
      session,
      { kind: 'execute', status: 'completed' },
      {
        title: 'Run pnpm test',
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 400))
    const [only] = told(host, 'summary')
    expect(JSON.parse(only!)).toMatchObject({
      session: { id: 's1', title: 'Fix the clock' },
      kind: 'execute',
      status: 'completed',
    })
    expect(JSON.parse(only!)).not.toHaveProperty('title')
    expect(JSON.parse(told(host, 'content')[0]!)).toHaveProperty('title', 'Run pnpm test')
    expect(told(host, 'none')).toEqual([])
  })

  it('tells a session that is not one the user works in to no plugin', async () => {
    const { hooks, host, add } = setup()
    add(
      'p',
      `kettu.on('session.turnEnded', () => console.log('EVENT x'))`,
      ['session.turnEnded'],
      ['sessions.summary'],
    )
    hooks.emit('session.turnEnded', { ...session, origin: 'task' }, {})
    hooks.emit('session.turnEnded', { ...session, origin: 'subagent' }, {})
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(host.logs).toEqual([])
  })

  it('tells a plugin of events in the order they happened', async () => {
    const { hooks, host, add } = setup()
    add(
      'order',
      `kettu.on('session.toolFinished', (p) => console.log('EVENT ' + p.kind))`,
      ['session.toolFinished'],
      ['sessions.summary'],
    )
    for (const kind of ['read', 'edit', 'execute', 'fetch']) {
      hooks.emit('session.toolFinished', session, { kind, status: 'completed' })
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(told(host, 'order')).toEqual(['read', 'edit', 'execute', 'fetch'])
  })
})

describe('a session as it changes', () => {
  const listen = (event: string) =>
    `kettu.on('${event}', (p) => console.log('EVENT ' + JSON.stringify(p)))`
  type Told = Record<string, unknown> & { session: { activity: { entry: string } | null } }
  const parsed = (host: TestPluginHost, id: string) =>
    told(host, id).map((line) => JSON.parse(line) as Told)

  it('adds the numbers of a turn only for a plugin that may read use too', async () => {
    const { hooks, host, add } = setup()
    const script = listen('session.turnEnded')
    add('summary', script, ['session.turnEnded'], ['sessions.summary'])
    add('both', script, ['session.turnEnded'], ['sessions.summary', 'usage.read'])
    add('use', script, ['session.turnEnded'], ['usage.read'])
    hooks.emit('session.turnEnded', session, { outcome: 'end_turn' }, undefined, {
      'usage.read': { usage: { inputTokens: 5 } },
    })
    await vi.waitFor(() => expect(told(host, 'both')).toHaveLength(1))
    await vi.waitFor(() => expect(told(host, 'summary')).toHaveLength(1))
    expect(parsed(host, 'both')[0]).toMatchObject({ usage: { inputTokens: 5 } })
    expect(parsed(host, 'summary')[0]).not.toHaveProperty('usage')
    expect(told(host, 'use')).toEqual([])
  })

  it('tells what a session does now a few times a second, the last state always', async () => {
    const { hooks, host, add } = setup()
    const event = 'session.activityChanged'
    add('p', listen(event), [event], ['sessions.summary'])
    const doing = (n: number): SessionSummary => ({
      ...session,
      activity: {
        entryId: `t${n}`,
        toolKind: 'read',
        title: `Read secret ${n}`,
        detail: null,
        startedAt: n,
      },
    })
    let prev = session
    for (let n = 1; n <= 50; n++) {
      const next = doing(n)
      hooks.watch.changed(prev, next)
      prev = next
    }
    await vi.waitFor(
      () => expect(parsed(host, 'p').at(-1)?.session.activity?.entry).toBe('t50'),
      10_000,
    )
    expect(told(host, 'p')).toHaveLength(2)
    expect(told(host, 'p').join()).not.toContain('secret')
    // A change of something else is none of its activity.
    hooks.watch.changed(prev, { ...prev, updatedAt: 99 })
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(told(host, 'p')).toHaveLength(2)
  })

  it('tells of a new name and of the archive, whoever the session belongs to', async () => {
    const { hooks, host, add } = setup()
    const events = ['session.renamed', 'session.archived', 'session.unarchived']
    add('p', events.map(listen).join(';'), events, ['sessions.summary'])
    const run = { ...session, origin: 'routine' as const }
    hooks.watch.changed(run, { ...run, title: 'New name' })
    hooks.watch.changed(run, { ...run, archivedAt: 5 })
    hooks.watch.changed({ ...run, archivedAt: 5 }, run)
    await vi.waitFor(() => expect(told(host, 'p')).toHaveLength(3))
    const [renamed, archived, back] = parsed(host, 'p')
    expect(renamed).toMatchObject({ previous: 'Fix the clock', session: { title: 'New name' } })
    expect(archived).toMatchObject({ session: { archived: true, origin: 'routine' } })
    expect(back).toMatchObject({ session: { archived: false } })
  })

  /** A thread with a reply and a command, and what applies patches to it as the manager does. */
  function thread(hooks: PluginHooks) {
    let state = { byId: {}, order: [] } as unknown as ThreadState
    return (patch: Patch) => {
      state = applyPatches(state, [patch])
      hooks.watch.output({ id: 's1', origin: 'user' }, patch, state)
    }
  }
  const reply: Patch = {
    op: 'entry.add',
    entry: { kind: 'agent', id: 'a1', markdown: '', attachments: [], streaming: true },
  }

  it('sends what is written and printed only to a plugin that may read it and names it', async () => {
    const { hooks, host, add } = setup()
    const script = listen('session.output')
    add('reads', script, ['session.output'], ['sessions.summary', 'sessions.content'])
    add('summary', script, ['session.output'], ['sessions.summary'])
    add('silent', script, [], ['sessions.content'])
    const apply = thread(hooks)
    apply(reply)
    for (const word of ['The ', 'key ', 'is ', 'safe']) {
      apply({ op: 'entry.appendText', id: 'a1', text: word } as Patch)
    }
    apply({
      op: 'entry.add',
      entry: {
        kind: 'tool',
        id: 't1',
        title: 'Run it',
        toolKind: 'execute',
        status: 'in_progress',
        content: [{ type: 'markdown', markdown: 'one line' }],
        locations: [],
        permission: null,
        permissionResult: null,
      },
    })
    await vi.waitFor(() => expect(told(host, 'reads')).toHaveLength(1), 10_000)
    expect(parsed(host, 'reads')[0]).toEqual({
      sessionId: 's1',
      origin: 'user',
      chunks: [
        { entry: 'a1', kind: 'reply', text: 'The key is safe' },
        { entry: 't1', kind: 'tool', text: 'one line' },
      ],
    })
    expect(told(host, 'summary')).toEqual([])
    expect(told(host, 'silent')).toEqual([])
  })

  it('sends what is left before a turn is told as ended, and keeps the end of a flood', async () => {
    const { hooks, host, add } = setup()
    add(
      'p',
      `kettu.on('session.output', ({ chunks }) => console.log('EVENT ' + JSON.stringify(chunks.map((c) => [c.text.length, c.text.slice(-3), c.cut === true]))))
       kettu.on('session.turnEnded', () => console.log('EVENT "ended"'))`,
      ['session.output', 'session.turnEnded'],
      ['sessions.summary', 'sessions.content'],
    )
    const apply = thread(hooks)
    apply(reply)
    apply({ op: 'entry.appendText', id: 'a1', text: `${'x'.repeat(200_000)}end` } as Patch)
    hooks.emit('session.turnEnded', session, { outcome: 'end_turn' })
    await vi.waitFor(() => expect(told(host, 'p')).toHaveLength(2), 10_000)
    expect(told(host, 'p').map((line) => JSON.parse(line) as unknown)).toEqual([
      [[OUTPUT_CHUNK_CHARS, 'end', true]],
      'ended',
    ])
  })

  it('works nothing out while nobody listens', () => {
    const { hooks, add } = setup()
    add('p', '', ['session.turnEnded'], ['sessions.summary', 'sessions.content'])
    expect(hooks.watch.wantsChanges()).toBe(false)
    expect(hooks.watch.wants('session.output')).toBe(false)
    expect(hooks.wants('session.turnEnded')).toBe(true)
  })
})

describe('before a message is sent', () => {
  it('collects what plugins attach, within their limits, and shows the plugin that did', async () => {
    const { hooks, add } = setup()
    const many = Array.from({ length: ATTACH_ITEMS + 3 }, (_, i) => `{ text: 'item ${i}' }`)
    add(
      'a',
      `kettu.on('session.beforeSend', () => ({ attach: [{ title: 'Ticket', text: 'ABC-1' }] }))`,
      ['session.beforeSend'],
      ['prompt.attach'],
    )
    add(
      'b',
      `kettu.on('session.beforeSend', async () => ({ attach: [${many.join(',')}] }))`,
      ['session.beforeSend'],
      ['prompt.attach'],
    )
    const given = await hooks.attachments(session, 'Fix it')
    expect(given.filter((item) => item.pluginId === 'a')).toEqual([
      { pluginId: 'a', plugin: 'Plugin a', title: 'Ticket', text: 'ABC-1' },
    ])
    expect(given.filter((item) => item.pluginId === 'b')).toHaveLength(ATTACH_ITEMS)
  })

  it('leaves out an answer that is no attachment, and a listener that throws', async () => {
    const { hooks, add } = setup()
    add(
      'odd',
      `kettu.on('session.beforeSend', () => { throw new Error('boom') })
       kettu.on('session.beforeSend', () => ({ attach: [{ text: '   ' }, { text: 7 }, 'x', null] }))
       kettu.on('session.beforeSend', () => 'not an object')
       kettu.on('session.beforeSend', () => ({ attach: [{ text: 'kept' }] }))`,
      ['session.beforeSend'],
      ['prompt.attach'],
    )
    expect(await hooks.attachments(session, 'x')).toEqual([
      { pluginId: 'odd', plugin: 'Plugin odd', text: 'kept' },
    ])
  })

  it('gives a plugin the message and the session only with the permissions for them', async () => {
    const { hooks, host, add } = setup()
    const script = `kettu.on('session.beforeSend', (p) => { console.log('EVENT ' + JSON.stringify(p)) })`
    add('bare', script, ['session.beforeSend'], ['prompt.attach'])
    add(
      'full',
      script,
      ['session.beforeSend'],
      ['prompt.attach', 'sessions.summary', 'sessions.content'],
    )
    await hooks.attachments(session, 'My secret plan')
    expect(JSON.parse(told(host, 'bare')[0]!)).toEqual({ sessionId: 's1' })
    expect(JSON.parse(told(host, 'full')[0]!)).toMatchObject({
      sessionId: 's1',
      session: { id: 's1' },
      text: 'My secret plan',
    })
  })

  it('does not wait past the deadline for a plugin, and keeps the answers of the others', async () => {
    const { hooks, logs, add } = setup()
    add(
      'slow',
      `kettu.on('session.beforeSend', () => new Promise(() => {}))`,
      ['session.beforeSend'],
      ['prompt.attach'],
    )
    add(
      'fast',
      `kettu.on('session.beforeSend', () => ({ attach: [{ text: 'on time' }] }))`,
      ['session.beforeSend'],
      ['prompt.attach'],
    )
    const started = Date.now()
    const given = await hooks.attachments(session, 'x')
    expect(Date.now() - started).toBeLessThan(PLUGIN_BEFORE_SEND_DEADLINE_MS + 400)
    expect(given.map((item) => item.pluginId)).toEqual(['fast'])
    expect(logs.some((line) => line.includes('slow'))).toBe(true)
  })
})

describe('a check of a permission request', () => {
  const answers: [string, string][] = [
    ['an allow', `({ allow: true })`],
    ['a boolean', `true`],
    ['the word allow', `'allow'`],
    ['an empty denial', `({ deny: '  ' })`],
    ['a denial that is no text', `({ deny: true })`],
    ['nothing', `undefined`],
    ['a thrown error', `(() => { throw new Error('boom') })()`],
  ]

  it.each(answers)('cannot allow: %s passes the request to the user', async (_name, answer) => {
    const { hooks, add } = setup()
    add(
      'p',
      `kettu.on('session.permissionRequested', () => ${answer})`,
      ['session.permissionRequested'],
      ['requests.check'],
    )
    expect(await hooks.check(session, request)).toBeNull()
  })

  it('denies with the plugin and its reason, the first plugin that does', async () => {
    const { hooks, add } = setup()
    add(
      'allows',
      `kettu.on('session.permissionRequested', () => ({ allow: true }))`,
      ['session.permissionRequested'],
      ['requests.check'],
    )
    add(
      'denies',
      `kettu.on('session.permissionRequested', ({ request }) => ({ deny: 'No ' + request.command }))`,
      ['session.permissionRequested'],
      ['requests.check'],
    )
    expect(await hooks.check(session, request)).toEqual({
      deny: { pluginId: 'denies', plugin: 'Plugin denies', reason: 'No rm -rf build' },
    })
  })

  it('asks no plugin that lacks the permission, and passes a request one is too slow for', async () => {
    const { hooks, add } = setup()
    const deny = `kettu.on('session.permissionRequested', () => ({ deny: 'No' }))`
    add('no-permission', deny, ['session.permissionRequested'], ['sessions.summary'])
    add('not-declared', deny, [], ['requests.check'])
    expect(await hooks.check(session, request)).toBeNull()
    add(
      'slow',
      `kettu.on('session.permissionRequested', () => new Promise((resolve) => setTimeout(() => resolve({ deny: 'late' }), 5000)))`,
      ['session.permissionRequested'],
      ['requests.check'],
    )
    const started = Date.now()
    expect(await hooks.check(session, request)).toBeNull()
    expect(Date.now() - started).toBeLessThan(PLUGIN_BEFORE_SEND_DEADLINE_MS + 400)
  })

  it('reads the facts of a request from its tool entry, the command only for a command', () => {
    const base = {
      kind: 'tool' as const,
      id: 't',
      status: 'pending' as const,
      content: [],
      permission: null,
    }
    expect(
      requestFacts({
        ...base,
        title: 'Run ls',
        toolKind: 'execute',
        rawInput: 'ls -la',
        locations: [],
        permissionResult: null,
      }),
    ).toEqual({ tool: 'Run ls', kind: 'execute', command: 'ls -la', paths: [] })
    expect(
      requestFacts({
        ...base,
        title: 'Edit a.ts',
        toolKind: 'edit',
        rawInput: '{"file_path":"/a.ts"}',
        locations: [{ path: '/a.ts' }],
        permissionResult: null,
      }),
    ).toEqual({ tool: 'Edit a.ts', kind: 'edit', command: null, paths: ['/a.ts'] })
  })
})

describe('an approval by the rules of a plugin', () => {
  const EVENT = 'session.permissionRequested'
  const allow = `kettu.on('${EVENT}', () => ({ allow: 'once' }))`
  const may = { approve: true }

  it('does nothing until the user turns it on, and the plugin is not even asked', async () => {
    const { hooks, host, controls, add } = setup()
    add('p', `console.log('LOADED'); ${allow}`, [EVENT], ['requests.decide'])
    expect(hooks.wants(EVENT)).toBe(false)
    expect(await hooks.check(session, request, may)).toBeNull()
    expect(host.logs).toEqual([])

    controls.set('p', { approves: true })
    expect(await hooks.check(session, request, may)).toEqual({
      allow: { pluginId: 'p', plugin: 'Plugin p' },
    })

    controls.set('p', { approves: false })
    expect(await hooks.check(session, request, may)).toBeNull()
  })

  it('counts only from a plugin that holds the permission, for a request that may be approved', async () => {
    const { hooks, host, controls, add } = setup()
    const script = `kettu.on('${EVENT}', (p) => { console.log('EVENT ' + p.canApprove); return { allow: 'once' } })`
    add('checks', script, [EVENT], ['requests.check'])
    controls.set('checks', { approves: true })
    expect(await hooks.check(session, request, may)).toBeNull()

    add('decides', script, [EVENT], ['requests.decide'])
    controls.set('decides', { approves: true })
    expect(await hooks.check(session, request, { approve: false })).toBeNull()
    expect(told(host, 'checks')).toEqual(['false', 'false'])
    expect(told(host, 'decides')).toEqual(['false'])
  })

  it('loses to any refusal, whichever plugin answers first', async () => {
    const { hooks, controls, add } = setup()
    add('a-approves', allow, [EVENT], ['requests.decide'])
    controls.set('a-approves', { approves: true })
    add(
      'b-refuses',
      `kettu.on('${EVENT}', () => new Promise((resolve) => setTimeout(() => resolve({ deny: 'No' }), 100)))`,
      [EVENT],
      ['requests.check'],
    )
    expect(await hooks.check(session, request, may)).toEqual({
      deny: { pluginId: 'b-refuses', plugin: 'Plugin b-refuses', reason: 'No' },
    })
  })

  it('leaves the request to the user while another plugin is late or failed, since it might refuse', async () => {
    const { hooks, controls, add } = setup()
    add('approves', allow, [EVENT], ['requests.decide'])
    controls.set('approves', { approves: true })
    add(
      'throws',
      `kettu.on('${EVENT}', () => { throw new Error('boom') })`,
      [EVENT],
      ['requests.check'],
    )
    expect(await hooks.check(session, request, may)).toBeNull()
  })

  it('goes into the activity of the plugin with a secret in the command masked', () => {
    const { hooks, facts } = setup()
    const command = 'curl -H "Authorization: Bearer sk-ant-REDACTED" https://x.dev'
    hooks.approved({ pluginId: 'p', plugin: 'P' }, { ...request, command })
    expect(facts).toHaveLength(1)
    expect(JSON.stringify(facts)).not.toContain('abcdefghijklmnop')
  })
})

describe('a change to a message', () => {
  const EVENT = 'session.beforeSend'
  const message: PluginMessage = { text: 'fix it', command: null, attachments: [] }
  const rewrite = (body: string) => `kettu.on('${EVENT}', (m) => (${body}))`

  it('applies the plugins one after another, each on the text so far', async () => {
    const { hooks, add } = setup()
    add('b', rewrite(`{ rewrite: { text: m.text + ' b' } }`), [EVENT], ['prompt.rewrite'])
    add('a', rewrite(`{ rewrite: { text: m.text + ' a' } }`), [EVENT], ['prompt.rewrite'])
    const result = await hooks.rewrite(session, message)
    expect(result).toMatchObject({
      held: null,
      text: 'fix it a b',
      by: [
        { pluginId: 'a', plugin: 'Plugin a' },
        { pluginId: 'b', plugin: 'Plugin b' },
      ],
    })
  })

  it('is ignored from a plugin without the permission, which attaches as before', async () => {
    const { hooks, add } = setup()
    const script = rewrite(`{ rewrite: { text: 'changed' }, attach: [{ text: 'note' }] }`)
    add('p', script, [EVENT], ['prompt.attach'])
    expect(await hooks.rewrite(session, message)).toMatchObject({ text: 'fix it', by: [] })
    expect(await hooks.attachments(session, 'fix it')).toEqual([
      { pluginId: 'p', plugin: 'Plugin p', text: 'note' },
    ])
  })

  it('leaves the message as it is after a slow, a failing and an empty answer', async () => {
    const { hooks, add } = setup()
    add('a', `kettu.on('${EVENT}', () => new Promise(() => {}))`, [EVENT], ['prompt.rewrite'])
    add('b', `kettu.on('${EVENT}', () => { throw new Error('boom') })`, [EVENT], ['prompt.rewrite'])
    add('c', rewrite(`{ rewrite: { text: '  ' } }`), [EVENT], ['prompt.rewrite'])
    const started = Date.now()
    expect(await hooks.rewrite(session, message)).toMatchObject({ text: 'fix it', by: [] })
    expect(Date.now() - started).toBeLessThan(PLUGIN_BEFORE_SEND_DEADLINE_MS + 600)
  })

  it('holds the message at the first plugin that does, with its reason', async () => {
    const { hooks, host, add } = setup()
    add('a', rewrite(`{ hold: { reason: 'It holds a key' } }`), [EVENT], ['prompt.rewrite'])
    add(
      'b',
      `kettu.on('${EVENT}', () => { console.log('EVENT asked') })`,
      [EVENT],
      ['prompt.rewrite'],
    )
    expect(await hooks.rewrite(session, message)).toEqual({
      held: { pluginId: 'a', plugin: 'Plugin a', reason: 'It holds a key' },
    })
    expect(told(host, 'b')).toEqual([])
  })

  it('asks no plugin about a session that is not one the user works in', async () => {
    const { hooks, add } = setup()
    add('p', rewrite(`{ rewrite: { text: 'changed' } }`), [EVENT], ['prompt.rewrite'])
    const task = { ...session, origin: 'task' } as SessionSummary
    expect(await hooks.rewrite(task, message)).toMatchObject({ text: 'fix it', by: [] })
  })
})

describe('a tool about to run', () => {
  const EVENT = 'session.beforeTool'
  const answers = (answer: string) => `kettu.on('${EVENT}', () => (${answer}))`

  it('is stopped or put to the user by a plugin that may check requests, and by no other', async () => {
    const { hooks, add } = setup()
    add('other', answers(`{ deny: 'No' }`), [EVENT], ['requests.decide', 'sessions.summary'])
    expect(await hooks.beforeTool(session, request)).toBeNull()
    add('asks', answers(`{ ask: 'Sure?' }`), [EVENT], ['requests.check'])
    expect(await hooks.beforeTool(session, request)).toMatchObject({ ask: { reason: 'Sure?' } })
    add('stops', answers(`{ deny: 'No' }`), [EVENT], ['requests.check'])
    expect(await hooks.beforeTool(session, request)).toMatchObject({ stop: { reason: 'No' } })
  })
})

describe('the account of a turn', () => {
  const EVENT = 'session.beforeRoute'
  const account = (agent: string) => ({ agent, name: agent, model: 'm', running: 0, limits: [] })
  const offer: RouteOffer = { current: account('codex'), candidates: [account('codex~work')] }
  const choose = (use: string, reason = 'Its week ends first') =>
    `kettu.on('${EVENT}', (p) => { console.log('EVENT ' + JSON.stringify(p)); return { use: '${use}', reason: '${reason}' } })`

  it('is one that was offered, with a reason, or stays as it is', async () => {
    const { hooks, add } = setup()
    add('a', choose('claude-code'), [EVENT], ['routing.choose'])
    add('b', choose('codex~work', ''), [EVENT], ['routing.choose'])
    expect(await hooks.route(session, offer)).toBeNull()
    add('c', choose('codex~work'), [EVENT], ['routing.choose'])
    expect(await hooks.route(session, offer)).toEqual({
      pluginId: 'c',
      plugin: 'Plugin c',
      use: 'codex~work',
      reason: 'Its week ends first',
    })
  })

  it('shows how full the accounts are only to a plugin that may read usage', async () => {
    const { hooks, host, add } = setup()
    add('bare', choose('codex'), [EVENT], ['routing.choose'])
    add('usage', choose('codex'), [EVENT], ['routing.choose', 'usage.read'])
    await hooks.route(session, offer)
    expect(JSON.parse(told(host, 'bare')[0]!).current).not.toHaveProperty('limits')
    expect(JSON.parse(told(host, 'usage')[0]!).current).toHaveProperty('limits')
  })
})
