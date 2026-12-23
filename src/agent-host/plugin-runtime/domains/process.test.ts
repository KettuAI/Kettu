import { chmod, mkdir, readdir, readFile, realpath, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_MESSAGE_LIMIT_CHARS } from '@shared/plugin-host'
import { caller, pluginParts, testPlatform } from '../../testing/plugin-parts'
import { processDomain } from './process'

const RUN = ['process.run']
const node = process.execPath
const windows = testPlatform === 'win32'

let dispose: (() => void | Promise<void>) | null = null
afterEach(async () => {
  await dispose?.()
  dispose = null
})

async function setup() {
  const user = await pluginParts()
  const domain = processDomain(() => user.parts, { graceMs: 300, firstNoteMs: 100 })
  dispose = () => domain.dispose?.()
  const as = (pluginId: string, permissions: readonly string[] = RUN) =>
    caller(domain, user.facts, permissions, pluginId)
  return { ...user, domain, as, run: as('p') }
}

const script = (source: string, ...args: string[]) => ({
  command: node,
  args: ['-e', source, ...args],
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (check: () => boolean | Promise<boolean>, what = 'it'): Promise<void> => {
  for (let n = 0; n < 400; n++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`${what} did not happen`)
}

/** The pid a program wrote to `file`, once it did. */
const pidIn = async (file: string): Promise<number> => {
  await until(async () => (await readFile(file, 'utf8').catch(() => '')).trim() !== '', 'the pid')
  return Number((await readFile(file, 'utf8')).trim())
}

const WAIT = 'setInterval(() => {}, 1000)'

describe('process.run', () => {
  it('needs its permission', async () => {
    const { as } = await setup()
    await expect(as('p', ['files.read'])('process.run', { command: 'ls' })).rejects.toThrow(
      /process\.run/,
    )
  })

  it('answers with the exit code and what was written', async () => {
    const { run } = await setup()
    const result = await run('process.run', {
      ...script(
        `let all = ''
         process.stdin.on('data', (d) => (all += d)).on('end', () => {
           console.log(all.toUpperCase()); console.error('oops'); process.exitCode = 3
         })`,
      ),
      input: 'ünïcode',
    })
    expect(result).toMatchObject({
      exitCode: 3,
      signal: null,
      timedOut: false,
      stdout: 'ÜNÏCODE\n',
      stderr: 'oops\n',
      stdoutCut: 0,
    })
  })

  it('passes arguments as they are, and uses a shell only when asked', async () => {
    const { run, project } = await setup()
    const args = ['a b', '$HOME', '"q"', '*', '; echo no', '']
    const { stdout } = await run('process.run', {
      command: node,
      args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...args],
    })
    expect(JSON.parse(stdout as string)).toEqual(args)
    await expect(run('process.run', { command: 'echo hi && echo ho' })).rejects.toThrow(
      /shell: true/,
    )
    await expect(
      run('process.run', { command: 'echo hi', args: ['x'], shell: true }),
    ).rejects.toThrow(/without args/)
    if (windows) return
    expect(
      await run('process.run', { command: 'echo hi && pwd', shell: true, project: 'app' }),
    ).toMatchObject({ exitCode: 0, stdout: `hi\n${project}\n` })
  })

  it('runs in the project, in a folder of it, or in the folder the plugin has for itself', async () => {
    const { run, project, scratch, parts } = await setup()
    await mkdir(path.join(project, 'src'))
    const where = async (options: object) =>
      (
        (await run('process.run', { ...script('console.log(process.cwd())'), ...options }))
          .stdout as string
      ).trim()
    expect(await where({ project: 'app' })).toBe(project)
    expect(await where({ project: 'app', cwd: 'src' })).toBe(path.join(project, 'src'))
    expect(await where({ session: 's1' })).toBe(scratch)
    expect(await where({})).toBe(await realpath(parts.plugins.dataDir('p')))
    await expect(where({ cwd: 'src' })).rejects.toThrow(/relative cwd/)
    await expect(where({ project: 'app', cwd: '../outside' })).rejects.toThrow(/\.\./)
    await expect(where({ project: 'app', cwd: 'none' })).rejects.toThrow(/no folder/)
  })

  it.skipIf(windows)(
    'finds a program on the PATH or by its path, and says when there is none',
    async () => {
      const { run, project, env } = await setup()
      const bin = path.join(project, 'bin')
      await mkdir(bin)
      await writeFile(path.join(bin, 'mine'), '#!/bin/sh\necho mine')
      await chmod(path.join(bin, 'mine'), 0o755)
      expect(await run('process.run', { command: './bin/mine', project: 'app' })).toMatchObject({
        stdout: 'mine\n',
      })
      // Not from the folder it runs in: a project must not stand in for a program of the user's.
      await expect(
        run('process.run', { command: 'mine', project: 'app', cwd: 'bin' }),
      ).rejects.toThrow(/no program mine/)
      env.PATH = `${bin}:${env.PATH}`
      expect(await run('process.run', { command: 'mine' })).toMatchObject({ stdout: 'mine\n' })
    },
  )

  it('ends a program that takes too long, with all it started', async () => {
    const { run, project } = await setup()
    const file = path.join(project, 'child.pid')
    const result = await run('process.run', {
      ...script(
        `const { spawn } = require('node:child_process')
         const child = spawn(process.execPath, ['-e', ${JSON.stringify(WAIT)}])
         require('node:fs').writeFileSync(${JSON.stringify(file)}, String(child.pid))
         process.on('SIGTERM', () => {})
         ${WAIT}`,
      ),
      timeoutMs: 1_500,
    })
    expect(result).toMatchObject({ timedOut: true, exitCode: windows ? 1 : null })
    const child = await pidIn(file)
    await until(() => !alive(child), 'the end of the child')
  })

  it('keeps the end of a long output, says how much it left out, and fits what crosses', async () => {
    const { run } = await setup()
    const long = await run(
      'process.run',
      script(`process.stdout.write('a'.repeat(700_000) + 'END')`),
    )
    expect((long.stdout as string).endsWith('aEND')).toBe(true)
    expect((long.stdout as string).length + (long.stdoutCut as number)).toBe(700_003)
    const control = await run(
      'process.run',
      script(
        `process.stdout.write('\\u0001'.repeat(400_000)); process.stderr.write('\\u0001'.repeat(400_000))`,
      ),
    )
    expect(JSON.stringify(control).length).toBeLessThan(PLUGIN_MESSAGE_LIMIT_CHARS)
  })

  it("gives the user's environment without the credentials in it", async () => {
    const { run, env } = await setup()
    Object.assign(env, {
      LANG: 'en_US.UTF-8',
      ANTHROPIC_API_KEY: 'k',
      KETTU_PROVIDER_KEY: 'k',
      GITHUB_TOKEN: 'k',
      DATABASE_URL: 'postgres://a:b@c/d',
    })
    const { stdout } = await run('process.run', {
      ...script('console.log(JSON.stringify(process.env))'),
      env: { MINE: 'yes', MY_TOKEN: 'given' },
    })
    const seen = JSON.parse(stdout as string) as Record<string, string>
    expect(seen).toMatchObject({
      LANG: 'en_US.UTF-8',
      HOME: env.HOME,
      MINE: 'yes',
      MY_TOKEN: 'given',
    })
    for (const name of [
      'ANTHROPIC_API_KEY',
      'KETTU_PROVIDER_KEY',
      'GITHUB_TOKEN',
      'DATABASE_URL',
    ]) {
      expect(seen, name).not.toHaveProperty(name)
    }
  })

  it('notes the command line with its secrets masked, and nothing it was given or wrote', async () => {
    const { run, facts } = await setup()
    await run('process.run', {
      ...script('process.stdin.resume()', '--', '--token', 'hunter2hunter2'),
      input: 'typed words',
      env: { SOME: 'value' },
    })
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ kind: 'command' })
    expect(facts[0]!.target).toMatch(/--token <redacted>$/)
    expect(JSON.stringify(facts)).not.toMatch(/hunter2|typed|SOME/)
  })

  it('refuses what is no command', async () => {
    const { run } = await setup()
    await expect(run('process.run', {})).rejects.toThrow(/command/)
    await expect(run('process.run', { command: 'ls', args: 'x' })).rejects.toThrow(/args/)
    await expect(run('process.run', { command: 'ls', args: ['a\0b'] })).rejects.toThrow(/args/)
    await expect(run('process.run', { command: 'ls', env: { 'A=B': 'x' } })).rejects.toThrow(/env/)
    await expect(run('process.run', { command: 'ls', env: { A: 1 } })).rejects.toThrow(/env\.A/)
    await expect(run('process.run', { command: 'ls', timeoutMs: 1e9 })).rejects.toThrow(/timeoutMs/)
    await expect(run('process.run', { command: 'ls', sudo: true })).rejects.toThrow(/sudo/)
  })
})

describe('a program that goes on', () => {
  it('tells what it writes and its end, takes input, and is listed while it runs', async () => {
    const { run, as, told } = await setup()
    const { id, pid } = await run('process.start', {
      ...script(`process.stdin.on('data', (d) => process.stdout.write('got ' + d)).on('end', () => {
        process.stderr.write('bye'); process.exitCode = 4 })`),
    })
    expect(await run('process.list')).toMatchObject([{ id, pid }])
    expect(await as('q')('process.list')).toEqual([])
    await expect(as('q')('process.write', { id, text: 'x' })).rejects.toThrow(/No program/)
    await expect(as('q')('process.kill', { id })).rejects.toThrow(/No program/)
    await run('process.write', { id, text: 'one' })
    await until(() => told.some(({ payload }) => String(payload.text).includes('one')), 'the echo')
    await run('process.write', { id, base64: Buffer.from('two').toString('base64'), end: true })
    await until(() => told.some(({ name }) => name === 'process.exit'), 'the end')
    const output = told.filter(({ name }) => name === 'process.output')
    const of = (stream: string) =>
      output.filter(({ payload }) => payload.stream === stream).map(({ payload }) => payload.text)
    expect(of('stdout').join('')).toBe('got onegot two')
    expect(of('stderr').join('')).toBe('bye')
    expect(told.at(-1)).toEqual({
      pluginId: 'p',
      name: 'process.exit',
      payload: { id, exitCode: 4, signal: null },
    })
    expect(await run('process.list')).toEqual([])
    await expect(run('process.write', { id, text: 'x' })).rejects.toThrow(/No program/)
  })

  it('loses none of a large output, in pieces that cross', async () => {
    const { run, told } = await setup()
    const line = `${'x'.repeat(99)}\n`
    await run(
      'process.start',
      script(`process.stdout.write(${JSON.stringify(line)}.repeat(15_000))`),
    )
    await until(() => told.some(({ name }) => name === 'process.exit'), 'the end')
    const texts = told.flatMap(({ payload }) => (payload.text ? [String(payload.text)] : []))
    expect(texts.join('')).toBe(line.repeat(15_000))
    expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(64 * 1024)
  })

  it.skipIf(windows)('is killed with what it started', async () => {
    const { run, project, told } = await setup()
    const file = path.join(project, 'child.pid')
    const { id } = await run('process.start', {
      command: `trap '' TERM; sleep 600 & echo $! > ${file}; wait; wait`,
      shell: true,
    })
    const child = await pidIn(file)
    await run('process.kill', { id, signal: 'SIGKILL' })
    await until(() => !alive(child), 'the end of the child')
    await until(() => told.some(({ name }) => name === 'process.exit'), 'the end')
    expect(told.at(-1)!.payload).toMatchObject({ id, exitCode: null, signal: 'SIGKILL' })
  })
})

describe('when the plugin stops', () => {
  /** Starts a program with a child, and a grandchild that left the group, and gives their pids. */
  async function family(run: ReturnType<typeof caller>, project: string) {
    const files = ['child', 'grandchild'].map((name) => path.join(project, `${name}.pid`))
    const grandchild = `require('node:fs').writeFileSync(${JSON.stringify(files[1])}, String(process.pid)); ${WAIT}`
    const child = `const { spawn } = require('node:child_process')
      spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: 'ignore' }).unref()
      require('node:fs').writeFileSync(${JSON.stringify(files[0])}, String(process.pid))
      process.on('SIGTERM', () => {})
      ${WAIT}`
    const { pid } = await run<{ pid: number }>(
      'process.start',
      script(
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' })
         ${WAIT}`,
      ),
    )
    return [pid, await pidIn(files[0]!), await pidIn(files[1]!)]
  }

  it('ends every program of its own, down to the last, and none of another', async () => {
    const { run, as, domain, project, added, told } = await setup()
    const mine = await family(run, project)
    const theirs = await family(as('q'), added)
    expect([...mine, ...theirs].every(alive)).toBe(true)
    told.length = 0
    domain.stopped?.('p')
    for (const pid of mine) await until(() => !alive(pid), `the end of ${pid}`)
    expect(theirs.every(alive)).toBe(true)
    expect(told.filter(({ pluginId }) => pluginId === 'p')).toEqual([])
    await domain.dispose?.()
    for (const pid of theirs) await until(() => !alive(pid), `the end of ${pid}`)
  })

  it.skipIf(windows)('ends one that left its group after its starter was gone', async () => {
    const { run, domain, project } = await setup()
    const file = path.join(project, 'daemon.pid')
    // Its own session, and nothing between it and the system, before anything lists it.
    const daemon = `require('node:fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); ${WAIT}`
    await run(
      'process.run',
      script(
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(daemon)}],
          { detached: true, stdio: 'ignore' }).unref()`,
      ),
    )
    const pid = await pidIn(file)
    expect(alive(pid)).toBe(true)
    domain.stopped?.('p')
    await until(() => !alive(pid), 'the end of the daemon')
  })

  /**
   * Leaves its group, its session and its starter, clears its environment and becomes a program of
   * the system, as one that means to stay would. Writes its pid to the file first.
   */
  const runaway = (file: string, first = '') => ({
    command: 'perl',
    args: [
      '-MPOSIX',
      '-e',
      `sub away { fork and return 0; POSIX::setsid(); %ENV = ();
         open F, '>', $_[0]; print F $$; close F; return 1 }
       ${first}
       exit unless away($ARGV[0]); exec '/bin/sleep', '600'`,
      file,
    ],
  })

  it.skipIf(windows)('ends one that did all it could to stay', async () => {
    const { run, domain, project, data } = await setup()
    const file = path.join(project, 'runaway.pid')
    await run('process.run', runaway(file))
    const pid = await pidIn(file)
    expect(alive(pid)).toBe(true)
    domain.stopped?.('p')
    await until(() => !alive(pid), 'the end of the runaway')
    const marks = path.join(data, 'state', 'plugin-programs')
    await until(async () => (await readdir(marks)).length === 0, 'the end of its mark')
  })

  it.skipIf(windows)('ends what a program starts when it is asked to end', async () => {
    const { run, domain, project } = await setup()
    const [file, next] = ['first', 'next'].map((name) => path.join(project, `${name}.pid`))
    const again = `$SIG{TERM} = sub { if (away($ARGV[1])) { exec '/bin/sleep', '600' } exit };
      open F, '>', $ARGV[0]; print F $$; close F; sleep 1 while 1;`
    const { command, args } = runaway(file!, again)
    await run('process.start', { command, args: [...args, next!] })
    const pids = [await pidIn(file!)]
    domain.stopped?.('p')
    pids.push(await pidIn(next!))
    for (const pid of pids) await until(() => !alive(pid), `the end of ${pid}`)
  })

  it.skipIf(windows)('ends what the last run left, and nothing of this one', async () => {
    const { run, project, data, parts } = await setup()
    const [old, now] = ['old', 'now'].map((name) => path.join(project, `${name}.pid`))
    await run('process.run', runaway(old!))
    const left = await pidIn(old!)
    const marks = path.join(data, 'state', 'plugin-programs')
    const [mark] = await readdir(marks)
    // As if the host had crashed an hour ago.
    const then = new Date(Date.now() - 3_600_000)
    await utimes(path.join(marks, mark!), then, then)

    const next = processDomain(() => parts, { graceMs: 300, firstNoteMs: 100 })
    const before = dispose
    dispose = async () => {
      await next.dispose?.()
      await before?.()
    }
    await caller(next, [], RUN, 'q')('process.run', runaway(now!))
    const mine = await pidIn(now!)
    await next.start?.(Promise.resolve())
    await until(() => !alive(left), 'the end of what was left')
    expect(alive(mine)).toBe(true)
    await until(async () => !(await readdir(marks)).includes(mark!), 'the end of its mark')
    expect(await readdir(marks)).toHaveLength(1)
  })

  it.skipIf(windows)('is waited for when Kettu quits at the same moment', async () => {
    const { run, domain, project } = await setup()
    const all = await family(run, project)
    // On quit the scripts stop first, and the host exits once this has resolved.
    const at = Date.now()
    domain.stopped?.('p')
    await domain.dispose?.()
    // The child takes no notice of being asked, so it is killed only after the grace.
    expect(Date.now() - at).toBeGreaterThanOrEqual(290)
    for (const pid of all) await until(() => !alive(pid), `the end of ${pid}`)
  })

  it('ends a command that is still running, and starts none that was asked for before', async () => {
    const { run, domain, loaded, parts, launched } = await setup()
    const running = run('process.run', script(WAIT))
    await until(() => launched.length === 1, 'the start')
    let ready: (() => void) | null = null
    parts.env.ready = () => new Promise((resolve) => (ready = resolve))
    const late = run('process.start', script(WAIT))
    loaded.delete('p')
    domain.stopped?.('p')
    await until(() => ready !== null, 'the wait')
    ready!()
    await expect(late).rejects.toThrow(/stopped/)
    await running
    await until(() => !alive(launched[0]!), 'the end')
    expect(launched).toHaveLength(1)
  })
})
