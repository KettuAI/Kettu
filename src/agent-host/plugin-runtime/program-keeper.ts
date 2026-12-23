// The process trees of what is started for a plugin, by the owner each ends with: its programs with
// its script, and an agent it added with the agent. What a program leaves in its group when it
// exits ends then; what left the group ends with the owner, found by the listings taken meanwhile
// and by the marker in its environment.

import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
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

const GRACE_MS = 2_000
const QUIT_GRACE_MS = 1_000
/** How soon a new program's tree is first listed, and how often afterwards. */
const FIRST_NOTE_MS = 1_000
const NOTE_MS = 10_000
const MARKER_NAME = 'KETTU_PLUGIN_PROGRAM'

export interface KeeperDeps {
  platform: Platform
  control: ProcessControl
  log(level: 'info' | 'warn', message: string): void
  graceMs?: number
  firstNoteMs?: number
}

export interface KeptTree {
  root: ProcessId
  /** What its tree held when last listed, those that left its group included. */
  members: TreeRoot[]
  exited: boolean
}

/** The tree of a program that has just been started. */
export const keptTree = (root: ProcessId): KeptTree => ({ root, members: [], exited: false })

/** What was started for one owner. */
interface Owner<T extends KeptTree> {
  /** In the environment of each of its programs, and so of whatever those start. */
  marker: string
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
  private readonly endings = new Set<Promise<void>>()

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
      owner = { marker: randomUUID(), programs: new Map(), left: [] }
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
    try {
      await this.end(programs, { left: owner.left, marker: owner.marker, quitting })
    } catch (error) {
      this.deps.log('warn', `Could not end a plugin's programs: ${(error as Error).message}`)
    }
  }

  /** Ends the programs with everything they started: asked first, and killed after a moment. */
  protected async end(
    programs: readonly KeptTree[],
    options: { left?: readonly TreeRoot[]; marker?: string | null; quitting?: boolean } = {},
  ): Promise<void> {
    const ending = this.endTrees(programs, options)
    this.endings.add(ending)
    try {
      await ending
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
      ...(marker === null ? [] : await this.markedBy(marker, quitting)),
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
   * The programs that carry the owner's marker in their environment: those that left their group
   * and whose starter exited before it was listed. macOS shows it for any but its own programs.
   */
  private async markedBy(marker: string, quitting: boolean): Promise<TreeRoot[]> {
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

  protected signal(target: number, signal: NodeJS.Signals): void {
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
