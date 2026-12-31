import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  PLUGIN_MESSAGE_LIMIT_CHARS,
  PLUGIN_SYNC_MESSAGE_LIMIT_CHARS,
  PluginRequestError,
  type PluginScript,
  type PluginStatus,
} from '@shared/plugin-host'
import type { PluginAsked } from '@shared/plugin-asked'
import { PLUGIN_SYNC_LIMITS, syncBackendTrigger } from '@shared/plugin-sync'
import { PLUGIN_CRYPTO_MAX_BYTES } from '@shared/plugins'
import { loadEngine, type Engine } from './engine'
import { PluginEnvironment, type EnvironmentLimits } from './environment'
import {
  cryptoHmacSha256,
  cryptoSha256,
  encodingBase64Decode,
  encodingBase64Encode,
  HOST_FUNCTIONS,
  type HostFunctions,
} from './host-functions'
import { PluginManager } from './plugins'

const LIMITS: Partial<EnvironmentLimits> = {
  callMs: 100,
  beforeSendMs: 50,
  answerMs: 1000,
  memoryBytes: 16 * 1024 * 1024,
}

let engine: Engine

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

interface Setup {
  manager: PluginManager
  logs: { pluginId: string; level: string; text: string }[]
  statuses: PluginStatus[][]
  forwarded: { pluginId: string; name: string; args: unknown[] }[]
  /** The sessions each call of `agent.double` was for, by its number. */
  askedFor: Record<number, string[]>
  clock: { now: number }
  wake(id: string, source: string): Promise<void>
}

function setup(extraFunctions: HostFunctions = {}, limits: Partial<EnvironmentLimits> = {}): Setup {
  const scripts = new Map<string, string>()
  const logs: Setup['logs'] = []
  const statuses: PluginStatus[][] = []
  const forwarded: Setup['forwarded'] = []
  const askedFor: Setup['askedFor'] = {}
  const clock = { now: 1_000_000 }
  const manager = new PluginManager({
    engine,
    functions: Object.freeze({ ...HOST_FUNCTIONS, ...extraFunctions }),
    forward: async (pluginId, name, args, asked) => {
      forwarded.push({ pluginId, name, args })
      askedFor[args[0] as number] = asked.map(({ session }) => session).sort()
      if (name !== 'agent.double') throw new Error(`No host function "${name}"`)
      return (args[0] as number) * 2
    },
    readScript: async (path) => scripts.get(path)!,
    log: (pluginId, level, text) => logs.push({ pluginId, level, text }),
    onStatus: (plugins) => statuses.push(plugins),
    now: () => clock.now,
    limits: { ...LIMITS, ...limits },
  })
  const plugin = (id: string): PluginScript => ({
    id,
    scriptPath: `/${id}.js`,
    activation: ['event:test'],
  })
  return {
    manager,
    logs,
    statuses,
    forwarded,
    askedFor,
    clock,
    wake: (id, source) => {
      scripts.set(`/${id}.js`, source)
      return manager.activate(plugin(id), 'event:test')
    },
  }
}

const state = (manager: PluginManager, id: string): PluginStatus | undefined =>
  manager.status().find((plugin) => plugin.id === id)

async function code(run: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof run === 'function' ? run() : run)
  } catch (error) {
    if (error instanceof PluginRequestError) return error.code
    throw error
  }
  return 'ok'
}

const HELPERS = `
  exports.loop = () => { for (;;) {} }
  exports.hog = () => { const kept = []; for (;;) kept.push(new Array(100000).fill(0)) }
  exports.ping = (value) => ({ pong: value })
`

describe('what a plugin can reach', () => {
  it('sees no global of the host', async () => {
    const { manager, wake } = setup()
    await wake(
      'probe',
      `exports.probe = () => ({
        names: Object.getOwnPropertyNames(globalThis).sort(),
        process: typeof process,
        require: typeof require,
        fetch: typeof fetch,
        buffer: typeof Buffer,
        webAssembly: typeof WebAssembly,
        viaFunction: typeof Function('return this')().process,
        viaConstructor: typeof (() => {}).constructor('return typeof process === "undefined" ? undefined : process')(),
        hostGlobal: Function('return this')() === globalThis,
        callSource: String(kettu.call),
      })`,
    )
    const seen = (await manager.call('probe', 'probe', [], 'call')) as Record<string, unknown>
    expect(seen).toMatchObject({
      process: 'undefined',
      require: 'undefined',
      fetch: 'undefined',
      buffer: 'undefined',
      webAssembly: 'undefined',
      viaFunction: 'undefined',
      viaConstructor: 'undefined',
      hostGlobal: true,
    })
    const names = seen['names'] as string[]
    for (const provided of [
      'kettu',
      'console',
      'setTimeout',
      'clearTimeout',
      'module',
      'exports',
    ]) {
      expect(names).toContain(provided)
    }
    for (const name of names) expect(name in globalThis || provided(name)).toBe(true)
    function provided(name: string): boolean {
      return ['kettu', 'module', 'exports', 'InternalError'].includes(name)
    }
    // Nothing of the host functions is left on the global object.
    expect(names.some((name) => /native|__/.test(name))).toBe(false)
  })

  it('cannot change the host through what it returns or pollutes', async () => {
    const { manager, wake } = setup()
    await wake(
      'polluter',
      `Object.prototype.polluted = 'yes'
       exports.answer = () => JSON.parse('{"__proto__": {"polluted": "yes"}, "constructor": {"prototype": {"polluted": "yes"}}}')`,
    )
    await manager.call('polluter', 'answer', [], 'call')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('refuses values past the size limit, either way', async () => {
    const { manager, wake } = setup()
    await wake('big', `exports.big = () => 'x'.repeat(2 * 1024 * 1024); exports.take = () => 1`)
    expect(await code(manager.call('big', 'big', [], 'call'))).toBe('too_large')
    expect(await code(manager.call('big', 'take', ['x'.repeat(2 * 1024 * 1024)], 'call'))).toBe(
      'too_large',
    )
    expect(state(manager, 'big')?.state).toBe('active')
  })

  it('expands hostCall limit to 3 MiB only for syncBackend network.fetch calls (#7682)', async () => {
    const scripts = new Map<string, string>()
    const forwarded: { pluginId: string; name: string; args: unknown[] }[] = []
    const manager = new PluginManager({
      engine,
      functions: HOST_FUNCTIONS,
      forward: async (pluginId, name, args) => {
        forwarded.push({ pluginId, name, args })
        if (name === 'network.fetch') {
          const [url, init] = args as [string, { body?: string } | undefined]
          if (url.endsWith('/oversized-3mib')) {
            return {
              status: 200,
              headers: {},
              body: 'R'.repeat(PLUGIN_SYNC_MESSAGE_LIMIT_CHARS + 1),
            }
          }
          if (url.endsWith('/oversized-1mib')) {
            return { status: 200, headers: {}, body: 'R'.repeat(PLUGIN_MESSAGE_LIMIT_CHARS + 1) }
          }
          return { status: 200, headers: {}, body: init?.body ?? '' }
        }
        if (name === 'other.echo') {
          const [mode] = args as [string]
          if (mode === 'big-response') {
            return 'R'.repeat(PLUGIN_MESSAGE_LIMIT_CHARS + 1)
          }
          return args[0] ?? null
        }
        throw new Error(`No host function "${name}"`)
      },
      readScript: async (path) => scripts.get(path)!,
      log: () => {},
      onStatus: () => {},
      limits: { callMs: 2_000, answerMs: 5_000, memoryBytes: 64 * 1024 * 1024 },
    })

    const scriptSource = `
      exports.fetchSize = async (size) => {
        const res = await kettu.call('network.fetch', 'https://dav.example.com/item', {
          method: 'PUT',
          body: 'B'.repeat(size),
        })
        return res.body.length
      }
      exports.fetchErr = (size, path) =>
        kettu.call('network.fetch', 'https://dav.example.com' + (path || '/item'), {
          method: path ? 'GET' : 'PUT',
          ...(path ? {} : { body: 'C'.repeat(size) }),
        }).then(() => 'ok', (error) => error.message)
      exports.otherErr = (arg) =>
        kettu.call('other.echo', typeof arg === 'number' ? 'D'.repeat(arg) : arg)
          .then(() => 'ok', (error) => error.message)
      kettu.on('sync.putItem', async (req) => {
        const envelope = JSON.stringify(req)
        const res = await kettu.call('network.fetch', 'https://dav.example.com/item', {
          method: 'PUT',
          body: envelope,
        })
        return { uploadedBytes: res.body.length }
      })
    `
    scripts.set('/sync.js', scriptSource)
    scripts.set('/regular.js', scriptSource)
    scripts.set('/invalid-sync.js', scriptSource)

    await manager.activate(
      { id: 'sync-plugin', scriptPath: '/sync.js', activation: [syncBackendTrigger('webdav')] },
      syncBackendTrigger('webdav'),
    )
    await manager.activate(
      { id: 'regular-plugin', scriptPath: '/regular.js', activation: ['event:test'] },
      'event:test',
    )
    await manager.activate(
      {
        id: 'invalid-sync-plugin',
        scriptPath: '/invalid-sync.js',
        activation: ['syncBackend:INVALID_ID'],
      },
      'syncBackend:INVALID_ID',
    )

    const ciphertext2MiB = 'A'.repeat(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes)
    const hookReply = await manager.hook(
      'sync-plugin',
      'sync.putItem',
      {
        domain: 'skills',
        itemId: 'large-skill',
        generation: 1,
        expectedEtag: null,
        schemaVersion: 1,
        ciphertextBase64: ciphertext2MiB,
      },
      'call',
    )
    expect(hookReply.errors).toEqual([])
    expect(hookReply.answers).toEqual([{ uploadedBytes: expect.any(Number) }])
    expect((hookReply.answers[0] as { uploadedBytes: number }).uploadedBytes).toBeGreaterThan(
      PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes,
    )

    // Payloads above 1 MiB cross network.fetch for syncBackend plugins, both ways.
    expect(
      await manager.call(
        'sync-plugin',
        'fetchSize',
        [PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes],
        'call',
      ),
    ).toBe(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes)

    // Payloads exceeding PLUGIN_SYNC_MESSAGE_LIMIT_CHARS (3 MiB) are still rejected cleanly both ways.
    expect(
      await manager.call('sync-plugin', 'fetchErr', [PLUGIN_SYNC_MESSAGE_LIMIT_CHARS + 1], 'call'),
    ).toContain('The arguments are too large')
    expect(await manager.call('sync-plugin', 'fetchErr', [0, '/oversized-3mib'], 'call')).toContain(
      'too large',
    )

    // Non-network.fetch host calls on a syncBackend plugin remain strictly capped at 1 MiB both ways.
    expect(
      await manager.call('sync-plugin', 'otherErr', [PLUGIN_MESSAGE_LIMIT_CHARS + 1], 'call'),
    ).toContain('The arguments are too large')
    expect(await manager.call('sync-plugin', 'otherErr', ['big-response'], 'call')).toContain(
      'too large',
    )

    // Non-syncBackend plugins (and malformed syncBackend:* triggers) remain capped at 1 MiB on network.fetch.
    expect(
      await manager.call('regular-plugin', 'fetchErr', [PLUGIN_MESSAGE_LIMIT_CHARS + 1], 'call'),
    ).toContain('The arguments are too large')
    expect(
      await manager.call('regular-plugin', 'fetchErr', [0, '/oversized-1mib'], 'call'),
    ).toContain('too large')
    expect(
      await manager.call(
        'invalid-sync-plugin',
        'fetchErr',
        [PLUGIN_MESSAGE_LIMIT_CHARS + 1],
        'call',
      ),
    ).toContain('The arguments are too large')

    expect(state(manager, 'sync-plugin')?.state).toBe('active')
    expect(state(manager, 'regular-plugin')?.state).toBe('active')
    manager.clear()
  })
})

describe('activation', () => {
  it('loads a plugin only for something its manifest declares', async () => {
    const { manager } = setup()
    const plugin = { id: 'quiet', scriptPath: '/quiet.js', activation: ['command:go'] }
    expect(await code(manager.activate(plugin, 'event:other'))).toBe('not_declared')
    expect(await code(manager.call('quiet', 'ping', [], 'call'))).toBe('not_active')
    expect(await code(() => manager.event('quiet', 'test', null))).toBe('not_active')
  })
})

describe('calls and events', () => {
  it('round-trips calls, events, timers and host functions', async () => {
    const { manager, wake, logs, forwarded } = setup({
      echo: (_, [value]) => value ?? null,
    })
    await wake(
      'echo',
      `const seen = []
       kettu.on('changed', (payload) => { seen.push(payload.value) })
       exports.seen = () => seen
       exports.sum = (a, b) => a + b
       exports.viaHost = async (value) => ({ echoed: await kettu.call('echo', value), doubled: await kettu.call('agent.double', 21) })
       exports.later = (ms) => new Promise((resolve) => setTimeout(resolve, ms, 'done'))
       exports.cleared = () => new Promise((resolve) => { const id = setTimeout(() => resolve('fired'), 5); clearTimeout(id); setTimeout(() => resolve('cleared'), 20) })
       exports.unknown = () => kettu.call('nothing.here').catch((error) => error.message)
       exports.fails = () => { throw new TypeError('no') }
       console.warn('loaded', { n: 1 })`,
    )
    expect(await manager.call('echo', 'sum', [2, 3], 'call')).toBe(5)
    expect(await manager.call('echo', 'viaHost', [{ a: [1, 'two'] }], 'call')).toEqual({
      echoed: { a: [1, 'two'] },
      doubled: 42,
    })
    expect(forwarded).toEqual([{ pluginId: 'echo', name: 'agent.double', args: [21] }])
    expect(await manager.call('echo', 'later', [10], 'call')).toBe('done')
    expect(await manager.call('echo', 'cleared', [], 'call')).toBe('cleared')
    expect(await manager.call('echo', 'unknown', [], 'call')).toBe(
      'No host function "nothing.here"',
    )
    manager.event('echo', 'changed', { value: 1 })
    manager.event('echo', 'changed', { value: 2 })
    manager.event('echo', 'unheard', { value: 3 })
    expect(await manager.call('echo', 'seen', [], 'call')).toEqual([1, 2])
    expect(await code(manager.call('echo', 'fails', [], 'call'))).toBe('failed')
    expect(await code(manager.call('echo', 'missing', [], 'call'))).toBe('failed')
    expect(await code(manager.call('echo', 'toString', [], 'call'))).toBe('failed')
    expect(logs).toContainEqual({ pluginId: 'echo', level: 'warn', text: 'loaded {"n":1}' })
    expect(state(manager, 'echo')).toMatchObject({ state: 'active', crashes: 0 })
  })

  it('gives up on an answer that never comes without counting a crash', async () => {
    const { manager, wake } = setup()
    await wake('slow', `exports.never = () => new Promise(() => {})`)
    const started = performance.now()
    expect(await code(manager.call('slow', 'never', [], 'before-send'))).toBe('timeout')
    expect(performance.now() - started).toBeLessThan(500)
    expect(state(manager, 'slow')).toMatchObject({ state: 'active', crashes: 0 })
  })
})

describe('the sessions a host call is for', () => {
  const by = (session: string): PluginAsked[] => [
    { session, hold: { outside: true, level: 'read' } },
  ]
  const SCRIPT = `
    const double = (n) => kettu.call('agent.double', n)
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
    const queue = []
    const gates = {}
    const queued = (n) => new Promise((done) => queue.push(() => double(n).then(done)))
    exports.steps = async (n) => {
      await double(n)
      await sleep(5)
      await Promise.resolve()
      await double(n + 1)
      setTimeout(() => double(n + 2), 20)
    }
    exports.waits = (gate) => new Promise((done) => (gates[gate] = done))
    exports.open = (gate) => gates[gate]()
    exports.queued = queued
    exports.raced = (n) => Promise.race([queued(n), sleep(900)])
    exports.polled = async (n) => {
      let done = false
      void queued(n).then(() => (done = true))
      while (!done) await sleep(5)
    }
    exports.work = async () => { for (const job of queue.splice(0)) await job() }
    exports.throws = (n) => { Promise.resolve().then(() => double(n)); throw new Error('no') }
    exports.rejects = async () => { await sleep(5); throw new Error('no') }
    exports.large = () => 'x'.repeat(2 * 1024 * 1024)
    exports.never = () => new Promise(() => {})
    exports.polls = async () => { for (;;) await sleep(5) }
    exports.double = double
  `

  it('are those of the call it follows from, through answers and timers', async () => {
    const { manager, askedFor, wake } = setup()
    await wake('one', SCRIPT)
    // The last timer of each goes off once the next one runs.
    await manager.call('one', 'steps', [10], 'call', by('a'))
    await manager.call('one', 'steps', [20], 'call')
    await manager.call('one', 'steps', [30], 'call', by('b'))
    await expect.poll(() => Object.keys(askedFor)).toHaveLength(9)
    for (const n of [10, 11]) expect(askedFor[n]).toEqual(['a'])
    expect(askedFor[12]).toContain('a')
    for (const n of [20, 21]) expect(askedFor[n]).toEqual([])
    for (const n of [30, 31, 32]) expect(askedFor[n]).toEqual(['b'])
  })

  it.each(['queued', 'raced', 'polled'])(
    'are also those of a call that has not ended, which is %s',
    async (kind) => {
      const { manager, askedFor, wake } = setup()
      await wake('one', SCRIPT)
      const waiting = manager.call('one', kind, [1], 'call', by('a'))
      await manager.call('one', 'double', [2], 'call')
      await manager.call('one', 'work', [], 'call')
      await waiting
      await manager.call('one', 'double', [3], 'call')
      expect(askedFor).toEqual({ 1: ['a'], 2: ['a'], 3: [] })
    },
  )

  it('are those of the calls still left when one of them ends', async () => {
    const { manager, askedFor, wake } = setup()
    await wake('one', SCRIPT)
    const first = manager.call('one', 'waits', ['a'], 'call', by('a'))
    const second = manager.call('one', 'waits', ['b'], 'call', by('b'))
    await manager.call('one', 'double', [1], 'call')
    await manager.call('one', 'open', ['b'], 'call')
    await second
    await manager.call('one', 'double', [2], 'call')
    await manager.call('one', 'open', ['a'], 'call')
    await first
    await manager.call('one', 'double', [3], 'call')
    expect(askedFor).toEqual({ 1: ['a', 'b'], 2: ['a'], 3: [] })
  })

  it('leave nothing behind once a call failed or ran out of time', async () => {
    const { manager, askedFor, wake } = setup({}, { answerMs: 50 })
    await wake('one', SCRIPT)
    expect(await code(manager.call('one', 'throws', [1], 'call', by('a')))).toBe('failed')
    let n = 2
    for (const [name, ended] of [
      ['rejects', 'failed'],
      ['large', 'too_large'],
      ['none', 'failed'],
      ['never', 'timeout'],
      ['polls', 'timeout'],
    ] as const) {
      expect(await code(manager.call('one', name, [], 'call', by('b'))), name).toBe(ended)
      await manager.call('one', 'double', [n], 'call')
      expect(askedFor[n++], name).toEqual([])
    }
    expect(askedFor[1]).toEqual(['a'])
  })
})

describe('zero-permission crypto and encoding primitives', () => {
  it('does not expose uncontracted echo or log host functions by default', async () => {
    expect(Object.hasOwn(HOST_FUNCTIONS, 'echo')).toBe(false)
    expect(Object.hasOwn(HOST_FUNCTIONS, 'log')).toBe(false)
    const { manager, wake, forwarded } = setup()
    await wake(
      'clean',
      `exports.probe = (name) => kettu.call(name, 'x').then(() => 'ok', (e) => e.message)`,
    )
    expect(await manager.call('clean', 'probe', ['echo'], 'call')).toBe('No host function "echo"')
    expect(await manager.call('clean', 'probe', ['log'], 'call')).toBe('No host function "log"')
    expect(forwarded.map((item) => item.name)).toEqual(['echo', 'log'])
  })

  it('computes sha256, hmacSha256, base64Encode, and base64Decode inside QuickJS without forwarding', async () => {
    const { manager, wake, forwarded } = setup()
    await wake(
      'crypto',
      `exports.run = async () => {
        const shaEmpty = await kettu.call('crypto.sha256', { data: '' })
        const shaUtf8 = await kettu.call('crypto.sha256', { data: 'abc' })
        const shaB64 = await kettu.call('crypto.sha256', { data: 'YWJj', encoding: 'base64' })
        const hmac = await kettu.call('crypto.hmacSha256', {
          key: '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b',
          keyEncoding: 'hex',
          data: 'Hi There',
        })
        const encodedStr = await kettu.call('encoding.base64Encode', { data: '你好, Kettu!' })
        const decodedStr = await kettu.call('encoding.base64Decode', { data: encodedStr.base64 })
        const encodedBytes = await kettu.call('encoding.base64Encode', {
          bytes: [0, 255, 16, 17],
          urlSafe: true,
        })
        const decodedBytes = await kettu.call('encoding.base64Decode', {
          data: encodedBytes.base64,
          output: 'bytes',
        })
        return { shaEmpty, shaUtf8, shaB64, hmac, encodedStr, decodedStr, encodedBytes, decodedBytes }
      }`,
    )
    const out = (await manager.call('crypto', 'run', [], 'call')) as Record<string, unknown>
    expect(forwarded).toEqual([])
    expect(out.shaEmpty).toEqual({
      hex: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      base64: '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
    })
    expect(out.shaUtf8).toEqual({
      hex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      base64: 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
    })
    expect(out.shaB64).toEqual(out.shaUtf8)
    // RFC 4231 Test Case 1 for HMAC-SHA-256.
    expect(out.hmac).toEqual({
      hex: 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
      base64: 'sDRMYdjbOFNcqK/OrwvxK4gdwgDJgz2nJuk3bC4yz/c=',
    })
    expect(out.encodedStr).toEqual({ base64: '5L2g5aW9LCBLZXR0dSE=', byteLength: 14 })
    expect(out.decodedStr).toEqual({ text: '你好, Kettu!', byteLength: 14 })
    expect(out.encodedBytes).toEqual({ base64: 'AP8QEQ', byteLength: 4 })
    expect(out.decodedBytes).toEqual({ bytes: [0, 255, 16, 17], byteLength: 4 })
  })

  it('strictly validates types, encodings, unknown options, and the 1 MiB byte cap', () => {
    expect(() => cryptoSha256(null)).toThrow(/object/)
    expect(() => cryptoSha256({ data: 'a', extra: true })).toThrow(/no option/)
    expect(() => cryptoSha256({ data: 123 })).toThrow(/string/)
    expect(() => cryptoSha256({ data: 'abc', encoding: 'hex' })).toThrow(/utf8, base64/)
    expect(() => cryptoSha256({ data: 'not!base64', encoding: 'base64' })).toThrow(/Base64/)
    expect(() => cryptoSha256({ data: 'a'.repeat(PLUGIN_CRYPTO_MAX_BYTES + 1) })).toThrow(/limit/)

    expect(() => cryptoHmacSha256({ key: 'zz', keyEncoding: 'hex', data: 'a' })).toThrow(
      /hexadecimal/,
    )
    expect(() => cryptoHmacSha256({ key: 'abc', keyEncoding: 'hex', data: 'a' })).toThrow(
      /hexadecimal/,
    )
    expect(() => cryptoHmacSha256({ key: 'a', data: 'a', dataEncoding: 'hex' })).toThrow(
      /utf8, base64/,
    )
    expect(() =>
      cryptoHmacSha256({ key: 'a'.repeat(PLUGIN_CRYPTO_MAX_BYTES + 1), data: 'x' }),
    ).toThrow(/limit/)

    expect(() => encodingBase64Encode({})).toThrow(/exactly one/)
    expect(() => encodingBase64Encode({ data: 'a', bytes: [97] })).toThrow(/exactly one/)
    expect(() => encodingBase64Encode({ bytes: [256] })).toThrow(/0 to 255/)
    expect(() => encodingBase64Encode({ bytes: [-1] })).toThrow(/0 to 255/)
    expect(() => encodingBase64Encode({ bytes: [1.5] })).toThrow(/0 to 255/)
    expect(() => encodingBase64Encode({ data: 'a', urlSafe: 'yes' })).toThrow(/boolean/)
    expect(() => encodingBase64Encode({ data: 'a'.repeat(PLUGIN_CRYPTO_MAX_BYTES + 1) })).toThrow(
      /limit/,
    )

    expect(() => encodingBase64Decode({ data: 'a' })).toThrow(/Base64/)
    expect(() => encodingBase64Decode({ data: 'a=== ' })).toThrow(/Base64/)
    expect(() => encodingBase64Decode({ data: 'YWJj', output: 'hex' })).toThrow(/utf8|bytes/)
    // Non-UTF-8 binary payload fails under utf8 output and succeeds under bytes output.
    const invalidUtf8 = Buffer.from([0xff, 0xfe]).toString('base64')
    expect(() => encodingBase64Decode({ data: invalidUtf8 })).toThrow(/UTF-8/)
    expect(encodingBase64Decode({ data: invalidUtf8, output: 'bytes' })).toEqual({
      bytes: [0xff, 0xfe],
      byteLength: 2,
    })
  })
})

describe('limits', () => {
  it('stops a busy loop at its deadline and counts a crash', async () => {
    const { manager, wake } = setup()
    await wake('busy', HELPERS)
    await wake('calm', HELPERS)
    const started = performance.now()
    expect(await code(manager.call('busy', 'loop', [], 'call'))).toBe('crashed')
    const took = performance.now() - started
    expect(took).toBeGreaterThanOrEqual(95)
    expect(took).toBeLessThan(400)
    expect(state(manager, 'busy')).toMatchObject({ state: 'idle', crashes: 1, reason: 'deadline' })
    expect(await code(manager.call('busy', 'ping', [1], 'call'))).toBe('not_active')
    // The other plugin never noticed.
    expect(await manager.call('calm', 'ping', [1], 'call')).toEqual({ pong: 1 })
    expect(state(manager, 'calm')).toMatchObject({ state: 'active', crashes: 0 })
    // What wakes it again loads it afresh.
    await wake('busy', HELPERS)
    expect(await manager.call('busy', 'ping', [2], 'call')).toEqual({ pong: 2 })
  })

  it('stops loops in a listener, a timer, a promise job and at load', async () => {
    const { manager, wake } = setup()
    await wake('listener', `kettu.on('go', () => { for (;;) {} })`)
    expect(await code(() => manager.event('listener', 'go', null))).toBe('crashed')
    await wake(
      'timer',
      `exports.arm = () => { setTimeout(() => { for (;;) {} }, 1); return true }
       exports.job = () => Promise.resolve().then(() => { for (;;) {} })
       exports.regex = () => /^(a+)+$/.test('a'.repeat(40) + '!')`,
    )
    await manager.call('timer', 'arm', [], 'call')
    await vi.waitFor(() =>
      expect(state(manager, 'timer')).toMatchObject({ state: 'idle', crashes: 1 }),
    )
    await wake('timer', `exports.job = () => Promise.resolve().then(() => { for (;;) {} })`)
    expect(await code(manager.call('timer', 'job', [], 'call'))).toBe('crashed')
    expect(await code(wake('load', `for (;;) {}`))).toBe('crashed')
    expect(state(manager, 'load')).toMatchObject({ state: 'idle', crashes: 1 })
  })

  it('stops an allocation loop at the memory limit without touching another plugin', async () => {
    const { manager, wake } = setup()
    await wake('hog', HELPERS)
    await wake(
      'calm',
      HELPERS +
        `exports.fill = () => { globalThis.kept = new Array(100000).fill('y'); return kept.length }`,
    )
    expect(await manager.call('calm', 'fill', [], 'call')).toBe(100000)
    expect(await code(manager.call('hog', 'hog', [], 'call'))).toBe('crashed')
    expect(state(manager, 'hog')).toMatchObject({ state: 'idle', crashes: 1, reason: 'memory' })
    expect(await manager.call('calm', 'ping', ['still here'], 'call')).toEqual({
      pong: 'still here',
    })
    expect(await manager.call('calm', 'fill', [], 'call')).toBe(100000)
  })

  it('gives an answer time while one of Kettu’s own tools runs, and for nothing else', async () => {
    const slow = () => new Promise((resolve) => setTimeout(() => resolve(null), 300))
    const { manager, wake } = setup({ 'tools.call': slow, 'other.call': slow }, { answerMs: 100 })
    await wake(
      'patient',
      `exports.tool = () => kettu.call('tools.call', 'terminal_wait').then(() => 'done')
       exports.other = () => kettu.call('other.call').then(() => 'done')
       exports.hang = () => kettu.call('tools.call', 'terminal_wait').then(() => new Promise(() => {}))`,
    )
    expect(await manager.call('patient', 'tool', [], 'call')).toBe('done')
    expect(await code(manager.call('patient', 'other', [], 'call'))).toBe('timeout')
    expect(await code(manager.call('patient', 'hang', [], 'call'))).toBe('timeout')
  })

  it('treats deep recursion as an error of the plugin, not a crash', async () => {
    const { manager, wake } = setup()
    await wake('deep', `exports.dive = function dive() { return dive() + 1 }; exports.ok = () => 1`)
    expect(await code(manager.call('deep', 'dive', [], 'call'))).toBe('failed')
    expect(await manager.call('deep', 'ok', [], 'call')).toBe(1)
  })
})

describe('crashes', () => {
  it('disables a plugin after three crashes in a minute until it is enabled', async () => {
    const { manager, wake, statuses, clock } = setup()
    await wake('calm', HELPERS)
    for (let crash = 1; crash <= 3; crash++) {
      await wake('flaky', HELPERS)
      expect(await code(manager.call('flaky', 'loop', [], 'call'))).toBe('crashed')
      clock.now += 1000
      expect(state(manager, 'flaky')?.crashes).toBe(crash)
    }
    expect(state(manager, 'flaky')).toMatchObject({ state: 'disabled', reason: 'deadline' })
    expect(statuses.at(-1)).toContainEqual({
      id: 'flaky',
      state: 'disabled',
      crashes: 3,
      reason: 'deadline',
    })
    expect(await code(wake('flaky', HELPERS))).toBe('disabled')
    expect(await code(manager.call('flaky', 'ping', [], 'call'))).toBe('disabled')
    expect(await manager.call('calm', 'ping', [1], 'call')).toEqual({ pong: 1 })
    manager.enable('flaky')
    expect(state(manager, 'flaky')).toMatchObject({ state: 'idle', crashes: 0, reason: null })
    await wake('flaky', HELPERS)
    expect(await manager.call('flaky', 'ping', [3], 'call')).toEqual({ pong: 3 })
  })

  it('does not disable a plugin whose crashes are more than a minute apart', async () => {
    const { manager, wake, clock } = setup()
    for (let crash = 0; crash < 4; crash++) {
      await wake('rare', HELPERS)
      expect(await code(manager.call('rare', 'loop', [], 'call'))).toBe('crashed')
      clock.now += 40_000
    }
    expect(state(manager, 'rare')?.state).toBe('idle')
  })

  it('keeps a restored plugin disabled', async () => {
    const { manager, wake } = setup()
    manager.restore([{ id: 'old', reason: 'memory' }])
    expect(await code(wake('old', HELPERS))).toBe('disabled')
    expect(state(manager, 'old')).toMatchObject({ state: 'disabled', reason: 'memory' })
  })

  it('keeps crashes on deactivate, and drops entry and disabled flag when forgotten', async () => {
    const { manager, wake } = setup()
    for (let crash = 0; crash < 3; crash++) {
      await wake('flaky', HELPERS)
      expect(await code(manager.call('flaky', 'loop', [], 'call'))).toBe('crashed')
    }
    expect(state(manager, 'flaky')).toMatchObject({ state: 'disabled', crashes: 3 })

    manager.deactivate('flaky')
    expect(state(manager, 'flaky')).toMatchObject({ state: 'disabled', crashes: 3 })
    expect(await code(wake('flaky', HELPERS))).toBe('disabled')

    manager.deactivate('flaky', true)
    expect(state(manager, 'flaky')).toBeUndefined()
    await wake('flaky', HELPERS)
    expect(await manager.call('flaky', 'ping', [7], 'call')).toEqual({ pong: 7 })
  })
})

describe('botChannel.send QuickJS hook contract (#7500)', () => {
  it('returns structured delivery result, handles unsupported legacy plugins, and surfaces listener errors', async () => {
    const { manager, wake } = setup()
    await wake(
      'chan-modern',
      `kettu.on('botChannel.send', async (event) => {
        if (event.chatId === 'dm-1') return { ok: true, messageId: 'tg-msg-42' }
        return { ok: false, error: 'chat blocked' }
      })`,
    )
    const sent = await manager.hook(
      'chan-modern',
      'botChannel.send',
      {
        channel: 'telegram',
        botId: 'bot-1',
        botName: 'Dev',
        botHandle: 'dev',
        chatId: 'dm-1',
        threadId: null,
        isDirect: true,
        payload: { title: 'Notice', body: 'Upgrade complete' },
      },
      'call',
    )
    expect(sent).toEqual({ answers: [{ ok: true, messageId: 'tg-msg-42' }], errors: [] })

    const failed = await manager.hook(
      'chan-modern',
      'botChannel.send',
      {
        channel: 'telegram',
        botId: 'bot-1',
        botName: 'Dev',
        botHandle: 'dev',
        chatId: 'dm-2',
        threadId: null,
        isDirect: true,
        payload: { body: 'Blocked' },
      },
      'call',
    )
    expect(failed).toEqual({ answers: [{ ok: false, error: 'chat blocked' }], errors: [] })

    // Existing channel plugin that only listens to botChannel.reply returns empty answers/errors.
    await wake('chan-legacy', `kettu.on('botChannel.reply', () => {})`)
    const unsupported = await manager.hook(
      'chan-legacy',
      'botChannel.send',
      {
        channel: 'telegram',
        botId: 'bot-1',
        botName: 'Dev',
        botHandle: 'dev',
        chatId: 'dm-1',
        threadId: null,
        isDirect: true,
        payload: { body: 'Ping' },
      },
      'call',
    )
    expect(unsupported).toEqual({ answers: [], errors: [] })

    // Throwing listener surfaces its error separately from unsupported plugins.
    await wake(
      'chan-broken',
      `kettu.on('botChannel.send', async () => { throw new Error('upstream 502') })`,
    )
    const errored = await manager.hook(
      'chan-broken',
      'botChannel.send',
      {
        channel: 'telegram',
        botId: 'bot-1',
        botName: 'Dev',
        botHandle: 'dev',
        chatId: 'dm-1',
        threadId: null,
        isDirect: true,
        payload: { body: 'Ping' },
      },
      'call',
    )
    expect(errored.answers).toEqual([])
    expect(errored.errors).toEqual(['Error: upstream 502'])
  })
})

describe('botChannel.reply listeners (#12949)', () => {
  const hook = (manager: PluginManager, name = 'botChannel.reply') =>
    manager.hook('chat', name, { payload: { body: 'Ready' } }, 'call')

  it('passes back nothing a reply listener returns, so it cannot fail a send', async () => {
    const { manager, wake } = setup()
    await wake(
      'chat',
      `const loop = {}
      loop.self = loop
      for (const name of ['botChannel.reply', 'botChannel.send']) {
        kettu.on(name, () => loop)
      }
      kettu.on('botChannel.reply', async () => 1n)
      kettu.on('botChannel.reply', () => 'x'.repeat(2 * 1024 * 1024))`,
    )
    await expect(hook(manager)).resolves.toEqual({ answers: [], errors: [] })
    // Where the answer is read, one that cannot be passed still fails.
    expect(await code(hook(manager, 'botChannel.send'))).toBe('failed')
  })

  it('keeps a failure beside a listener that never settles', async () => {
    const { manager, wake } = setup({}, { answerMs: 50 })
    await wake(
      'chat',
      `for (const name of ['botChannel.reply', 'botChannel.send']) {
        kettu.on(name, () => new Promise(() => {}))
        kettu.on(name, async () => { throw new Error('refused') })
        kettu.on(name, () => { throw new Error('at once') })
      }`,
    )
    const errors = ['Error: at once', 'Error: refused']
    await expect(hook(manager)).resolves.toEqual({ answers: [], errors })
    expect(await code(hook(manager, 'botChannel.send'))).toBe('timeout')
  })

  it.each([
    ['one never settles', `kettu.on('botChannel.reply', () => new Promise(() => {}))`],
    ['all settle', ''],
  ])('keeps bounded failures of a script that replaces its bounds when %s', async (_, hanging) => {
    const { manager, wake } = setup({}, { answerMs: 50 })
    await wake(
      'chat',
      `String.prototype.slice = function () { return String(this) }
      const push = Array.prototype.push
      Array.prototype.push = function (item) {
        return typeof item === 'string' ? 0 : push.call(this, item)
      }
      ${hanging}
      for (let i = 0; i < 20; i++) {
        kettu.on('botChannel.reply', async () => { throw new Error('x'.repeat(10000)) })
      }`,
    )
    const { errors } = await hook(manager)
    expect(errors.map((text) => text.length)).toEqual([500, 500, 500, 500, 500])
  })

  it('times out when no listener has failed', async () => {
    const { manager, wake } = setup({}, { answerMs: 50 })
    await wake('chat', `kettu.on('botChannel.reply', () => new Promise(() => {}))`)
    expect(await code(hook(manager))).toBe('timeout')
  })
})

describe('load failure backoff', () => {
  it('backs off repeated load errors from 5s up to 60s without disabling, and clears on enable, deactivate, or script change', async () => {
    let source = `throw new Error('boom at load')`
    let reads = 0
    let stamp: { mtimeMs: number; size: number } | null = { mtimeMs: 1000, size: 30 }
    const clock = { now: 1_000_000 }
    const logs: { pluginId: string; level: string; text: string }[] = []
    const manager = new PluginManager({
      engine,
      functions: HOST_FUNCTIONS,
      forward: async () => null,
      readScript: async () => {
        reads++
        return source
      },
      statScript: async () => (stamp ? { ...stamp } : null),
      log: (pluginId, level, text) => logs.push({ pluginId, level, text }),
      now: () => clock.now,
      limits: LIMITS,
    })
    const plugin: PluginScript = {
      id: 'broken',
      scriptPath: '/broken.js',
      activation: ['event:test'],
    }

    // Failure 1 -> 5s backoff.
    const firstErr = await manager.activate(plugin, 'event:test').catch((e: unknown) => e)
    expect(firstErr).toBeInstanceOf(PluginRequestError)
    expect((firstErr as PluginRequestError).code).toBe('failed')
    expect((firstErr as PluginRequestError).message).toContain('boom at load')
    expect(reads).toBe(1)
    expect(state(manager, 'broken')).toMatchObject({ state: 'idle', crashes: 0, reason: null })

    // Calls inside the 5s window reject immediately with the same error without re-reading.
    clock.now += 4_999
    const cachedErr = await manager.activate(plugin, 'event:test').catch((e: unknown) => e)
    expect(cachedErr).toBeInstanceOf(PluginRequestError)
    expect((cachedErr as PluginRequestError).code).toBe((firstErr as PluginRequestError).code)
    expect((cachedErr as PluginRequestError).message).toBe((firstErr as PluginRequestError).message)
    expect(reads).toBe(1)
    expect(logs).toHaveLength(1)

    // Advance 1ms to exit the 5s window, then verify doubling: 10s -> 20s -> 40s -> 60s -> 60s.
    let expectedReads = 1
    let currentWindow = 1
    for (const nextWindow of [10_000, 20_000, 40_000, 60_000, 60_000]) {
      clock.now += currentWindow
      await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
      expectedReads++
      expect(reads).toBe(expectedReads)
      // Still blocked 1ms before the new window expires.
      clock.now += nextWindow - 1
      await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
      expect(reads).toBe(expectedReads)
      // Never auto-disabled by load errors.
      expect(state(manager, 'broken')).toMatchObject({ state: 'idle', crashes: 0, reason: null })
      currentWindow = 1
    }

    // Script file mtime change clears backoff immediately.
    stamp = { mtimeMs: 2000, size: 30 }
    await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
    expectedReads++
    expect(reads).toBe(expectedReads)
    // Backoff restarted at 5s (not 60s) because the script file changed.
    clock.now += 4_999
    await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
    expect(reads).toBe(expectedReads)
    clock.now += 1
    await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
    expectedReads++
    expect(reads).toBe(expectedReads)

    // Script file size change clears backoff immediately even with identical mtime.
    stamp = { mtimeMs: 2000, size: 35 }
    await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
    expectedReads++
    expect(reads).toBe(expectedReads)

    // enable() clears backoff immediately.
    manager.enable('broken')
    await expect(manager.activate(plugin, 'event:test')).rejects.toThrow('boom at load')
    expectedReads++
    expect(reads).toBe(expectedReads)

    // deactivate(id, true) (plugin update/reinstall) clears backoff immediately and loads fixed script.
    source = `exports.ok = () => 'fixed'`
    manager.deactivate('broken', true)
    await manager.activate(plugin, 'event:test')
    expectedReads++
    expect(reads).toBe(expectedReads)
    expect(await manager.call('broken', 'ok', [], 'call')).toBe('fixed')
  })

  it('backs off unreadable and oversized scripts and clears as soon as the file appears or changes', async () => {
    let missing = true
    let reads = 0
    const clock = { now: 2_000_000 }
    const manager = new PluginManager({
      engine,
      functions: HOST_FUNCTIONS,
      forward: async () => null,
      readScript: async () => {
        reads++
        if (missing) throw new Error('ENOENT')
        return 'x'.repeat(9 * 1024 * 1024)
      },
      statScript: async () => (missing ? null : { mtimeMs: 5000, size: 9 * 1024 * 1024 }),
      log: () => {},
      now: () => clock.now,
      limits: LIMITS,
    })
    const plugin: PluginScript = {
      id: 'missing',
      scriptPath: '/missing.js',
      activation: ['event:test'],
    }

    expect(await code(manager.activate(plugin, 'event:test'))).toBe('failed')
    expect(reads).toBe(1)
    // Still missing inside 5s backoff: rejected without re-reading.
    expect(await code(manager.activate(plugin, 'event:test'))).toBe('failed')
    expect(reads).toBe(1)

    // File appears on disk: stamp changes from null -> non-null, clearing backoff immediately.
    missing = false
    expect(await code(manager.activate(plugin, 'event:test'))).toBe('too_large')
    expect(reads).toBe(2)
    // Oversized script also backs off without re-reading while unchanged.
    expect(await code(manager.activate(plugin, 'event:test'))).toBe('too_large')
    expect(reads).toBe(2)
    expect(state(manager, 'missing')).toMatchObject({ state: 'idle', crashes: 0, reason: null })
  })

  it('keeps deadline crash counting at load unchanged', async () => {
    const { manager, wake, clock } = setup()
    for (let crash = 1; crash <= 3; crash++) {
      expect(await code(wake('spin-load', `for (;;) {}`))).toBe('crashed')
      clock.now += 100
      expect(state(manager, 'spin-load')?.crashes).toBe(crash)
    }
    expect(state(manager, 'spin-load')).toMatchObject({
      state: 'disabled',
      crashes: 3,
      reason: 'deadline',
    })
  })
})

describe('QuickJS handle disposal and reload teardown (#12712)', () => {
  const disposeWarnings = (logs: { level: string; text: string }[]) =>
    logs.filter((entry) => entry.text.includes('Could not release the engine cleanly'))

  it('unconditionally disposes jobs.error when a prior sync or job error already set failed', async () => {
    const { manager, wake, logs } = setup()
    const badPromise = `
      class BadPromise extends Promise {
        constructor(executor) {
          super((res, rej) => executor(res, () => { throw new Error('reject-capability-threw') }))
        }
      }
    `
    await expect(
      wake(
        'sync-and-job',
        `${badPromise}
         BadPromise.resolve(1).then(() => { throw new Error('reaction-1') })
         throw new Error('sync-load-error')`,
      ),
    ).rejects.toThrow('sync-load-error')

    await expect(
      wake(
        'two-failed-jobs',
        `${badPromise}
         BadPromise.resolve(1).then(() => { throw new Error('reaction-1') })
         BadPromise.resolve(2).then(() => { throw new Error('reaction-2') })`,
      ),
    ).rejects.toThrow('reject-capability-threw')

    await wake(
      'runtime-jobs',
      `${badPromise}
       exports.run = () => {
         BadPromise.resolve(1).then(() => { throw new Error('reaction-1') })
         BadPromise.resolve(2).then(() => { throw new Error('reaction-2') })
         throw new Error('sync-call-error')
       }
       exports.throwPromise = () => { throw Promise.resolve('thrown-promise') }`,
    )
    expect(await code(manager.call('runtime-jobs', 'run', [], 'call'))).toBe('failed')
    expect(await code(manager.call('runtime-jobs', 'throwPromise', [], 'call'))).toBe('failed')
    expect(state(manager, 'runtime-jobs')).toMatchObject({ state: 'active', crashes: 0 })

    manager.deactivate('runtime-jobs', true)
    expect(disposeWarnings(logs)).toEqual([])
  })

  it('disposes already-allocated argument handles when dispatch fails mid-allocation', async () => {
    const logs: { level: string; text: string }[] = []
    const crashes: string[] = []
    let failOnStringCall = false
    let stringCalls = 0
    const wrappedEngine: Engine = {
      async instantiate() {
        const mod = await engine.instantiate()
        return {
          ...mod,
          newRuntime: () => {
            const rt = mod.newRuntime()
            const origNewContext = rt.newContext.bind(rt)
            rt.newContext = ((...ctxArgs: Parameters<typeof rt.newContext>) => {
              const vm = origNewContext(...ctxArgs)
              const origNewString = vm.newString.bind(vm)
              vm.newString = (str: string) => {
                if (failOnStringCall) {
                  stringCalls++
                  if (stringCalls === 2) throw new Error('simulated OOM during arg allocation')
                }
                return origNewString(str)
              }
              return vm
            }) as typeof rt.newContext
            return rt
          },
        } as typeof mod
      },
    }

    const env = await PluginEnvironment.create(
      {
        engine: wrappedEngine,
        callHost: () => null,
        log: (level, text) => logs.push({ level, text }),
        onCrash: (reason) => crashes.push(reason),
        limits: LIMITS,
      },
      `exports.ping = (v) => v`,
    )

    failOnStringCall = true
    await expect(env.call('ping', ['hello'], 'call')).rejects.toThrow()
    expect(crashes).toEqual(['memory'])
    expect(disposeWarnings(logs)).toEqual([])
  })

  it('disposes bootstrap handles, context, and runtime cleanly when create() fails', async () => {
    const logs: { level: string; text: string }[] = []
    const tracked: { alive: boolean }[] = []

    const failingEngine = (failAt: 'setProp' | 'evalError' | 'callFunction'): Engine => ({
      async instantiate() {
        const mod = await engine.instantiate()
        return {
          ...mod,
          newRuntime: () => {
            const rt = mod.newRuntime()
            tracked.push(rt)
            const origNewContext = rt.newContext.bind(rt)
            rt.newContext = ((...ctxArgs: Parameters<typeof rt.newContext>) => {
              const vm = origNewContext(...ctxArgs)
              tracked.push(vm)
              const origNewObject = vm.newObject.bind(vm)
              vm.newObject = ((...args: Parameters<typeof vm.newObject>) => {
                const obj = origNewObject(...args)
                tracked.push(obj)
                return obj
              }) as typeof vm.newObject
              if (failAt === 'setProp') {
                const origSetProp = vm.setProp.bind(vm)
                let sets = 0
                vm.setProp = ((...args: Parameters<typeof vm.setProp>) => {
                  if (++sets === 2) throw new Error('simulated setProp failure')
                  return origSetProp(...args)
                }) as typeof vm.setProp
              } else if (failAt === 'evalError') {
                const origEvalCode = vm.evalCode.bind(vm)
                vm.evalCode = (() =>
                  origEvalCode(
                    'throw new Error("simulated bootstrap eval failure")',
                  )) as typeof vm.evalCode
              } else {
                vm.callFunction = (() => {
                  throw new Error('simulated bootstrap call failure')
                }) as typeof vm.callFunction
              }
              return vm
            }) as typeof rt.newContext
            return rt
          },
        } as typeof mod
      },
    })

    for (const failAt of ['setProp', 'evalError', 'callFunction'] as const) {
      let caught: unknown = null
      try {
        const created = await PluginEnvironment.create(
          {
            engine: failingEngine(failAt),
            callHost: () => null,
            log: (level, text) => logs.push({ level, text }),
            onCrash: () => {},
            limits: LIMITS,
          },
          `exports.ok = () => 1`,
        )
        created.dispose()
      } catch (error) {
        caught = error
      }
      expect(caught, failAt).toBeInstanceOf(Error)
    }

    expect(tracked.length).toBeGreaterThanOrEqual(9)
    expect(tracked.every((part) => !part.alive)).toBe(true)
    expect(disposeWarnings(logs)).toEqual([])
  })

  it('tears down QuickJS runtimes cleanly across repeated plugins.reload cycles', async () => {
    const logs: { pluginId: string; level: string; text: string }[] = []
    let releaseHostCall: (() => void) | null = null
    const manager = new PluginManager({
      engine,
      functions: HOST_FUNCTIONS,
      forward: async (_pluginId, name, args) => {
        if (name === 'slow.wait') {
          await new Promise<void>((resolve) => {
            releaseHostCall = resolve
          })
          return 'late'
        }
        return args[0] ?? null
      },
      readScript: async () => `
        const state = []
        kettu.on('tick', (p) => { state.push(p) })
        kettu.on('boom', () => { throw new Error('listener-fail') })
        kettu.on('before', async (p) => ({ seen: p, count: state.length }))
        exports.work = async () => {
          setTimeout(() => { state.push('timer') }, 5000)
          const v = await kettu.call('echo', 'ok')
          return { v, count: state.length }
        }
        exports.hangHost = () => kettu.call('slow.wait')
        exports.fail = () => { throw new Error('call-fail') }
      `,
      log: (pluginId, level, text) => logs.push({ pluginId, level, text }),
      limits: LIMITS,
    })
    const plugin: PluginScript = {
      id: 'tier2-dev',
      scriptPath: '/tier2-dev.js',
      activation: ['event:test'],
    }

    for (let round = 0; round < 3; round++) {
      releaseHostCall = null
      await manager.activate(plugin, 'event:test')
      manager.event('tier2-dev', 'tick', round)
      manager.event('tier2-dev', 'boom', round)
      expect(await manager.call('tier2-dev', 'work', [], 'call')).toEqual({ v: 'ok', count: 1 })
      expect(await manager.hook('tier2-dev', 'before', round, 'before-send')).toEqual({
        answers: [{ seen: round, count: 1 }],
        errors: [],
      })
      expect(await code(manager.call('tier2-dev', 'fail', [], 'call'))).toBe('failed')
      const pending = manager.call('tier2-dev', 'hangHost', [], 'call')
      await vi.waitFor(() => expect(releaseHostCall).not.toBeNull())
      // Mirrors plugins.reload: deactivate old sandbox while timers and host calls are in flight.
      manager.deactivate('tier2-dev', true)
      expect(await code(pending)).toBe('crashed')
      releaseHostCall!()
    }

    expect(disposeWarnings(logs)).toEqual([])
  })
})
