// The programs a plugin runs, as the user would from a terminal. Each is started with the user's
// environment without its keys, and everything it started ends with it, or with the plugin at the
// latest: what stays in its group when it exits, and what left the group once the plugin stops.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { findCommand, isExecutableFile, needsShell, type Env } from '../find-command'
import type { AgentTrees } from '../agent-trees'
import { terminateTrees, type ProcessId } from '../process-tree'
import { ChildOutputDecoder } from '../stderr-decode'
import { spawnWords } from '../windows-batch'
import { openApp, type ProgramChild } from './open-app'
import { programEnv, withPluginEnv } from './program-env'
import { ProgramKeeper, type KeeperDeps, type KeptTree } from './program-keeper'

/** What `process.run` keeps of each stream: its end, in characters. */
export const RUN_OUTPUT_CHARS = 256 * 1024
/** The same as JSON, where a control character takes six. */
const RUN_JSON_CHARS = 480_000
/** The most of one `process.output` event, in characters. */
export const OUTPUT_CHUNK_CHARS = 64 * 1024
/** Output waiting to be told beyond this makes the program wait. */
const PENDING_CHARS = 512 * 1024
const FLUSH_MS = 100
/** What is sent to the program and not read by it yet, at most. */
const INPUT_WAITING_BYTES = 4 * 1024 * 1024
/** After the program exits: how long its last output is waited for. */
const CLOSE_MS = 1_000
/** The longest that wait may be, also while whoever reads the output has paused it. */
export const DRAIN_MS = 5_000

export type OutputStream = 'stdout' | 'stderr'
export type ProgramSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGKILL'

export interface ProgramRequest {
  command: string
  args: readonly string[]
  /** The whole of `command` is a line for the system's shell. */
  shell: boolean
  cwd: string
  env: Readonly<Record<string, string>>
  /** The command line as it may be shown, with its secrets masked. */
  line: string
}

/** A program whose input and output the caller has: one of the plugin's own. */
export interface AttachedProgram {
  readonly pid: number
  readonly stdin: ProgramChild['stdin']
  /** Makes it wait before it writes more, or go on. */
  hold(held: boolean): void
  /** Ends it with what it started, and nothing else of the plugin's. */
  end(): Promise<void>
  /** Resolves once it has ended and what it wrote was read, `DRAIN_MS` after its end at most. */
  readonly ended: Promise<ProgramExit>
}

/** How a program ended; neither is known of an app that macOS started. */
export interface ProgramExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface RunResult {
  /** Null when a signal ended it. */
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  stdout: string
  stderr: string
  /** How many characters were left out of the start of each. */
  stdoutCut: number
  stderrCut: number
  durationMs: number
}

export interface RunningProgram {
  id: string
  pid: number
  command: string
  startedAt: number
}

export interface ProgramEvents {
  'process.output': { id: string; stream: OutputStream; text: string }
  'process.exit': { id: string; exitCode: number | null; signal: string | null }
}

export interface ProgramsDeps extends KeeperDeps {
  trees: Pick<AgentTrees, 'launched' | 'active' | 'reap'>
  /** The user's own environment, once it is known; it may hold credentials. */
  env(): Promise<Env>
  tell<K extends keyof ProgramEvents>(pluginId: string, name: K, payload: ProgramEvents[K]): void
  /** Whether the plugin's script is loaded. */
  loaded(pluginId: string): boolean
}

interface Program extends KeptTree {
  id: string
  pluginId: string
  line: string
  child: ProgramChild
  startedAt: number
  /** When it last wrote something. */
  readAt: number
  /** Whether `process.list` names it and its events are told. */
  kept: boolean
}

export class PluginPrograms extends ProgramKeeper<Program> {
  constructor(protected override readonly deps: ProgramsDeps) {
    super(deps)
  }

  /** Runs a program to its end, which comes after `timeoutMs` at the latest. */
  async run(
    pluginId: string,
    request: ProgramRequest,
    options: { input: Buffer | null; timeoutMs: number },
    still: () => void,
  ): Promise<RunResult> {
    const program = await this.spawn(pluginId, request, false, still)
    const { child } = program
    const out = { stdout: new Tail(), stderr: new Tail() }
    for (const stream of ['stdout', 'stderr'] as const) {
      this.read(program, stream, (text) => out[stream].push(text))
    }
    child.stdin?.end(options.input ?? undefined)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void this.end([program])
    }, options.timeoutMs)
    const { code, signal } = await this.ended(program).finally(() => clearTimeout(timer))
    const stdout = out.stdout.take()
    const stderr = out.stderr.take()
    return {
      exitCode: code,
      signal,
      timedOut,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutCut: stdout.cut,
      stderrCut: stderr.cut,
      durationMs: Date.now() - program.startedAt,
    }
  }

  /** Starts a program that goes on; what it writes and its end are told as events. */
  async start(
    pluginId: string,
    request: ProgramRequest,
    still: () => void,
  ): Promise<{ id: string; pid: number }> {
    const program = await this.spawn(pluginId, request, true, still)
    const output = new Output(
      (stream, text) => {
        // Told to the script that started it, and not to one loaded after it.
        if (!program.kept) return
        this.deps.tell(pluginId, 'process.output', { id: program.id, stream, text })
      },
      () => this.deps.loaded(pluginId),
      program.child,
    )
    for (const stream of ['stdout', 'stderr'] as const) {
      this.read(program, stream, (text) => output.push(stream, text))
    }
    void this.ended(program).then(({ code, signal }) =>
      output.finish(() => {
        if (!program.kept) return
        this.deps.tell(pluginId, 'process.exit', { id: program.id, exitCode: code, signal })
      }),
    )
    return { id: program.id, pid: program.root.pid }
  }

  /**
   * Starts a program that was checked, by its path, and hands over what it writes. With `app` it
   * is an app of macOS, which the system starts and Kettu does not.
   */
  async attach(
    pluginId: string,
    request: { file: string; app: boolean; cwd: string },
    take: Record<OutputStream, (text: string) => void>,
    still: () => void,
  ): Promise<AttachedProgram> {
    const { file, app, cwd } = request
    const line = path.basename(file)
    const program = await this.spawn(
      pluginId,
      { command: file, args: [], shell: false, cwd, env: {}, line },
      false,
      still,
      app,
    )
    const { child } = program
    for (const stream of ['stdout', 'stderr'] as const) this.read(program, stream, take[stream])
    return {
      pid: program.root.pid,
      stdin: child.stdin,
      hold: (held) => {
        if (held) child.stdout?.pause()
        else child.stdout?.resume()
      },
      end: async () => {
        await this.end([program])
      },
      ended: this.ended(program),
    }
  }

  /** Sends `bytes` to a running program, and with `end` tells it that no more comes. */
  write(pluginId: string, id: string, bytes: Buffer | null, end: boolean): void {
    const { child } = this.running(pluginId, id)
    const { stdin } = child
    if (!stdin?.writable) throw new Error('The program does not take input any more')
    if (stdin.writableLength + (bytes?.length ?? 0) > INPUT_WAITING_BYTES) {
      throw new Error('The program has not read what it was sent; wait for it before sending more')
    }
    if (bytes && bytes.length > 0) stdin.write(bytes)
    if (end) stdin.end()
  }

  /** Sends a signal to a running program and what it started; on Windows any of them ends it. */
  async kill(pluginId: string, id: string, signal: ProgramSignal): Promise<void> {
    const program = this.running(pluginId, id)
    if (this.deps.platform === 'win32') return this.deps.control.taskkill([program.root.pid])
    if (signal === 'SIGTERM') {
      // With those that left its group. One that takes no notice goes on until it is killed.
      const root = { ...program.root, seenAt: Date.now() }
      await terminateTrees(this.deps.control, [root, ...program.members]).catch(() =>
        this.signal(-program.root.pid, signal),
      )
      return
    }
    this.signal(-program.root.pid, signal)
    if (signal === 'SIGKILL') await this.end([program])
  }

  list(pluginId: string): RunningProgram[] {
    return [...(this.owners.get(pluginId)?.programs.values() ?? [])]
      .filter((program) => program.kept && !program.exited)
      .map(({ id, root, line, startedAt }) => ({ id, pid: root.pid, command: line, startedAt }))
  }

  protected override ending(program: Program): void {
    program.kept = false
    program.child.stdout?.resume()
    program.child.stderr?.resume()
  }

  private running(pluginId: string, id: string): Program {
    const program = this.owners.get(pluginId)?.programs.get(id)
    if (!program?.kept || program.exited)
      throw new Error('No program of this plugin runs by this id')
    return program
  }

  /** Starts the program; `still` throws once the plugin was stopped. */
  private async spawn(
    pluginId: string,
    request: ProgramRequest,
    kept: boolean,
    still: () => void,
    app = false,
  ): Promise<Program> {
    const { platform } = this.deps
    const base = programEnv(await this.deps.env())
    const env = withPluginEnv(base, request.env, platform)
    const words = app ? null : await this.words(request, env)
    if (!(await stat(request.cwd).catch(() => null))?.isDirectory()) {
      throw new Error('There is no folder at cwd')
    }
    const wanted = (): void => {
      if (this.closed) throw new Error('Kettu is quitting')
      still()
    }
    wanted()
    const marked = { ...env, ...this.marker(pluginId) }
    const owner = this.owners.get(pluginId)
    const held = words ? await this.held(pluginId) : null
    wanted()
    // The file is closed with its owner, and its number may stand for another by now.
    if (this.owners.get(pluginId) !== owner) throw new Error('The plugin was stopped')
    const { child, root } = words
      ? await this.launch(words, request.cwd, marked, held)
      : await openApp(request.command, {
          env: marked,
          control: this.deps.control,
          still: wanted,
        })
    const { startedAt } = root
    const program: Program = {
      id: randomUUID(),
      pluginId,
      line: request.line,
      child,
      root,
      startedAt,
      members: [],
      exited: false,
      readAt: startedAt,
      kept,
    }
    this.deps.trees.launched(program.root)
    if (this.owners.get(pluginId) !== owner) {
      // Stopped while the system was still starting it, so nobody else ends it.
      void this.ended(program)
      await this.end([program], { marker: owner?.marker, quitting: this.closed })
      throw new Error('The plugin was stopped')
    }
    this.keep(pluginId, program.id, program)
    return program
  }

  private async launch(
    words: { file: string; args: string[]; windowsVerbatimArguments: boolean },
    cwd: string,
    env: Env,
    held: number | null,
  ): Promise<{ child: ProgramChild; root: ProcessId }> {
    const child = spawn(words.file, words.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', ...(held === null ? [] : [held])],
      // A group of its own on macOS and Linux, so that all of it can be signalled.
      detached: this.deps.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: words.windowsVerbatimArguments,
    })
    // A program that closes its input early makes the write fail, which is no error of the plugin's.
    child.stdin?.on('error', () => {})
    const { pid } = child
    if (pid === undefined) {
      const error = await new Promise<NodeJS.ErrnoException>((resolve) =>
        child.once('error', resolve),
      )
      throw new Error(`The program could not be started (${error.code ?? 'unknown error'})`)
    }
    child.on('error', () => {})
    return { child, root: { pid, startedAt: Date.now() } }
  }

  /** What to spawn: the program itself, a Windows script through cmd.exe, or the system's shell. */
  private async words(
    { command, args, shell, cwd }: ProgramRequest,
    env: Env,
  ): Promise<{ file: string; args: string[]; windowsVerbatimArguments: boolean }> {
    const { platform } = this.deps
    if (shell) {
      if (platform !== 'win32') {
        return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false }
      }
      const { file } = spawnWords('cmd', [], true)
      return { file, args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true }
    }
    const p = platform === 'win32' ? path.win32 : path.posix
    // Named by a path it is looked for from the folder it runs in, as a terminal does.
    const named = /\//.test(command) || (platform === 'win32' && command.includes('\\'))
    const file = await findCommand(named ? p.resolve(cwd, command) : command, {
      platform,
      env,
      isExecutable: (at) => isExecutableFile(at, platform),
    })
    if (!file) {
      throw new Error(
        `There is no program ${command.slice(0, 200)}: name one that a terminal finds, or give its path. A line for the shell needs shell: true`,
      )
    }
    return spawnWords(file, args, needsShell(file, platform))
  }

  private read(program: Program, stream: OutputStream, take: (text: string) => void): void {
    const decoder = new ChildOutputDecoder({ platform: this.deps.platform })
    const from = program.child[stream]
    from?.on('data', (chunk: Buffer) => {
      this.deps.trees.active(program.root)
      program.readAt = Date.now()
      const text = decoder.push(chunk)
      if (text !== '') take(text)
    })
    from?.once('end', () => {
      const text = decoder.flush()
      if (text !== '') take(text)
    })
    from?.on('error', () => {})
  }

  /**
   * Resolves once the program exited, what it left in its group was ended and its output read, or
   * `DRAIN_MS` after the exit.
   */
  private ended(program: Program): Promise<ProgramExit> {
    const { child } = program
    return new Promise((resolve) => {
      let exit: ProgramExit = { code: null, signal: null }
      let timer: ReturnType<typeof setTimeout> | null = null
      let last: ReturnType<typeof setTimeout> | null = null
      const done = (): void => {
        if (timer) clearTimeout(timer)
        if (last) clearTimeout(last)
        child.stdout?.destroy()
        child.stderr?.destroy()
        this.forget(program.pluginId, program.id)
        resolve(exit)
      }
      child.once('exit', (code, signal) => {
        exit = { code, signal }
        program.exited = true
        // What it left in its group holds its output open.
        void this.deps.trees.reap(program.root, "a plugin's program")
        // What left the group may hold it open for good: the wait ends once nothing more comes.
        const wait = (): void => {
          const held = child.stdout?.isPaused() || child.stderr?.isPaused()
          if (!held && Date.now() - Math.max(program.readAt, exitedAt) >= CLOSE_MS) return done()
          timer = setTimeout(wait, CLOSE_MS)
        }
        const exitedAt = Date.now()
        timer = setTimeout(wait, CLOSE_MS)
        last = setTimeout(() => {
          this.deps.log('warn', "A plugin's program exited and its last output was not all read")
          done()
        }, DRAIN_MS)
      })
      child.once('close', done)
    })
  }
}

/** The end of a stream, with how much was before it. */
class Tail {
  private text = ''
  private cut = 0

  push(more: string): void {
    this.text += more
    // Cut in steps, so that a long output is not copied for every chunk.
    if (this.text.length > 2 * RUN_OUTPUT_CHARS) this.keep(RUN_OUTPUT_CHARS)
  }

  take(): { text: string; cut: number } {
    if (this.text.length > RUN_OUTPUT_CHARS) this.keep(RUN_OUTPUT_CHARS)
    while (JSON.stringify(this.text).length > RUN_JSON_CHARS) {
      this.keep(Math.floor(this.text.length / 2))
    }
    return { text: this.text, cut: this.cut }
  }

  private keep(chars: number): void {
    let from = this.text.length - chars
    // Not between the two halves of a character.
    if (/[\uDC00-\uDFFF]/.test(this.text[from] ?? '')) from++
    this.cut += from
    this.text = this.text.slice(from)
  }
}

/** Merges what a program writes into an event every moment, in the order it was written. */
class Output {
  private waiting: { stream: OutputStream; text: string }[] = []
  private chars = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private onEmpty: (() => void) | null = null

  constructor(
    private readonly tell: (stream: OutputStream, text: string) => void,
    private readonly loaded: () => boolean,
    private readonly child: ProgramChild,
  ) {}

  push(stream: OutputStream, text: string): void {
    const last = this.waiting.at(-1)
    if (last?.stream === stream) last.text += text
    else this.waiting.push({ stream, text })
    this.chars += text.length
    if (this.chars > PENDING_CHARS) {
      this.child.stdout?.pause()
      this.child.stderr?.pause()
    }
    this.later()
  }

  /** Calls `then` once all that was written is told. */
  finish(then: () => void): void {
    this.onEmpty = then
    this.later()
  }

  private later(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null
      this.flush()
    }, FLUSH_MS)
  }

  private flush(): void {
    // Its script may start a program while it is still being loaded, and hears nothing before.
    if (!this.loaded() && this.child.exitCode === null && this.child.signalCode === null) {
      return this.later()
    }
    let left = PENDING_CHARS / 2
    while (left > 0 && this.waiting.length > 0) {
      const first = this.waiting[0]!
      let end = Math.min(OUTPUT_CHUNK_CHARS, first.text.length)
      if (end < first.text.length && /[\uD800-\uDBFF]/.test(first.text[end - 1]!)) end++
      const text = first.text.slice(0, end)
      first.text = first.text.slice(end)
      if (first.text === '') this.waiting.shift()
      this.chars -= text.length
      left -= text.length
      this.tell(first.stream, text)
    }
    if (this.chars <= PENDING_CHARS / 2) {
      this.child.stdout?.resume()
      this.child.stderr?.resume()
    }
    if (this.waiting.length > 0) return this.later()
    this.onEmpty?.()
    this.onEmpty = null
  }
}
