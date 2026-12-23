// The process trees of what is started for a plugin, by the owner each ends with: its programs with
// its script, and an agent it added with the agent. What a program leaves in its group when it
// exits ends then; what left the group ends with the owner, found by the listings taken meanwhile
// and by two marks it got from the program: a variable in its environment, and an open file.
//
// Each mark covers what the other cannot see. macOS hides the environment of its own programs, such
// as a shell or `sleep`, and Node.js and Python close inherited files. What gets through is one of
// macOS's own programs, started detached from Node.js or Python by a program that then exits.

import { randomUUID } from 'node:crypto'
import {
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import {
  isProcess,
  killSurvivors,
  runTool,
  terminateTrees,
  treeOf,
  type ProcessControl,
  type ProcessId,
  type Terminated,
  type TreeRoot,
} from '../process-tree'

const GRACE_MS = 2_000
const QUIT_GRACE_MS = 1_000
/** How soon a new program's tree is first listed, and how often afterwards. */
const FIRST_NOTE_MS = 1_000
const NOTE_MS = 10_000
const MARKER_NAME = 'KETTU_PLUGIN_PROGRAM'
const MARKER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** How long finding the marks may take: longer on a busy computer, but a quit cannot wait. */
const FIND_MS = 10_000
const QUIT_FIND_MS = 1_500
/** How often what is still marked is looked for after the kill: one may start another meanwhile. */
const LOOKS = 3

export interface KeeperDeps {
  platform: Platform
  control: ProcessControl
  log(level: 'info' | 'warn', message: string): void
  graceMs?: number
  firstNoteMs?: number
  /** Where the files are that programs hold open; without it only the environment marks them. */
  marks?: string
}

export interface KeptTree {
  root: ProcessId
  /** What its tree held when last listed, those that left its group included. */
  members: TreeRoot[]
  exited: boolean
}

/** The tree of a program that has just been started. */
export const keptTree = (root: ProcessId): KeptTree => ({ root, members: [], exited: false })

/** What carries an owner's marks. */
interface Marked {
  found: TreeRoot[]
  /** False when a way to find them failed. */
  sure: boolean
}

/** What was started for one owner. */
interface Owner<T extends KeptTree> {
  /** In the environment of each of its programs, and so of whatever those start. */
  marker: string
  /** The file named after the marker, which its programs inherit open. */
  held: Promise<FileHandle | null> | null
  programs: Map<string, T>
  /** What programs that exited left behind outside their group. */
  left: TreeRoot[]
}

export class ProgramKeeper<T extends KeptTree = KeptTree> {
  protected readonly owners = new Map<string, Owner<T>>()
  private noteTimer: ReturnType<typeof setTimeout> | null = null
  private noteAt = 0
  protected closed = false
  /** What is being ended now, whoever asked for it. */
  private readonly endings = new Set<Promise<unknown>>()

  constructor(protected readonly deps: KeeperDeps) {}

  /** The owner is gone: all it started ends, which this resolves with. */
  async stopped(id: string, { quitting = false }: { quitting?: boolean } = {}): Promise<void> {
    const owner = this.owners.get(id)
    if (!owner) return
    this.owners.delete(id)
    await this.endOwner(owner, quitting)
  }

  /**
   * Ends the programs of every owner; resolves once they are gone or were killed, with those whose
   * owner was stopped just before: on quit the scripts stop first, and the host exits after this.
   */
  async dispose(): Promise<void> {
    this.closed = true
    if (this.noteTimer) clearTimeout(this.noteTimer)
    this.noteTimer = null
    const owners = [...this.owners.values()]
    this.owners.clear()
    for (const owner of owners) void this.endOwner(owner, true)
    await Promise.allSettled([...this.endings])
  }

  /** The variable by which whatever has it in its environment is found again. */
  marker(id: string): Record<string, string> {
    return { [MARKER_NAME]: this.ownerOf(id).marker }
  }

  /** The open file that the owner's next program is to inherit. */
  protected async held(id: string): Promise<number | null> {
    const { marks, platform } = this.deps
    if (marks === undefined || platform === 'win32') return null
    const owner = this.ownerOf(id)
    owner.held ??= openMark(marks, owner.marker).catch((error: Error) => {
      this.deps.log('warn', `Could not mark a plugin's programs: ${error.message}`)
      return null
    })
    return (await owner.held)?.fd ?? null
  }

  /** Ends what the last run's programs left, after a crash or a quit that did not wait. */
  async endLeft(): Promise<void> {
    const { marks } = this.deps
    if (marks === undefined) return
    for (const name of await readdir(marks).catch((): string[] => [])) {
      const file = path.join(marks, name)
      const made = await stat(file).catch(() => null)
      if (!MARKER.test(name) || !made || made.mtimeMs >= performance.timeOrigin) continue
      if (this.closed) return
      if (await this.end([], { marker: name })) await rm(file, { force: true }).catch(() => {})
    }
  }

  /** Takes in a program that was started for the owner. */
  keep(id: string, key: string, program: T): void {
    this.ownerOf(id).programs.set(key, program)
    this.noteLater(this.deps.firstNoteMs ?? FIRST_NOTE_MS)
  }

  /** A program of the owner has exited. */
  forget(id: string, key: string): void {
    const owner = this.owners.get(id)
    const program = owner?.programs.get(key)
    if (!owner || !program) return
    owner.programs.delete(key)
    // Those outside its group go on, as an app it opened does, until the owner is gone.
    owner.left.push(...program.members)
  }

  private ownerOf(id: string): Owner<T> {
    let owner = this.owners.get(id)
    if (!owner) {
      owner = { marker: randomUUID(), held: null, programs: new Map(), left: [] }
      this.owners.set(id, owner)
    }
    return owner
  }

  /** The owner of a program is gone, and the program about to be ended. */
  protected ending?(program: T): void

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
  private async note(programs: readonly KeptTree[]): Promise<void> {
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

  private async endOwner(owner: Owner<T>, quitting: boolean): Promise<void> {
    const programs = [...owner.programs.values()]
    for (const program of programs) this.ending?.(program)
    let ended = false
    try {
      ended = await this.end(programs, { left: owner.left, marker: owner.marker, quitting })
    } catch (error) {
      this.deps.log('warn', `Could not end a plugin's programs: ${(error as Error).message}`)
    }
    const held = await owner.held
    await held?.close().catch(() => {})
    // Otherwise it stays for the next start, which looks again.
    if (held && ended && this.deps.marks !== undefined) {
      await rm(path.join(this.deps.marks, owner.marker), { force: true }).catch(() => {})
    }
  }

  /**
   * Ends the programs with everything they started: asked first, and killed after a moment. False
   * when something may be left.
   */
  protected async end(
    programs: readonly KeptTree[],
    options: { left?: readonly TreeRoot[]; marker?: string | null; quitting?: boolean } = {},
  ): Promise<boolean> {
    const ending = this.endTrees(programs, options)
    this.endings.add(ending)
    try {
      return await ending
    } finally {
      this.endings.delete(ending)
    }
  }

  private async endTrees(
    programs: readonly KeptTree[],
    {
      left = [],
      marker = null,
      quitting = false,
    }: { left?: readonly TreeRoot[]; marker?: string | null; quitting?: boolean },
  ): Promise<boolean> {
    const { control, platform, graceMs = quitting ? QUIT_GRACE_MS : GRACE_MS } = this.deps
    const tools = { quitting }
    const seenAt = Date.now()
    const known: TreeRoot[] = [
      ...programs.flatMap((program) => [
        program.exited ? program.root : { ...program.root, seenAt },
        ...program.members,
      ]),
      ...left,
    ]
    const ask = async (roots: TreeRoot[]): Promise<Terminated | null> =>
      roots.length > 0 ? terminateTrees(control, roots, tools) : null
    const kill = async (asked: Terminated | null): Promise<void> => {
      if (platform === 'win32' || !asked || asked.members.length === 0) return
      await control.delay(graceMs)
      for (const { target, error } of killSurvivors(control, asked)) {
        this.deps.log('warn', `Could not end ${target} of a plugin's programs: ${error}`)
      }
    }
    let marked: Marked = { found: [], sure: true }
    try {
      const first = ask(known)
      // Finding the marks takes seconds on a busy computer, and the known ones do not wait for it.
      const others = async (): Promise<void> => {
        if (marker === null) return
        marked = await this.markedBy(marker, quitting)
        const asked = new Set((await first)?.members.map(({ pid }) => pid))
        await kill(await ask(marked.found.filter(({ pid }) => !asked.has(pid))))
      }
      await Promise.all([first.then(kill), others()])
    } catch (error) {
      // Without a listing the groups are still known.
      this.deps.log('warn', `Could not list a plugin's programs: ${(error as Error).message}`)
      if (platform === 'win32') {
        await control.taskkill(
          programs.map(({ root }) => root.pid),
          tools,
        )
      } else {
        for (const { root, exited } of programs) if (!exited) this.signal(-root.pid, 'SIGKILL')
      }
      return false
    }
    if (platform === 'win32') return true
    if (marker === null || (known.length === 0 && marked.found.length === 0)) return marked.sure
    // A quit cannot look again, so the next start does when there was something to look for.
    if (quitting) return marked.sure && marked.found.length === 0
    for (let look = 0; look < LOOKS; look++) {
      const { found, sure } = await this.markedBy(marker, false)
      if (found.length === 0) return sure
      for (const { pid } of found) this.signal(pid, 'SIGKILL')
      await control.delay(50)
    }
    this.deps.log('warn', "Some of a plugin's programs keep starting again")
    return false
  }

  /**
   * The programs that carry the owner's marks: those that left their group and whose starter exited
   * before it was listed.
   */
  private async markedBy(marker: string, quitting: boolean): Promise<Marked> {
    const { platform, control, marks } = this.deps
    if (platform === 'win32') return { found: [], sure: true }
    const limit = quitting ? QUIT_FIND_MS : FIND_MS
    const file = marks === undefined ? null : path.join(marks, marker)
    const answers = await Promise.allSettled(
      platform === 'linux'
        ? [markedByProc(marker, file)]
        : [markedByPs(marker, limit), ...(file === null ? [] : [holdersOf(file, limit)])],
    )
    const pids = new Set(
      answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : [])),
    )
    pids.delete(process.pid)
    const sure = answers.every(({ status }) => status === 'fulfilled')
    if (pids.size === 0) return { found: [], sure }
    const rows = await control.list({ quitting }).catch(() => null)
    const found = (rows ?? [])
      .filter((row) => pids.has(row.pid))
      .map(({ pid, startedAt }) => ({ pid, startedAt }))
    return { found, sure: sure && rows !== null }
  }

  protected signal(target: number, signal: NodeJS.Signals): void {
    try {
      this.deps.control.kill(target, signal)
    } catch {
      // It has just exited.
    }
  }
}

/** Makes the file and opens it for reading, so that a program can do nothing with it. */
async function openMark(folder: string, marker: string): Promise<FileHandle> {
  const file = path.join(folder, marker)
  await mkdir(folder, { recursive: true })
  await writeFile(file, '')
  return open(file, 'r')
}

async function markedByProc(marker: string, file: string | null): Promise<number[]> {
  const wanted = `${MARKER_NAME}=${marker}`
  const held = file === null ? null : await realpath(file).catch(() => null)
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name))
  const found = await Promise.all(
    pids.map(async (pid) => {
      const env = await readFile(`/proc/${pid}/environ`, 'latin1').catch(() => '')
      if (env.split('\0').includes(wanted)) return true
      if (held === null) return false
      const files = await readdir(`/proc/${pid}/fd`).catch((): string[] => [])
      const links = await Promise.all(
        files.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => null)),
      )
      return links.includes(held)
    }),
  )
  return pids.filter((_, index) => found[index]).map(Number)
}

async function markedByPs(marker: string, limitMs: number): Promise<number[]> {
  const text = await runTool('ps', ['-A', '-E', '-ww', '-o', 'pid=,command='], limitMs)
  const wanted = `${MARKER_NAME}=${marker}`
  return text
    .split('\n')
    .filter((line) => line.includes(wanted))
    .map((line) => Number.parseInt(line, 10))
    .filter(Number.isInteger)
}

/** The programs that hold a file open, by macOS's own `lsof`. */
async function holdersOf(file: string, limitMs: number): Promise<number[]> {
  if (!(await stat(file).catch(() => null))) return []
  const args = ['-w', '-F', 'p', '--', file]
  const text = await runTool('/usr/sbin/lsof', args, limitMs).catch((error: { code?: unknown }) => {
    // It ends with 1 when nobody has the file open.
    if (error.code === 1) return ''
    throw error
  })
  return [...text.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1]))
}
