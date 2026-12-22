// Points a project at another folder: everything Kettu stored by the old path follows, in one
// change that is made whole or not at all. It runs before a host loads any of these files, so no
// store holds an older copy that could be written over them.
//
// No file outside Kettu's own data folder is touched, and nothing in the project's folders is.

import { constants } from 'node:fs'
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  RESUMES_FROM_ANY_FOLDER,
  type ProjectMoveCounts,
  type ProjectMoveRefusal,
} from '@shared/project-move'
import { projectDirName } from '../memory/builtin-driver'
import { isMemoryIndexFile, MEMORY_INDEX_FILE } from '../memory/entry-file'
import { canonicalPath, folderName, isInside, pathKey } from '../paths'
import { writeFileAtomic } from '../storage'
import { countRows, DATABASES, moveDatabase, settleDatabase } from './databases'
import {
  Interrupted,
  recoverJournal,
  runJournal,
  StuckError,
  type JournalHooks,
  type JournalOp,
} from './journal'
import { moveJson, movePath, type PathMove } from './rule'

export interface MoveRequest {
  id: string
  from: string
  to: string
  at: number
}

export interface MoveResult extends MoveRequest {
  ok: boolean
  /** Why it was put back; set when it failed. */
  error?: string
}

export interface MoveOptions extends JournalHooks {
  platform: Platform
}

/** Files of the state folder that hold no path of this computer's projects, and why. */
const LEFT: ReadonlySet<string> = new Set([
  'dispatches.json', // Work sent to other computers, with their paths.
  'browser-origins.json', // The main process holds it in memory and moves it itself.
  'project-move-result.json',
])

/** How many earlier folders a project remembers, for clients that were away when it moved. */
const MOVED_FROM_KEPT = 20

type Json = Record<string, unknown>

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isJson) : [])

export const workFolder = (userDataPath: string): string =>
  path.join(userDataPath, 'state', 'project-move')

const requestFile = (userDataPath: string): string =>
  path.join(userDataPath, 'state', 'project-move-request.json')

const resultFile = (userDataPath: string): string =>
  path.join(userDataPath, 'state', 'project-move-result.json')

/** Reads a JSON file; null when there is none. One that does not parse is an error. */
async function readJson(file: string): Promise<{ value: unknown; text: string } | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    return { value: JSON.parse(text) as unknown, text }
  } catch {
    throw new Error(`${path.basename(file)} cannot be read`)
  }
}

/** Written as it was: indented or on one line. */
function formatted(value: unknown, like: string): string {
  const indent = /^\s*[[{]\r?\n/.test(like) ? 2 : undefined
  return `${JSON.stringify(value, null, indent)}${like.endsWith('\n') ? '\n' : ''}`
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

const isStateFile = (name: string): boolean =>
  name.endsWith('.json') &&
  !LEFT.has(name) &&
  !name.includes('.corrupt-') &&
  !name.startsWith('project-move')

/** Every JSON file of Kettu's own that may name a project's folder. */
async function jsonFiles(userDataPath: string): Promise<string[]> {
  const state = path.join(userDataPath, 'state')
  const files = (await namesIn(state)).filter(isStateFile).map((name) => path.join(state, name))
  const bots = path.join(userDataPath, 'bots')
  for (const bot of await namesIn(bots)) {
    const folder = path.join(bots, bot)
    if (!(await stat(folder)).isDirectory()) continue
    for (const name of await namesIn(folder)) {
      if (name.endsWith('.json') && !name.includes('.corrupt-')) files.push(path.join(folder, name))
    }
  }
  const memory = path.join(userDataPath, 'memory')
  files.push(path.join(memory, 'settings.json'))
  for (const name of await namesIn(path.join(memory, 'undo'))) {
    if (name.endsWith('.json')) files.push(path.join(memory, 'undo', name))
  }
  return files
}

/** The project's name follows its folder unless the user chose it, and it remembers the old one. */
function withOldFolder(before: unknown, after: unknown, move: PathMove, at: number): unknown {
  if (!isJson(before) || !isJson(after) || !Array.isArray(after.projects)) return after
  const old = Array.isArray(before.projects) ? (before.projects as unknown[]) : []
  const projects = (after.projects as unknown[]).map((project, index) => {
    const was = old[index]
    if (!isJson(project) || !isJson(was) || typeof was.path !== 'string') return project
    if (typeof project.path !== 'string' || project.path === was.path) return project
    const earlier = listOf(was.movedFrom).filter((item) => item.path !== project.path)
    const derived =
      project.customName !== true && project.name === folderName(was.path, move.platform)
    return {
      ...project,
      ...(derived ? { name: folderName(project.path, move.platform) } : {}),
      movedFrom: [...earlier, { path: was.path, at }].slice(-MOVED_FROM_KEPT),
    }
  })
  return { ...after, projects }
}

const folderOf = (session: Json): unknown =>
  (isJson(session.worktree) ? (session.worktree.cwd ?? session.worktree.path) : undefined) ??
  session.projectPath

/** Marks the sessions whose agent starts in another folder from now on. */
function withMovedFolders(before: unknown, after: unknown): unknown {
  if (!isJson(before) || !isJson(after) || !Array.isArray(after.sessions)) return after
  const old = Array.isArray(before.sessions) ? (before.sessions as unknown[]) : []
  const sessions = (after.sessions as unknown[]).map((session, index) => {
    const was = old[index]
    if (!isJson(session) || !isJson(was) || folderOf(session) === folderOf(was)) return session
    return { ...session, folderMoved: true }
  })
  return { ...after, sessions }
}

function movedFile(name: string, value: unknown, move: PathMove, at: number): unknown {
  const moved = moveJson(value, move)
  if (moved === value) return value
  if (name === 'projects.json') return withOldFolder(value, moved, move, at)
  if (name === 'sessions.json') return withMovedFolders(value, moved)
  return moved
}

const writeOp = (file: string, contents: string): JournalOp => ({
  kind: 'write',
  file,
  stage: (staged) => writeFile(staged, contents, 'utf8'),
})

/** An entry without dates of its own takes its file's, so the copy keeps them. */
const copyOp = (from: string, file: string): JournalOp => ({
  kind: 'write',
  file,
  stage: async (staged) => {
    await copyFile(from, staged)
    const { atime, mtime } = await stat(from)
    await utimes(staged, atime, mtime)
  },
})

interface MemoryFolder {
  dir: string
  project: string
}

/** The memory folders of the projects that move; each is named after its project's path. */
async function memoryFolders(userDataPath: string, move: PathMove): Promise<MemoryFolder[]> {
  const root = path.join(userDataPath, 'memory', 'projects')
  const out: MemoryFolder[] = []
  for (const name of await namesIn(root)) {
    const dir = path.join(root, name)
    if (!(await stat(dir)).isDirectory()) continue
    const read = await readJson(path.join(dir, 'project.json'))
    const known = isJson(read?.value) ? read.value.path : null
    const project =
      typeof known === 'string' ? known : name === projectDirName(move.from) ? move.from : null
    if (project !== null && movePath(project, move) !== null) out.push({ dir, project })
  }
  return out
}

/** A free name for an entry in a folder that already has one of that name. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  const stem = name.slice(0, -3)
  for (let n = 2; ; n++) {
    const next = `${stem.slice(0, 70)}-${n}.md`
    if (!taken.has(next.toLowerCase())) return next
  }
}

const indexLines = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.startsWith('- ['))

async function memoryOps(folder: MemoryFolder, move: PathMove): Promise<JournalOp[]> {
  const project = movePath(folder.project, move)!
  const target = path.join(path.dirname(folder.dir), projectDirName(project))
  if (target === folder.dir) return []
  const there = await namesIn(target)
  const taken = new Set(there.map((name) => name.toLowerCase()))
  const ops: JournalOp[] = []
  const renamed = new Map<string, string>()
  let index: string | null = null
  for (const name of await namesIn(folder.dir)) {
    const file = path.join(folder.dir, name)
    if (!(await stat(file)).isFile()) throw new Error(`${file} is not a file`)
    if (name === MEMORY_INDEX_FILE) index = await readFile(file, 'utf8')
    else if (name === 'project.json') {
      if (!taken.has(name)) {
        const read = (await readJson(file))!
        ops.push(writeOp(path.join(target, name), formatted(moveJson(read.value, move), read.text)))
      }
    } else {
      const next = taken.has(name.toLowerCase()) ? freeName(name, taken) : name
      taken.add(next.toLowerCase())
      if (next !== name) renamed.set(name, next)
      ops.push(copyOp(file, path.join(target, next)))
    }
    ops.push({ kind: 'remove', file })
  }
  if (index !== null) {
    const old = folderName(folder.project, move.platform)
    const head = `# Project memory: ${old}`
    const text = index.startsWith(`${head}\n`)
      ? `# Project memory: ${folderName(project, move.platform)}${index.slice(head.length)}`
      : index
    const known = there.includes(MEMORY_INDEX_FILE)
      ? await readFile(path.join(target, MEMORY_INDEX_FILE), 'utf8')
      : null
    const lines = indexLines(text).map((line) => {
      for (const [from, to] of renamed) line = line.replace(`](${from})`, `](${to})`)
      return line
    })
    const merged = known === null ? text : `${known.trimEnd()}\n${lines.join('\n')}\n`
    ops.push(writeOp(path.join(target, MEMORY_INDEX_FILE), merged))
  }
  return ops
}

/** Everything a move replaces, worked out before anything is written. */
async function opsFor(userDataPath: string, move: PathMove, at: number): Promise<JournalOp[]> {
  const ops: JournalOp[] = []
  for (const file of await jsonFiles(userDataPath)) {
    const read = await readJson(file)
    if (!read) continue
    const value = movedFile(path.basename(file), read.value, move, at)
    if (value !== read.value) ops.push(writeOp(file, formatted(value, read.text)))
  }
  for (const folder of await memoryFolders(userDataPath, move)) {
    ops.push(...(await memoryOps(folder, move)))
  }
  for (const name of DATABASES) {
    const file = path.join(userDataPath, 'state', name)
    if (!(await exists(file))) continue
    await settleDatabase(file)
    ops.push({
      kind: 'write',
      file,
      stage: async (staged) => {
        await copyFile(file, staged, constants.COPYFILE_FICLONE)
        moveDatabase(staged, name, move)
      },
    })
  }
  return ops
}

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  )

export interface KnownProject {
  path: string
  name: string
  folders?: string[]
}

async function realKey(value: string, platform: Platform): Promise<string> {
  return pathKey(await canonicalPath(value), platform)
}

/**
 * Why `to` cannot take the place of the project at `from`, or null when it can. Folders are
 * compared by where they really are, so a link, another case or a trailing slash changes nothing.
 */
export async function moveRefusal(
  from: string,
  to: string,
  projects: readonly KnownProject[],
  platform: Platform,
): Promise<ProjectMoveRefusal | null> {
  let target: string
  try {
    target = await realpath(to)
    if (!(await stat(target)).isDirectory()) return { reason: 'missing' }
  } catch {
    return { reason: 'missing' }
  }
  const source = await canonicalPath(from)
  const targetKey = pathKey(target, platform)
  if (targetKey === pathKey(source, platform)) return { reason: 'same' }
  if (isInside(target, source, platform)) return { reason: 'inside' }
  if (isInside(source, target, platform)) return { reason: 'contains' }

  const move: PathMove = { from, to: target, platform }
  const staying = new Map<string, string>()
  const landing: string[] = []
  const extras = new Map<string, string>()
  for (const project of projects) {
    const next = movePath(project.path, move)
    if (next === null) staying.set(await realKey(project.path, platform), project.name)
    else landing.push(next)
    for (const folder of project.folders ?? []) {
      if (movePath(folder, move) === null) extras.set(await realKey(folder, platform), project.name)
    }
  }
  for (const folder of landing) {
    const key = await realKey(folder, platform)
    const project = staying.get(key)
    if (project !== undefined) return { reason: 'project', name: project }
    const owner = extras.get(key)
    if (owner !== undefined) return { reason: 'extra', name: owner }
  }
  return null
}

/** Whether this very move already brought the project to where it is. */
function cameFrom(project: KnownProject & { movedFrom?: unknown }, request: MoveRequest): boolean {
  return listOf(project.movedFrom).some(
    (item) => item.path === request.from && item.at === request.at,
  )
}

async function storedProjects(userDataPath: string): Promise<KnownProject[]> {
  const read = await readJson(path.join(userDataPath, 'state', 'projects.json'))
  return listOf(isJson(read?.value) ? read.value.projects : null).filter(
    (project): project is Json & KnownProject =>
      typeof project.path === 'string' && typeof project.name === 'string',
  )
}

/** What follows the project to its new folder, for the user to confirm. Reads only. */
export async function countMove(userDataPath: string, move: PathMove): Promise<ProjectMoveCounts> {
  const state = (name: string): string => path.join(userDataPath, 'state', name)
  const moves = (value: unknown): boolean =>
    typeof value === 'string' && movePath(value, move) !== null
  const read = async (name: string, list: string): Promise<Json[]> => {
    const file = await readJson(state(name))
    return listOf(isJson(file?.value) ? file.value[list] : null)
  }
  const projects = (await read('projects.json', 'projects')).filter((project) =>
    moves(project.path),
  )
  const sessions = (await read('sessions.json', 'sessions')).filter(
    (session) => moves(session.projectPath) || moves(session.projectOwner),
  )
  const routines = (await read('routines.json', 'routines')).filter(
    (routine) => moveJson(routine, move) !== routine,
  )
  let bots = 0
  const botsRoot = path.join(userDataPath, 'bots')
  for (const name of await namesIn(botsRoot)) {
    const bot = await readJson(path.join(botsRoot, name, 'bot.json')).catch(() => null)
    if (bot && moveJson(bot.value, move) !== bot.value) bots++
  }
  let memories = 0
  for (const folder of await memoryFolders(userDataPath, move)) {
    const names = await namesIn(folder.dir)
    memories += names.filter((name) => name.endsWith('.md') && !isMemoryIndexFile(name)).length
  }
  const threads = state('threads.db')
  const [artifacts = 0, tasks = 0, autofix = 0] = (await exists(threads))
    ? countRows(
        threads,
        [
          ['artifacts', 'project'],
          ['workflow_tasks', 'project_path'],
          ['autofix_watches', 'project_path'],
        ],
        move,
      )
    : []
  const worktrees = sessions.flatMap((session) => {
    const worktree = session.worktree
    if (!isJson(worktree) || typeof worktree.path !== 'string' || worktree.removed) return []
    return [{ sessionId: String(session.id), path: worktree.path }]
  })
  const agents = new Set(
    sessions.flatMap((session) => (typeof session.agentId === 'string' ? [session.agentId] : [])),
  )
  return {
    sessions: sessions.length,
    archivedSessions: sessions.filter((session) => typeof session.archivedAt === 'number').length,
    routines: routines.length,
    bots,
    scripts: projects.reduce((sum, project) => sum + listOf(project.scripts).length, 0),
    memories,
    artifacts,
    tasks,
    autofix,
    projectsInside: projects.filter(
      (project) =>
        pathKey(String(project.path), move.platform) !== pathKey(move.from, move.platform),
    ).length,
    worktrees,
    agents: [...agents].sort(),
    agentsUnsure: [...agents]
      .filter((id) => !RESUMES_FROM_ANY_FOLDER.has(harnessOf(id as AgentId)))
      .sort(),
  }
}

/** Whether the next `resumeMove` has something to do, which may take long. */
export async function movePending(userDataPath: string): Promise<boolean> {
  return (await exists(requestFile(userDataPath))) || (await exists(workFolder(userDataPath)))
}

/** Asks the next start of the host to make the move. */
export async function requestMove(userDataPath: string, request: MoveRequest): Promise<void> {
  await mkdir(path.join(userDataPath, 'state'), { recursive: true })
  await writeFileAtomic(requestFile(userDataPath), `${JSON.stringify(request)}\n`)
}

function requestOf(value: unknown): MoveRequest | null {
  if (!isJson(value)) return null
  const { id, from, to, at } = value
  if (typeof id !== 'string' || typeof from !== 'string' || typeof to !== 'string') return null
  return typeof at === 'number' ? { id, from, to, at } : null
}

/** How the last move ended, for the clients that asked for it; null when there was none. */
export async function lastMove(userDataPath: string): Promise<MoveResult | null> {
  const read = await readJson(resultFile(userDataPath)).catch(() => null)
  const request = requestOf(read?.value)
  if (!request || !isJson(read?.value) || typeof read.value.ok !== 'boolean') return null
  const { ok, error } = read.value
  return { ...request, ok, ...(typeof error === 'string' ? { error } : {}) }
}

/**
 * Makes the move that was asked for, or ends one the last process died in. Call it before any
 * file of the state folder is read. Null when there was nothing to do. It throws only when files
 * could be put neither way, and then no host may start on them; the next start tries again.
 */
export async function resumeMove(
  userDataPath: string,
  options: MoveOptions,
): Promise<MoveResult | null> {
  const work = workFolder(userDataPath)
  const file = requestFile(userDataPath)
  const settle = async (request: MoveRequest, error?: string): Promise<MoveResult> => {
    const result: MoveResult = { ...request, ok: error === undefined, ...(error ? { error } : {}) }
    options.step?.('clean result')
    await writeFileAtomic(resultFile(userDataPath), `${JSON.stringify(result)}\n`)
    options.step?.('clean request')
    await rm(file, { force: true })
    return result
  }

  const begun = await exists(work)
  const outcome = await recoverJournal(work, options)
  const read = await readJson(file).catch(() => null)
  const request = requestOf(read?.value)
  if (!request) {
    await rm(file, { force: true })
    return null
  }
  if (outcome === 'finished') return settle(request)
  // One that already ended this way once is not tried over and over at every start.
  if (outcome === 'reverted' || begun) return settle(request, 'It was interrupted.')

  const last = await lastMove(userDataPath)
  if (last?.id === request.id) {
    await rm(file, { force: true })
    return last
  }

  const move: PathMove = { from: request.from, to: request.to, platform: options.platform }
  try {
    const projects = await storedProjects(userDataPath)
    // The process died after the change was made and before it was noted here.
    if (projects.some((project) => cameFrom(project, request))) return settle(request)
    const known = projects.some(
      (project) => pathKey(project.path, move.platform) === pathKey(move.from, move.platform),
    )
    if (!known) throw new Error('The project is not there any more.')
    const refusal = await moveRefusal(move.from, move.to, projects, move.platform)
    if (refusal) throw new Error(`The new folder cannot be used: ${refusal.reason}.`)
    await runJournal(work, await opsFor(userDataPath, move, request.at), options)
  } catch (error) {
    if (error instanceof Interrupted || error instanceof StuckError) throw error
    return settle(request, (error as Error).message)
  }
  return settle(request)
}
