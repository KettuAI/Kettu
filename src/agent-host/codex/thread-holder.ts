// Which kind of process holds a Codex thread that another process could not resume, for the log.
// Codex keeps `thread-writer-locks/<thread>.lock` open and locked while it has the thread loaded.
// It only reads the system's processes, ends none, and gives the kind alone: never a path, a
// command line or a pid.

import path from 'node:path'
import type { AgentTrees } from '../agent-trees'
import { runTool, type ProcessRow } from '../process-tree'

export type ThreadHolder = 'this-run' | 'last-run' | 'other-kettu' | 'external' | 'unknown'

/** The most telling first, when more than one process has the lock file open. */
const KINDS: ThreadHolder[] = ['this-run', 'last-run', 'other-kettu', 'external', 'unknown']

const SAID: Record<ThreadHolder, string> = {
  'this-run': 'a process this run of Kettu started',
  'last-run': 'a process the last run of this Kettu left',
  'other-kettu': 'another Kettu',
  external: 'a program outside Kettu',
  unknown: 'a process that could not be identified',
}

const HOLDER_WAIT_MS = 5_000
const LSOF_MS = 3_000

export interface HolderContext {
  trees: Pick<AgentTrees, 'control' | 'startedNow' | 'leftByLastRun'>
  /** The Codex process that was refused: it counts only when no other has the lock file open. */
  asker: number | null
  /** The agent host's own pid, above everything it starts. */
  self?: number
  /** The pids that have the file open. */
  openedBy?(file: string): Promise<number[]>
  waitMs?: number
}

async function lsof(file: string): Promise<number[]> {
  const text = await runTool('lsof', ['-w', '-n', '-P', '-F', 'p', '--', file], LSOF_MS)
  return [...text.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1]))
}

/** The process and those above it, nearest first. */
function lineOf(rows: Map<number, ProcessRow>, pid: number): ProcessRow[] {
  const line: ProcessRow[] = []
  for (let row = rows.get(pid); row && !line.includes(row); row = rows.get(row.ppid)) line.push(row)
  return line
}

const isAppServer = (row: ProcessRow): boolean => /\sapp-server(?:\s|$)/.test(row.command ?? '')

/** The app or its helpers, a development build on Kettu's data folder, or the `kettu` CLI's host. */
function isKettu({ command = '' }: ProcessRow): boolean {
  const program = command.split(' --')[0]!.trim()
  return (
    /(?:^|[\\/])kettu(?: helper(?: \([a-z]+\))?)?(?:\.exe)?$/i.test(program) ||
    /\s--user-data-dir=.*[\\/]Kettu(?: Dev)?(?=\s--|$)/.test(command) ||
    /[\\/]kettu[\\/]daemon[\\/]agent-host\.c?js(?:\s|$)/.test(command)
  )
}

function kindOf(line: ProcessRow[], { trees, self = process.pid }: HolderContext): ThreadHolder {
  if (line.some((row) => row.pid === self || trees.startedNow(row))) return 'this-run'
  if (line.some((row) => trees.leftByLastRun(row))) return 'last-run'
  if (!isAppServer(line[0]!)) return 'external'
  // What started it, past a launcher such as npm's, which runs the same words.
  const starter = line.find((row) => !isAppServer(row))
  // One whose starter is gone could be anyone's.
  if (!starter || starter.pid === 1 || /(?:^|[\\/])systemd(?:\s|$)/.test(starter.command ?? '')) {
    return 'unknown'
  }
  return isKettu(starter) ? 'other-kettu' : 'external'
}

async function identify(file: string, context: HolderContext): Promise<ThreadHolder> {
  const { trees, asker, openedBy = lsof } = context
  // Windows has no tool of its own that says who has a file open.
  if (trees.control.platform === 'win32' || !trees.control.listWithCommand) return 'unknown'
  const pids = await openedBy(file)
  if (pids.length === 0) return 'unknown'
  const rows = new Map((await trees.control.listWithCommand()).map((row) => [row.pid, row]))
  const lines = pids.map((pid) => lineOf(rows, pid)).filter((line) => line.length > 0)
  const others = lines.filter((line) => !line.some((row) => row.pid === asker))
  const kinds = (others.length > 0 ? others : lines).map((line) => kindOf(line, context))
  return KINDS.find((kind) => kinds.includes(kind)) ?? 'unknown'
}

/** Never rejects, and answers `unknown` once `waitMs` pass. */
export async function threadHolder(
  codexHome: string,
  threadId: string,
  context: HolderContext,
): Promise<ThreadHolder> {
  if (!/^[\w-]+$/.test(threadId)) return 'unknown'
  const file = path.join(codexHome, 'thread-writer-locks', `${threadId}.lock`)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<ThreadHolder>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), context.waitMs ?? HOLDER_WAIT_MS)
  })
  try {
    return await Promise.race([identify(file, context).catch(() => 'unknown' as const), late])
  } finally {
    clearTimeout(timer)
  }
}

export const holderText = (threadId: string, holder: ThreadHolder): string =>
  `Codex thread ${threadId} is held by ${SAID[holder]} (${holder})`
