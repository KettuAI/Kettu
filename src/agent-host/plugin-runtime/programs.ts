// The programs a plugin runs, as the user would from a terminal. Each is started with the user's
// environment without its keys, and everything it started ends with it, or with the plugin at the
// latest: what stays in its group when it exits, and what left the group once the plugin stops.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { findCommand, isExecutableFile, needsShell, type Env } from '../find-command'
import type { AgentTrees } from '../agent-trees'
import {
  isProcess,
  killSurvivors,
  runTool,
  terminateTrees,
  treeOf,
  type ProcessControl,
  type ProcessId,
  type TreeRoot,
} from '../process-tree'
import { ChildOutputDecoder } from '../stderr-decode'
import { spawnWords } from '../windows-batch'
import { programEnv, withPluginEnv } from './program-env'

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
const GRACE_MS = 2_000
const QUIT_GRACE_MS = 1_000
/** How soon a new program's tree is first listed, and how often afterwards. */
const FIRST_NOTE_MS = 1_000
const NOTE_MS = 10_000
const MARKER_NAME = 'KETTU_PLUGIN_PROGRAM'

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

export interface ProgramsDeps {
  platform: Platform
  control: ProcessControl
  trees: Pick<AgentTrees, 'launched' | 'active' | 'reap'>
  /** The user's own environment, once it is known; it may hold credentials. */
  env(): Promise<Env>
  tell<K extends keyof ProgramEvents>(pluginId: string, name: K, payload: ProgramEvents[K]): void
  /** Whether the plugin's script is loaded. */
  loaded(pluginId: string): boolean
  log(level: 'info' | 'warn', message: string): void
  graceMs?: number
  firstNoteMs?: number
}

interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
}

interface Program {
  id: string
  pluginId: string
  line: string
  child: ChildProcess
  root: ProcessId
  startedAt: number
  /** What its tree held when last listed, those that left its group included. */
  members: TreeRoot[]
  exited: boolean
  /** When it last wrote something. */
  readAt: number
  /** Whether `process.list` names it and its events are told. */
  kept: boolean
}

/** What a plugin has started since its script was loaded. */
interface Owner {
  /** In the environment of each of its programs, and so of whatever those start. */
  marker: string
  programs: Map<string, Program>
  /** What programs that exited left behind outside their group. */
  left: TreeRoot[]
}

export class PluginPrograms {
  private readonly owners = new Map<string, Owner>()
  private noteTimer: ReturnType<typeof setTimeout> | null = null
  private noteAt = 0
  private closed = false

  constructor(private readonly deps: ProgramsDeps) {}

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

  /** The plugin's script is gone: all it started ends. */
  stopped(pluginId: string): void {
    const owner = this.owners.get(pluginId)
    if (!owner) return
    this.owners.delete(pluginId)
    void this.endOwner(owner, false)
  }

  /** Ends every plugin's programs; resolves once they are gone or were killed. */
  async dispose(): Promise<void> {
    this.closed = true
    if (this.noteTimer) clearTimeout(this.noteTimer)
    this.noteTimer = null
    const owners = [...this.owners.values()]
    this.owners.clear()
    await Promise.all(owners.map((owner) => this.endOwner(owner, true)))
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
  ): Promise<Program> {
    const { platform } = this.deps
    const base = programEnv(await this.deps.env())
    const env = withPluginEnv(base, request.env, platform)
    const words = await this.words(request, env)
    if (!(await stat(request.cwd).catch(() => null))?.isDirectory()) {
      throw new Error('There is no folder at cwd')
    }
    if (this.closed) throw new Error('Kettu is quitting')
    still()
    let owner = this.owners.get(pluginId)
    if (!owner) {
      owner = { marker: randomUUID(), programs: new Map(), left: [] }
      this.owners.set(pluginId, owner)
    }
    const child = spawn(words.file, words.args, {
      cwd: request.cwd,
      env: { ...env, [MARKER_NAME]: owner.marker },
      stdio: ['pipe', 'pipe', 'pipe'],
      // A group of its own on macOS and Linux, so that all of it can be signalled.
      detached: platform !== 'win32',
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
    const startedAt = Date.now()
    const program: Program = {
      id: randomUUID(),
      pluginId,
      line: request.line,
      child,
      root: { pid, startedAt },
      startedAt,
      members: [],
      exited: false,
      readAt: startedAt,
      kept,
    }
    owner.programs.set(program.id, program)
    this.deps.trees.launched(program.root)
    this.noteLater(this.deps.firstNoteMs ?? FIRST_NOTE_MS)
    return program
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

  /** Resolves once the program exited, what it left in its group was ended and its output read. */
  private ended(program: Program): Promise<Exit> {
    const { child } = program
    return new Promise((resolve) => {
      let exit: Exit = { code: null, signal: null }
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = (): void => {
        if (timer) clearTimeout(timer)
        child.stdout?.destroy()
        child.stderr?.destroy()
        this.forget(program)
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
      })
      child.once('close', done)
    })
  }

  private forget(program: Program): void {
    const owner = this.owners.get(program.pluginId)
    if (!owner?.programs.delete(program.id)) return
    // Those outside its group go on, as an app it opened does, until the plugin stops.
    owner.left.push(...program.members)
  }

  private noteLater(ms: number): void {
    // A listing takes seconds on Windows, where taskkill finds the tree by itself.
    if (this.closed || this.deps.platform === 'win32') return
    const at = Date.now() + ms
    if (this.noteTimer) {
      if (this.noteAt <= at) return
      clearTimeout(this.noteTimer)
    }
    this.noteAt = at
    this.noteTimer = setTimeout(() => {
      this.noteTimer = null
      const programs = [...this.owners.values()].flatMap(({ programs }) => [...programs.values()])
      if (programs.length === 0) return
      void this.note(programs).finally(() => this.noteLater(NOTE_MS))
    }, ms)
    this.noteTimer.unref?.()
  }

  /** Lists what the programs started, so that it is found even once those between have exited. */
  private async note(programs: readonly Program[]): Promise<void> {
    const { control, platform } = this.deps
    const rows = await control.list().catch(() => null)
    if (!rows) return
    const seenAt = Date.now()
    for (const owner of this.owners.values()) {
      owner.left = owner.left.filter((id) => rows.some((row) => isProcess(row, id)))
    }
    for (const program of programs) {
      const root: TreeRoot = program.exited ? program.root : { ...program.root, seenAt }
      const found = new Map(
        [root, ...program.members]
          .flatMap((from) => treeOf(rows, from, platform))
          .filter((row) => row.pid !== program.root.pid)
          .map((row) => [row.pid, row]),
      )
      program.members = [...found.values()].map(({ pid, startedAt }) => ({
        pid,
        startedAt,
        seenAt,
      }))
    }
  }

  private async endOwner(owner: Owner, quitting: boolean): Promise<void> {
    const programs = [...owner.programs.values()]
    for (const program of programs) program.kept = false
    try {
      await this.end(programs, { left: owner.left, marker: owner.marker, quitting })
    } catch (error) {
      this.deps.log('warn', `Could not end a plugin's programs: ${(error as Error).message}`)
    }
  }

  /** Ends the programs with everything they started: asked first, and killed after a moment. */
  private async end(
    programs: readonly Program[],
    {
      left = [],
      marker = null,
      quitting = false,
    }: { left?: readonly TreeRoot[]; marker?: string | null; quitting?: boolean } = {},
  ): Promise<void> {
    const { control, platform, graceMs = quitting ? QUIT_GRACE_MS : GRACE_MS } = this.deps
    const tools = { quitting }
    const seenAt = Date.now()
    const roots: TreeRoot[] = [
      ...programs.flatMap((program) => [
        program.exited ? program.root : { ...program.root, seenAt },
        ...program.members,
      ]),
      ...left,
      ...(marker === null ? [] : await this.marked(marker, quitting)),
    ]
    if (roots.length === 0) return
    let terminated
    try {
      terminated = await terminateTrees(control, roots, tools)
    } catch (error) {
      // Without a listing the groups are still known.
      this.deps.log('warn', `Could not list a plugin's programs: ${(error as Error).message}`)
      if (platform === 'win32')
        return control.taskkill(
          programs.map(({ root }) => root.pid),
          tools,
        )
      for (const { root, exited } of programs) if (!exited) this.signal(-root.pid, 'SIGKILL')
      return
    }
    if (platform === 'win32' || terminated.members.length === 0) return
    await control.delay(graceMs)
    for (const { target, error } of killSurvivors(control, terminated)) {
      this.deps.log('warn', `Could not end ${target} of a plugin's programs: ${error}`)
    }
  }

  /**
   * The programs that carry the plugin's marker in their environment: those that left their group
   * and whose starter exited before it was listed. macOS shows it for any but its own programs.
   */
  private async marked(marker: string, quitting: boolean): Promise<TreeRoot[]> {
    const { platform, control } = this.deps
    if (platform === 'win32') return []
    const pids = await (platform === 'linux' ? markedByProc(marker) : markedByPs(marker)).catch(
      (): number[] => [],
    )
    if (pids.length === 0) return []
    const rows = await control.list({ quitting }).catch(() => [])
    return rows
      .filter((row) => pids.includes(row.pid) && row.pid !== process.pid)
      .map(({ pid, startedAt }) => ({ pid, startedAt }))
  }

  private signal(target: number, signal: NodeJS.Signals): void {
    try {
      this.deps.control.kill(target, signal)
    } catch {
      // It has just exited.
    }
  }
}

async function markedByProc(marker: string): Promise<number[]> {
  const wanted = `${MARKER_NAME}=${marker}`
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name))
  const found = await Promise.all(
    pids.map(async (pid) => {
      const env = await readFile(`/proc/${pid}/environ`, 'latin1').catch(() => '')
      return env.split('\0').includes(wanted)
    }),
  )
  return pids.filter((_, index) => found[index]).map(Number)
}

async function markedByPs(marker: string): Promise<number[]> {
  const text = await runTool('ps', ['-A', '-E', '-ww', '-o', 'pid=,command='], 1_500)
  const wanted = `${MARKER_NAME}=${marker}`
  return text
    .split('\n')
    .filter((line) => line.includes(wanted))
    .map((line) => Number.parseInt(line, 10))
    .filter(Number.isInteger)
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
    private readonly child: ChildProcess,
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
