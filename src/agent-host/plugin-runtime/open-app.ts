// Starts an app on macOS as the system does when the user opens it. A process Kettu starts itself
// counts as Kettu there: it would capture the screen with the permission the user gave Kettu. One
// that is opened answers for itself, and is asked about by its own name.
//
// `open` starts it, waits for its end and connects its input and output to named pipes. It says
// neither which process it started nor how it ended, so the process comes from the system's own
// list of apps, by the path of the bundle and by not having been there before.

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { close, constants, open } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { Socket } from 'node:net'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { Env } from '../find-command'
import { runTool, type ProcessControl, type ProcessId } from '../process-tree'
import {
  makeProgramFolder,
  PIPE_NAMES,
  removeOnceOpen,
  removeProgramFolder,
} from './program-folders'

/** A started program, as `child_process` gives one and as an opened app is made to look. */
export interface ProgramChild {
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  /** Null while it runs; for an app they stay that. */
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  on(event: 'error', listener: (error: Error) => void): unknown
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  once(event: 'close', listener: () => void): unknown
}

const OPEN = '/usr/bin/open'
const APPS = '/usr/bin/lsappinfo'
const TOOL_MS = 5_000
/** How soon an app is looked for again: often at first, and seldom while the user is asked. */
const LOOK_MS = 60
const LOOK_LATER_MS = 1_000
const LOOK_OFTEN = 50
/** How long an app the user agreed to late is still looked for, once nobody waits for it. */
const LATE_MS = 60_000
const OPEN_ERROR_CHARS = 2_000

/** The apps that run from a bundle, by the pid the system gives for each. */
export async function appsAt(bundle: string): Promise<number[]> {
  const wanted = bundle.normalize('NFC')
  const list = await runTool(APPS, ['list'], TOOL_MS)
  return list.split(/^(?=\s*\d+\) ")/m).flatMap((app) => {
    // Written as it is, quotes in the name included, so the line's end says where it ends.
    const at = /^\s*bundle path="(.*)"\s*$/m.exec(app)?.[1]
    const pid = /^\s*pid = (\d+)/m.exec(app)?.[1]
    return at?.normalize('NFC') === wanted && pid ? [Number(pid)] : []
  })
}

/** An opened app, whose end is known and whose exit code is not. */
class OpenedApp extends EventEmitter implements ProgramChild {
  readonly exitCode = null
  readonly signalCode = null

  constructor(
    readonly stdin: Writable,
    readonly stdout: Readable,
    readonly stderr: Readable,
  ) {
    super()
  }
}

const openFd = (file: string, flags: number): Promise<number> =>
  new Promise((resolve, reject) =>
    open(file, flags | constants.O_NONBLOCK, (error, fd) => (error ? reject(error) : resolve(fd))),
  )

const closeFd = (fd: number): void => close(fd, () => {})

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The two ends of a named pipe. Each is held here until the app has gone, so none sees an end. */
interface Pipe {
  read: number
  write: number
}

async function pipeAt(file: string): Promise<Pipe> {
  const read = await openFd(file, constants.O_RDONLY)
  try {
    return { read, write: await openFd(file, constants.O_WRONLY) }
  } catch (error) {
    closeFd(read)
    throw error
  }
}

export interface OpenAppOptions {
  env: Env
  control: ProcessControl
  /** Throws once nobody wants the app any more. */
  still(): void
}

/**
 * Opens the app at `bundle` and resolves once the system started it, which can be a while: the
 * user may be asked first. Rejects when it was not started, with what the system said.
 */
export async function openApp(
  bundle: string,
  { env, control, still }: OpenAppOptions,
): Promise<{ child: ProgramChild; root: ProcessId }> {
  const app = await realpath(bundle)
  const before = new Set(await appsAt(app))
  const folder = await makeProgramFolder()
  const names = PIPE_NAMES.map((name) => path.join(folder, name))
  const pipes: Pipe[] = []
  try {
    await runTool('/usr/bin/mkfifo', ['-m', '600', ...names], TOOL_MS)
    for (const name of names) pipes.push(await pipeAt(name))
    still()
  } catch (error) {
    for (const { read, write } of pipes) for (const fd of [read, write]) closeFd(fd)
    await removeProgramFolder(folder)
    throw error
  }
  const [input, output, errors] = pipes as [Pipe, Pipe, Pipe]
  const child = new OpenedApp(
    new Socket({ fd: input.write, readable: false, writable: true }),
    new Socket({ fd: output.read, readable: true, writable: false }),
    new Socket({ fd: errors.read, readable: true, writable: false }),
  )
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {})
  const [inName, outName, errName] = names as [string, string, string]
  const opener = spawn(
    OPEN,
    ['-n', '-g', '-W', '-i', inName, '-o', outName, '--stderr', errName, '-a', app],
    { env, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let said = ''
  opener.stderr.setEncoding('utf8').on('data', (text: string) => {
    if (said.length < OPEN_ERROR_CHARS) said += text
  })
  const opened = new Promise<number | null>((resolve) => {
    opener.once('error', (error) => {
      said ||= error.message
      resolve(null)
    })
    opener.once('close', (code) => resolve(code))
  })
  let open = true
  void opened.then(() => {
    open = false
  })
  /** Lets go of the pipes: what was written and not read yet still comes. */
  const release = (): void => {
    for (const fd of [input.read, output.write, errors.write]) closeFd(fd)
    child.stdin.destroy()
    void removeProgramFolder(folder)
  }
  const find = async (): Promise<number | null> =>
    (await appsAt(app).catch(() => [])).find((pid) => !before.has(pid)) ?? null
  const kill = (pid: number): void => {
    try {
      control.kill(pid, 'SIGKILL')
    } catch {
      // It has just ended.
    }
  }

  let pid: number | null = null
  try {
    for (let looks = 0; pid === null; looks++) {
      const ended = !open
      pid = await find()
      if (pid !== null) break
      // One that ended before it was found has not been seen at all.
      if (ended) throw new OpenFailure(said)
      still()
      await Promise.race([opened, delay(looks < LOOK_OFTEN ? LOOK_MS : LOOK_LATER_MS)])
    }
    still()
  } catch (error) {
    if (pid !== null) kill(pid)
    release()
    child.stdout.destroy()
    child.stderr.destroy()
    if (pid === null && open) void endLate(find, kill, () => opener.kill())
    throw error
  }

  const found = pid
  // Not left to the end of the app: when Kettu quits, nothing is done after it.
  void removeOnceOpen(folder, found)
  const rows = await control.list().catch(() => [])
  const startedAt = rows.find((row) => row.pid === found)?.startedAt ?? Date.now()
  void opened.then(async () => {
    // Whoever gets the app listens by then, also to one that ended just now.
    await delay(0)
    // Were `open` ended by something else, the app would go on.
    while (alive(control, found)) await delay(LOOK_LATER_MS)
    release()
    // No `close` follows: macOS does not tell the reader of a named pipe that its last writer has
    // gone, so whoever reads stops once nothing more comes.
    child.emit('exit', null, null)
  })
  return { child, root: { pid: found, startedAt } }
}

/** The system did not start the app; the message is its own. */
export class OpenFailure extends Error {}

function alive(control: ProcessControl, pid: number): boolean {
  try {
    control.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The user may still agree to an app nobody waits for any more: it is ended as it appears. */
async function endLate(
  find: () => Promise<number | null>,
  kill: (pid: number) => void,
  stop: () => void,
): Promise<void> {
  const until = Date.now() + LATE_MS
  while (Date.now() < until) {
    const pid = await find()
    if (pid !== null) {
      kill(pid)
      break
    }
    await delay(LOOK_LATER_MS)
  }
  stop()
}
