import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pluginParts, testPlatform } from '../testing/plugin-parts'
import { tempFolder } from '../testing/temp'
import { nativeDomain } from './domains/native'
import { pluginPrograms } from './domains/process'
import {
  MESSAGE_CHARS,
  NativePrograms,
  type NativePlugin,
  type NativeProgramsDeps,
} from './native-programs'
import { DRAIN_MS, type AttachedProgram, type ProgramExit } from './programs'

vi.setConfig({ testTimeout: 30_000 })

/** Goes on while the clock of a test stands still. */
const realTimeout = globalThis.setTimeout

const windows = testPlatform === 'win32'

let dispose: (() => Promise<void>) | null = null
afterEach(async () => {
  vi.useRealTimers()
  await dispose?.()
  dispose = null
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const HELLO = `
  const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
  let rest = ''
  const lines = (take) => process.stdin.setEncoding('utf8').on('data', (text) => {
    rest += text
    for (let at; (at = rest.indexOf('\\n')) >= 0; rest = rest.slice(at + 1)) take(JSON.parse(rest.slice(0, at)))
  })
  say({ type: 'hello', pid: process.pid })
`
/** Answers what it is told, and ends when its input does. */
const POLITE = `${HELLO}
  lines((message) => {
    say({ type: 'echo', message })
  })
  process.stdin.on('end', () => process.exit(0))
`
/** Takes no notice of anything, and has a child in a group of its own that does not either. */
const STUBBORN = `${HELLO}
  process.on('SIGTERM', () => {})
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: 'ignore' })
  say({ type: 'child', pid: child.pid })
  lines(() => {})
  setInterval(() => {}, 1000)
`
const CRASHES = `process.stdout.write('"up"\\n', () => process.exit(1))`

interface Heard {
  event: string
  payload: Record<string, unknown>
}

async function setup(
  source: string,
  options: Partial<NativePlugin> & { firstStart?: 'asks' | 'refuses' } = {},
) {
  const { firstStart = null, ...given } = options
  const user = await pluginParts()
  const file = path.join(user.home, windows ? 'pulse.cmd' : 'pulse')
  const main = path.join(user.home, 'pulse.js')
  await writeFile(main, source)
  await writeFile(
    file,
    windows
      ? `@"${process.execPath}" "${main}"\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${main}"\n`,
  )
  await chmod(file, 0o755)
  const plugin: NativePlugin = {
    id: 'p',
    revision: 'v-1',
    start: 'demand',
    script: true,
    bar: null,
    ...given,
  }
  const state = {
    installed: [plugin] as NativePlugin[],
    heard: [] as Heard[],
    started: [] as string[],
    logs: [] as string[],
    wakes: 0,
    firstStart: firstStart as 'asks' | 'refuses' | null,
    ready: vi.fn(async () => ({ file, app: false, cwd: path.join(user.data, 'own') })),
    loading: false,
    /** How long the script takes over each message. */
    slow: 0,
  }
  user.loaded.clear()
  const deps: NativeProgramsDeps = {
    programs: pluginPrograms(() => user.parts, { graceMs: 200, firstNoteMs: 50 }),
    plugins: {
      installed: () => state.installed,
      ready: state.ready,
      firstStart: () => state.firstStart,
      ran: () => {
        state.firstStart = null
      },
    },
    wake: async (id) => {
      state.wakes++
      user.loaded.add(id)
    },
    loaded: (id) => user.loaded.has(id),
    loading: () => state.loading,
    deliver: async (_, event, payload) => {
      if (state.slow > 0) await new Promise((resolve) => setTimeout(resolve, state.slow))
      state.heard.push({ event, payload: payload as Record<string, unknown> })
    },
    started: (_, at) => state.started.push(at),
    log: (_, level, text) => state.logs.push(`${level} ${text}`),
    changed: () => {},
    restartMs: 20,
  }
  const native = new NativePrograms(deps)
  dispose = () => native.dispose()
  const messages = (): unknown[] =>
    state.heard
      .filter(({ event }) => event === 'native.message')
      .map(({ payload }) => payload.message)
  const ends = (): unknown[] =>
    state.heard.filter(({ event }) => event === 'native.exited').map(({ payload }) => payload)
  const pids = (): number[] =>
    messages().flatMap((message) => {
      const { type, pid } = (message ?? {}) as { type?: string; pid?: number }
      return (type === 'hello' || type === 'child') && pid ? [pid] : []
    })
  const gone = (all: readonly number[]) =>
    vi.waitFor(() => expect(all.filter(alive)).toEqual([]), { timeout: 10_000 })
  /** The script is loaded, as after something else woke it. */
  const load = (): void => void user.loaded.add('p')
  return { ...user, ...state, state, native, file, plugin, messages, ends, pids, gone, load }
}

describe('a plugin and its program', () => {
  it('talk in lines of JSON, whole and in order', async () => {
    const { native, messages, load } = await setup(POLITE)
    native.begin()
    load()
    await native.start('p')
    const text = '\u6f22 line\nbreak '.repeat(5_000)
    for (const n of [1, 2, 3]) await native.send('p', { n, text })
    await native.send('p', null)
    await vi.waitFor(() => expect(messages()).toHaveLength(5))
    expect(messages().slice(1)).toEqual([
      ...[1, 2, 3].map((n) => ({ type: 'echo', message: { n, text } })),
      { type: 'echo', message: null },
    ])
    await expect(native.send('p', 'x'.repeat(MESSAGE_CHARS))).rejects.toThrow(/1 MB/)
    await expect(native.send('p', undefined)).rejects.toThrow(/anything JSON/)
  })

  it('leaves out what is no message, and says so in the log', async () => {
    const { native, messages, logs, load } = await setup(`${HELLO}
      process.stdout.write('Listening on 1\\n\\n')
      process.stdout.write('"' + 'x'.repeat(2 * 1024 * 1024) + '"\\n')
      process.stderr.write('a note\\n')
      say('last')
      lines(() => {})
    `)
    native.begin()
    load()
    await native.start('p')
    await vi.waitFor(() => expect(messages()).toHaveLength(2))
    expect(messages()[1]).toBe('last')
    await vi.waitFor(() => expect(logs.join('\n')).toContain('a note'))
    expect(logs.join('\n')).toMatch(/not JSON: Listening on 1/)
    expect(logs.join('\n')).toMatch(/more than 1 MB/)
  })

  it('lets a slow script keep up, and loses nothing', async () => {
    const { native, state, messages, load } = await setup(`${HELLO}
      for (let n = 0; n < 600; n++) say(n)
      lines(() => {})
    `)
    state.slow = 1
    native.begin()
    load()
    await native.start('p')
    await vi.waitFor(() => expect(messages()).toHaveLength(601), { timeout: 20_000 })
    expect(messages().slice(1)).toEqual(Array.from({ length: 600 }, (_, n) => n))
  })

  it('gets the environment of the user without keys, and no word of Kettu', async () => {
    const { native, env, messages, load, data } = await setup(`${HELLO}
      say({ env: process.env, cwd: process.cwd(), args: process.argv.slice(2) })
      lines(() => {})
    `)
    Object.assign(env, {
      LANG: 'de_DE.UTF-8',
      ANTHROPIC_API_KEY: 'a',
      GITHUB_TOKEN: 'b',
      KETTU_HOST_TOKEN: 'c',
      KETTU_MCP_URL: 'http://127.0.0.1:1',
      ELECTRON_RUN_AS_NODE: '1',
    })
    native.begin()
    load()
    await native.start('p')
    await vi.waitFor(() => expect(messages()).toHaveLength(2))
    const said = messages()[1] as { env: Record<string, string>; cwd: string; args: string[] }
    expect(said.env.LANG).toBe('de_DE.UTF-8')
    expect(Object.keys(said.env).filter((name) => /TOKEN|API_KEY|ELECTRON/.test(name))).toEqual([])
    // Only the mark by which what it leaves behind is found again.
    expect(Object.keys(said.env).filter((name) => name.startsWith('KETTU'))).toEqual([
      'KETTU_PLUGIN_PROGRAM',
    ])
    expect(said.args).toEqual([])
    expect(path.basename(said.cwd)).toBe('own')
    expect(said.cwd).toContain(path.basename(data))
  })
})

describe('starting it', () => {
  it('happens with the plugin when the manifest says so, and with its script loaded', async () => {
    const { native, state, messages } = await setup(POLITE, { start: 'auto' })
    native.begin()
    native.sync()
    await vi.waitFor(() => expect(messages()).toHaveLength(1))
    expect(state.wakes).toBe(1)
    expect(state.started).toHaveLength(1)
    expect(native.status('p')).toEqual({
      bar: null,
      state: 'running',
      problem: null,
      firstStart: null,
    })
    await native.start('p')
    expect(state.started).toHaveLength(1)
  })

  it('does not happen before Kettu has started up', async () => {
    const { native, state, messages } = await setup(POLITE, { start: 'auto' })
    native.sync()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(state.wakes).toBe(0)
    native.begin()
    await vi.waitFor(() => expect(messages()).toHaveLength(1))
  })

  it('happens once, however many ask, and never when only asked for', async () => {
    const { native, state, load } = await setup(POLITE)
    native.begin()
    expect(native.status('p')?.state).toBe('stopped')
    await expect(native.send('p', 1)).rejects.toThrow(/native\.start/)
    load()
    await Promise.all([native.start('p'), native.start('p'), native.start('p')])
    expect(state.started).toHaveLength(1)
  })

  it('is refused for a plugin that is off, and where its program does not run', async () => {
    const off = await setup(POLITE)
    await expect(off.native.start('p')).rejects.toThrow(/stopped/)
    await dispose?.()
    for (const [bar, why] of [
      ['system', /no program for this computer/],
      ['screen', /headless/],
    ] as const) {
      const { native, state } = await setup(POLITE, { bar, start: 'auto' })
      native.begin()
      await expect(native.start('p')).rejects.toThrow(why)
      await native.startByUser('p')
      expect(state.ready).not.toHaveBeenCalled()
      expect(native.status('p')).toMatchObject({ bar, state: 'stopped' })
      await native.dispose()
    }
  })

  it('says on the page why it did not start, and lets the user try again', async () => {
    const { native, state } = await setup(POLITE, { start: 'auto' })
    state.ready.mockRejectedValueOnce(new Error('The download stopped coming.'))
    native.begin()
    await vi.waitFor(() =>
      expect(native.status('p')).toMatchObject({
        state: 'failed',
        problem: 'The download stopped coming.',
      }),
    )
    expect(state.started).toEqual([])
    await native.startByUser('p')
    expect(native.status('p')).toMatchObject({ state: 'running', problem: null })
  })
})

describe('ending it', () => {
  it.each(['stop', 'turn off', 'update', 'uninstall', 'script gone', 'quit'] as const)(
    'reaches all it started: %s',
    async (how) => {
      const { native, state, plugin, pids, gone, load, loaded } = await setup(STUBBORN)
      native.begin()
      load()
      await native.start('p')
      await vi.waitFor(() => expect(pids()).toHaveLength(2))
      // Its child is listed soon after it started.
      await new Promise((resolve) => setTimeout(resolve, 500))
      const all = pids()
      expect(all.every(alive)).toBe(true)
      if (how === 'stop') await native.stop('p')
      else if (how === 'turn off') {
        state.installed = []
        native.sync()
      } else if (how === 'update') {
        state.installed = [{ ...plugin, revision: 'v-2' }]
        native.sync()
      } else if (how === 'uninstall') await native.gone('p')
      else if (how === 'script gone') {
        loaded.clear()
        native.scriptStopped('p')
      } else await native.dispose()
      await gone(all)
    },
  )

  it('lets it leave by itself first, and tells the script', async () => {
    const { native, ends, load } = await setup(POLITE)
    native.begin()
    load()
    await native.start('p')
    await native.stop('p')
    await vi.waitFor(() => expect(ends()).toHaveLength(1))
    expect(ends()).toEqual([{ exitCode: 0, signal: null, outcome: 'stopped' }])
    expect(native.status('p')?.state).toBe('stopped')
    await native.start('p')
    expect(native.status('p')?.state).toBe('running')
  })

  it('goes with the script, and both come back when it starts with the plugin', async () => {
    const { native, state, pids, gone, loaded } = await setup(POLITE, { start: 'auto' })
    native.begin()
    await vi.waitFor(() => expect(pids()).toHaveLength(1))
    const [first] = pids()
    loaded.clear()
    native.scriptStopped('p')
    await gone([first!])
    await vi.waitFor(() => expect(pids()).toHaveLength(2))
    expect(state.wakes).toBe(2)
  })

  it('waits for a script that is still being loaded, and not for one that failed to', async () => {
    const { native, state, pids, gone, loaded } = await setup(POLITE)
    native.begin()
    state.loading = true
    await native.start('p')
    // Another plugin's script changed, so everyone who is not loaded is told of.
    native.scriptStopped('p')
    loaded.add('p')
    state.loading = false
    await vi.waitFor(() => expect(pids()).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(alive(pids()[0]!)).toBe(true)

    await native.stop('p')
    loaded.clear()
    state.loading = true
    await native.start('p')
    expect(native.status('p')?.state).toBe('running')
    state.loading = false
    await vi.waitFor(() => expect(native.status('p')?.state).toBe('stopped'), { timeout: 10_000 })
    await gone(pids())
  })

  it('leaves nothing of one that was still being started', async () => {
    const { native, state, started, pids, gone } = await setup(STUBBORN, { start: 'auto' })
    let go = (): void => {}
    const answer = await state.ready()
    state.ready.mockImplementationOnce(() => new Promise((resolve) => (go = () => resolve(answer))))
    native.begin()
    await vi.waitFor(() => expect(state.ready).toHaveBeenCalledTimes(2))
    state.installed = []
    native.sync()
    go()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(started).toEqual([])
    await gone(pids())
  })
})

describe('one that keeps ending by itself', () => {
  it('is started again twice and then held down, until the user starts it', async () => {
    const { native, state, ends } = await setup(CRASHES, { start: 'auto' })
    native.begin()
    await vi.waitFor(() => expect(native.status('p')?.state).toBe('down'), { timeout: 15_000 })
    await vi.waitFor(() => expect(ends()).toHaveLength(3))
    expect(ends().map((end) => (end as { outcome: string }).outcome)).toEqual([
      'restarting',
      'restarting',
      'down',
    ])
    expect(native.status('p')?.problem).toMatch(/three times/)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(state.started).toHaveLength(3)
    // Neither the script nor another change of the plugins gets around it.
    await expect(native.start('p')).rejects.toThrow(/stays down/)
    await native.stop('p')
    native.sync()
    expect(native.status('p')?.state).toBe('down')

    await native.startByUser('p')
    await vi.waitFor(() => expect(state.started.length).toBeGreaterThan(3))
    await vi.waitFor(() => expect(native.status('p')?.state).toBe('down'), { timeout: 15_000 })
    expect(state.started).toHaveLength(6)
    native.revive('p')
    await vi.waitFor(() => expect(state.started.length).toBeGreaterThan(6))
  })

  it('is left to its script when that starts it, with the same brake', async () => {
    const { native, state, ends, load } = await setup(CRASHES)
    native.begin()
    load()
    for (const outcome of ['ended', 'ended', 'down']) {
      const before = ends().length
      await native.start('p')
      await vi.waitFor(() => expect(ends()).toHaveLength(before + 1))
      expect(ends().at(-1)).toMatchObject({ exitCode: 1, outcome })
    }
    await expect(native.start('p')).rejects.toThrow(/stays down/)
    expect(state.started).toHaveLength(3)
  })

  it('is not asked about again and again while macOS has not let it run', async () => {
    const { native, state, ends } = await setup('process.exit(1)', {
      start: 'auto',
      firstStart: 'refuses',
    })
    native.begin()
    await vi.waitFor(() => expect(native.status('p')?.state).toBe('failed'))
    expect(native.status('p')?.problem).toMatch(/Privacy & Security/)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(state.started).toHaveLength(1)
    expect(ends()).toEqual([{ exitCode: 1, signal: null, outcome: 'ended' }])
    expect(state.firstStart).toBe('refuses')
  })
})

/** Programs that write and end when the test says so. */
async function scripted(options: Partial<NativePlugin> = {}) {
  const plugin: NativePlugin = {
    id: 'p',
    revision: 'v-1',
    start: 'demand',
    script: true,
    bar: null,
    ...options,
  }
  const cwd = await tempFolder('kettu-native-')
  const state = {
    installed: [plugin],
    loaded: true,
    loading: false,
    /** What the system takes until a program has started. */
    starting: null as Promise<void> | null,
  }
  const heard: Heard[] = []
  const logs: string[] = []
  const runs: {
    held: boolean
    holds: boolean[]
    /** Whether it was ended by itself, not with all of the plugin's. */
    ended: boolean
    say(...messages: unknown[]): void
    exit(code: number): Promise<void>
  }[] = []
  const attachWaiters: { count: number; resolve(): void }[] = []
  /** Settles as soon as `attach` has recorded at least `count` runs, without polling. */
  const waitForRuns = (count: number): Promise<void> => {
    if (runs.length >= count) return Promise.resolve()
    return new Promise((resolve) => attachWaiters.push({ count, resolve }))
  }
  const native = new NativePrograms({
    programs: {
      attach: async (_id, _request, take): Promise<AttachedProgram> => {
        let end: (exit: ProgramExit) => void = () => {}
        const ended = new Promise<ProgramExit>((resolve) => (end = resolve))
        const run = {
          held: false,
          holds: [] as boolean[],
          ended: false,
          say: (...messages: unknown[]) =>
            take.stdout(messages.map((message) => `${JSON.stringify(message)}\n`).join('')),
          exit: async (code: number) => {
            end({ code, signal: null })
            await ended
            await Promise.resolve()
          },
        }
        runs.push(run)
        for (let i = attachWaiters.length - 1; i >= 0; i--) {
          if (runs.length >= attachWaiters[i]!.count) {
            attachWaiters.splice(i, 1)[0]!.resolve()
          }
        }
        await state.starting
        const hold = (held: boolean): void => {
          run.held = held
          run.holds.push(held)
        }
        const stop = (): Promise<void> => {
          run.ended = true
          return run.exit(1)
        }
        return { pid: 1, stdin: null, hold, end: stop, ended }
      },
      stopped: async () => {},
      dispose: async () => {},
    },
    plugins: {
      installed: () => state.installed,
      ready: async () => ({ file: 'pulse', app: false, cwd }),
      firstStart: () => null,
      ran: () => {},
    },
    wake: async () => void (state.loaded = true),
    loaded: () => state.loaded,
    loading: () => state.loading,
    deliver: async (_, event, payload) =>
      void heard.push({ event, payload: payload as Record<string, unknown> }),
    started: () => {},
    log: (_, level, text) => logs.push(`${level} ${text}`),
    changed: () => {},
    restartMs: 20,
  })
  dispose = () => native.dispose()
  native.begin()
  await native.start('p')
  const load = (): void => {
    state.loaded = true
    native.scriptLoaded('p')
  }
  const missed = (): string[] => logs.filter((line) => line.includes('did not get'))
  /** Longer than the script is looked for again. */
  const settle = () => new Promise((resolve) => realTimeout(resolve, 120))
  return { native, plugin, state, heard, runs, waitForRuns, load, missed, settle }
}

const MANY = Array.from({ length: 300 }, (_, n) => n)

describe('one that ends while its script is not loaded', () => {
  it('is told of once at the next load, without what it said', async () => {
    const { state, heard, runs, load, missed, settle, native } = await scripted()
    state.loaded = false
    runs[0]!.say(...MANY)
    expect(runs[0]!.held).toBe(true)
    await runs[0]!.exit(3)
    await settle()
    expect(heard).toEqual([])
    expect(missed()).toEqual([expect.stringMatching(/^warn .* 300 /)])
    load()
    await settle()
    const end = { event: 'native.exited', payload: { exitCode: 3, signal: null, outcome: 'ended' } }
    expect(heard).toEqual([end])
    native.scriptLoaded('p')
    await settle()
    expect(heard).toEqual([end])
  })

  it('is told of when the script goes before it heard', async () => {
    const { state, heard, runs, load, settle } = await scripted()
    runs[0]!.say(...MANY)
    await runs[0]!.exit(3)
    state.loaded = false
    await settle()
    const before = heard.length
    expect(before).toBeLessThan(MANY.length)
    load()
    await settle()
    expect(heard.slice(before)).toMatchObject([{ event: 'native.exited' }])
  })

  it('is not told of once the next one runs', async () => {
    const { native, state, heard, runs, load, settle } = await scripted()
    state.loaded = false
    await runs[0]!.exit(3)
    // The script starts it again while it is being loaded.
    state.loading = true
    await native.start('p')
    runs[1]!.say('new')
    state.loading = false
    load()
    await settle()
    expect(heard).toEqual([{ event: 'native.message', payload: { message: 'new' } }])
    await runs[1]!.exit(4)
    await settle()
    expect(heard.slice(1)).toMatchObject([{ payload: { exitCode: 4 } }])
  })

  it.each(['update', 'uninstall'] as const)('is not told of after an %s', async (how) => {
    const { native, plugin, state, heard, runs, load, settle } = await scripted()
    state.loaded = false
    await runs[0]!.exit(3)
    if (how === 'update') {
      state.installed = [{ ...plugin, revision: 'v-2' }]
      native.sync()
    } else await native.gone('p')
    load()
    await settle()
    expect(heard).toEqual([])
  })

  it.each(['turn off', 'script gone', 'quit'] as const)(
    'can write again before it has to go: %s',
    async (how) => {
      const { native, state, runs } = await scripted()
      state.loaded = false
      runs[0]!.say(...MANY)
      expect(runs[0]!.held).toBe(true)
      if (how === 'turn off') {
        state.installed = []
        native.sync()
      } else if (how === 'script gone') native.scriptStopped('p')
      else await native.dispose()
      expect(runs[0]!.held).toBe(false)
      runs[0]!.say(...MANY)
      expect(runs[0]!.held).toBe(false)
      await runs[0]!.exit(0)
    },
  )
})

describe('one that is stopped while the system starts it', () => {
  const outcomes = (heard: Heard[]) => heard.map(({ payload }) => payload.outcome)

  /** Starts `p` and settles to the rejection error (or null) so failure paths never leak rejections. */
  const captureStartError = (native: NativePrograms): Promise<unknown> =>
    native.start('p').then(
      () => null,
      (error: unknown) => error,
    )

  it('is ended, is no crash and does not keep the next from starting', async () => {
    const { native, state, heard, runs, waitForRuns, settle } = await scripted()
    await runs[0]!.exit(1)
    let go = (): void => {}
    for (const n of [1, 2, 3]) {
      state.starting = new Promise((resolve) => (go = resolve))
      const startError = captureStartError(native)
      try {
        await waitForRuns(n + 1)
        const stop = native.stop('p')
        go()
        const [error] = await Promise.all([startError, stop])
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/stopped/)
      } finally {
        go()
        await startError
      }
      expect(runs[n]!.ended).toBe(true)
      runs[n]!.say('nobody asked')
      expect(native.status('p')?.state).toBe('stopped')
    }
    await settle()
    expect(outcomes(heard)).toEqual(['ended'])

    state.starting = null
    await native.start('p')
    expect(runs).toHaveLength(5)
    expect(native.status('p')?.state).toBe('running')
    await runs[4]!.exit(1)
    await settle()
    expect(outcomes(heard)).toEqual(['ended', 'ended'])
  })

  it('leaves alone the next, asked for before the first was gone', async () => {
    const { native, state, runs, waitForRuns } = await scripted()
    await runs[0]!.exit(1)
    let go = (): void => {}
    state.starting = new Promise((resolve) => (go = resolve))
    const firstError = captureStartError(native)
    try {
      await waitForRuns(2)
      const stop = native.stop('p')
      await expect(native.send('p', 1)).rejects.toThrow(/does not run/)
      const second = native.start('p')
      state.starting = null
      go()
      const [error] = await Promise.all([firstError, stop, second])
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(/stopped/)
    } finally {
      state.starting = null
      go()
      await firstError
    }
    expect(runs.map(({ ended }) => ended)).toEqual([false, true, false])
    expect(native.status('p')?.state).toBe('running')
  })

  it('does not take the end of the one before from the script', async () => {
    const { native, state, heard, runs, waitForRuns, load, settle } = await scripted()
    state.loaded = false
    await runs[0]!.exit(3)
    await settle()
    let go = (): void => {}
    state.starting = new Promise((resolve) => (go = resolve))
    const startError = captureStartError(native)
    try {
      await waitForRuns(2)
      const stop = native.stop('p')
      go()
      const [error] = await Promise.all([startError, stop])
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(/stopped/)
    } finally {
      go()
      await startError
    }
    load()
    await settle()
    expect(heard).toMatchObject([{ event: 'native.exited', payload: { exitCode: 3 } }])
  })
})

describe('the output of one that exited', () => {
  it('is waited for five seconds at most while it is paused', async () => {
    const user = await pluginParts()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const programs = pluginPrograms(() => user.parts)
    dispose = () => programs.dispose()
    const file = path.join(user.home, windows ? 'brief.cmd' : 'brief')
    const main = path.join(user.home, 'brief.js')
    // In several pieces, of which a paused reader leaves some.
    await writeFile(
      main,
      `let n = 0
       const timer = setInterval(() => {
         process.stdout.write('piece')
         if (++n === 5) clearInterval(timer)
       }, 40)`,
    )
    await writeFile(
      file,
      windows
        ? `@"${process.execPath}" "${main}"\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${main}"\n`,
    )
    await chmod(file, 0o755)
    const program: AttachedProgram = await programs.attach(
      'p',
      { file, app: false, cwd: user.home },
      // Node.js lets the output flow again at the exit, so a slow reader pauses it once more.
      { stdout: () => program.hold(true), stderr: () => {} },
      () => {},
    )
    program.hold(true)
    let exit: ProgramExit | null = null
    void program.ended.then((how) => (exit = how))
    const moment = () => new Promise((resolve) => realTimeout(resolve, 25))
    for (let n = 0; n < 400 && alive(program.pid); n++) await moment()
    expect(alive(program.pid)).toBe(false)
    await moment()
    await vi.advanceTimersByTimeAsync(DRAIN_MS - 1)
    expect(exit).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(exit).toEqual({ code: 0, signal: null })
    await programs.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the calls', () => {
  it('need the permission and take nothing but a message', async () => {
    const { native, load } = await setup(POLITE)
    const domain = nativeDomain(() => ({ native }))
    for (const name of ['native.start', 'native.stop', 'native.send']) {
      expect(domain.calls[name]?.permission).toBe('native')
    }
    native.begin()
    load()
    const context = { pluginId: 'p', permissions: ['native'] }
    const call = async (name: string, ...args: unknown[]): Promise<unknown> =>
      domain.calls[name]!.run(context, args)
    await expect(call('native.start', '/bin/sh')).rejects.toThrow(/takes no arguments/)
    await expect(call('native.stop', {})).rejects.toThrow(/takes no arguments/)
    await expect(call('native.send', 1, 2)).rejects.toThrow(/one value/)
    await call('native.start')
    await call('native.send', { type: 'x' })
    await call('native.stop')
  })
})
