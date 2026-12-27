// Points a project at another folder: everything Kettu stored by the old path follows, in one
// change that is made whole or not at all. It runs before a host loads any of these files, so no
// store holds an older copy that could be written over them.
//
// No file outside Kettu's own data folder is touched, and nothing in the project's folders is.

import { append } from '@shared/append'
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  utimes,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  isProjectMoves,
  RESUMES_FROM_ANY_FOLDER,
  type ProjectFolderMove,
  type ProjectMoveCounts,
  type ProjectMoveRefusal,
} from '@shared/project-move'
import { isDiskFullError } from '../disk-full'
import { t } from '../i18n'
import {
  DELETIONS_FILE,
  deletionsText,
  parseDeletions,
  projectDirName,
  type Deletions,
} from '../memory/builtin-driver'
import { isMemoryIndexFile, MEMORY_INDEX_FILE } from '../memory/entry-file'
import { canonicalPath, folderName, isAbsolutePath, isInside, pathKey } from '../paths'
import { corruptName, writeFileAtomic } from '../storage'
import { holdsAnswers, movedAnswers } from './answers'
import { anyMade, countRows, databaseRoom, moveDatabases, type DatabaseOptions } from './databases'
import { folderGone } from './gone'
import {
  FileError,
  Interrupted,
  recoverJournal,
  runJournal,
  StuckError,
  type JournalOp,
  type LastStep,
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
  /** Why it was put back, in the user's language; set when it failed. */
  error?: string
}

/** How much of the disk that holds a folder is free, in bytes. */
type FreeSpace = (folder: string) => Promise<number>

const freeSpace: FreeSpace = async (folder) => {
  const { bavail, bsize } = await statfs(folder)
  return bavail * bsize
}

export type MoveLog = (level: 'error', message: string) => void

export interface MoveOptions extends DatabaseOptions {
  platform: Platform
  free?: FreeSpace
  log?: MoveLog
  /** Overrides reading `project-move-request.json` for deterministic I/O error tests. */
  readRequestFile?: (file: string) => Promise<string>
}

/** Files of the state folder that hold no path of this computer's projects, and why. */
const LEFT: ReadonlySet<string> = new Set([
  'dispatches.json', // Work sent to other computers, with their paths.
  'browser-origins.json', // The main process holds it in memory and moves it itself.
  'project-move-result.json',
  'project-moves.json', // Every move as it was made.
])

/** Room for what grows with longer paths, and for the host to start on afterwards. */
const SPARE_BYTES = 32 * 1024 * 1024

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

const movesFile = (userDataPath: string): string =>
  path.join(userDataPath, 'state', 'project-moves.json')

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

/** The project's name follows its folder unless the user chose it. */
function withOwnFolder(before: unknown, after: unknown, move: PathMove): unknown {
  if (!isJson(before) || !isJson(after) || !Array.isArray(after.projects)) return after
  const old = Array.isArray(before.projects) ? (before.projects as unknown[]) : []
  const projects = (after.projects as unknown[]).map((project, index) => {
    const was = old[index]
    if (!isJson(project) || !isJson(was) || typeof was.path !== 'string') return project
    // Another project may only have it as an extra folder when its own is gone.
    if (typeof project.path !== 'string' || project.path === was.path) {
      return withoutExtra(project, move.to, move.platform)
    }
    const derived =
      project.customName !== true && project.name === folderName(was.path, move.platform)
    const next = {
      ...project,
      ...(derived ? { name: folderName(project.path, move.platform) } : {}),
    }
    return withoutExtra(next, project.path, move.platform)
  })
  return { ...after, projects }
}

/** An extra folder that became the project's own is no extra one any more. */
function withoutExtra(project: Json, own: string, platform: Platform): Json {
  if (!Array.isArray(project.folders)) return project
  const key = pathKey(own, platform)
  const folders = project.folders.filter(
    (folder) => typeof folder !== 'string' || pathKey(folder, platform) !== key,
  )
  if (folders.length === project.folders.length) return project
  const next: Json = { ...project, folders }
  if (folders.length === 0) delete next.folders
  if (Array.isArray(project.rememberedRepositories)) {
    // Found in an extra folder they are absolute, and relative in the project's own.
    const p = platform === 'win32' ? path.win32 : path.posix
    next.rememberedRepositories = project.rememberedRepositories.flatMap((repository) => {
      if (typeof repository !== 'string' || !isAbsolutePath(repository, platform)) {
        return [repository]
      }
      if (pathKey(repository, platform) === key) return []
      if (!isInside(repository, own, platform)) return [repository]
      return [p.relative(own, repository).split(p.sep).join('/')]
    })
  }
  return next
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

function movedFile(name: string, value: unknown, move: PathMove): unknown {
  if (holdsAnswers(name)) return movedAnswers(name, value, move)
  const moved = moveJson(value, move)
  if (moved === value) return value
  if (name === 'projects.json') return withOwnFolder(value, moved, move)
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

/** What tells two names apart on a disk that ignores case and how accents are composed. */
const nameKey = (name: string): string => name.normalize('NFC').toLowerCase()

/** As long as an entry's id may be. */
const ID_CHARS = 64

/**
 * A free name for an entry in a folder that already has one of that name. The names in `kept` are
 * not free either: one that comes from another folder keeps its own where it can, and on other
 * computers a deleted entry may still be there.
 */
function freeName(name: string, taken: ReadonlySet<string>, kept: ReadonlySet<string>): string {
  const stem = name.slice(0, -3)
  for (let n = 2; ; n++) {
    const end = `-${n}`
    const next = `${stem.slice(0, ID_CHARS - end.length)}${end}.md`
    if (!taken.has(nameKey(next)) && !kept.has(nameKey(next))) return next
  }
}

async function deletionsIn(folder: string): Promise<Deletions> {
  try {
    return parseDeletions(await readFile(path.join(folder, DELETIONS_FILE), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/** What was deleted in either folder, the later deletion of an id winning. */
function mergedDeletions(one: Deletions, other: Deletions): Deletions {
  const merged = { ...one }
  for (const [id, deletion] of Object.entries(other)) {
    if (!merged[id] || merged[id].at < deletion.at) merged[id] = deletion
  }
  return merged
}

/** An index with its links pointing to the entries' new names, and every other line as it was. */
function relinked(index: string, renamed: ReadonlyMap<string, string>): string {
  // On a disk that ignores case a link opens its entry however it is written.
  const anyCase = new Map([...renamed].map(([from, to]) => [nameKey(from), to]))
  // Each link is looked up once: a new name may be the old one of another entry.
  return index.replace(/^- \[.*$/gm, (line) =>
    line.replace(/\]\(([^()]+)\)/g, (link, name: string) => {
      const next = renamed.get(name) ?? anyCase.get(nameKey(name))
      return next === undefined ? link : `](${next})`
    }),
  )
}

const indexLines = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.startsWith('- ['))

/** The file that serves as a folder's index, whatever its case. */
const indexIn = (names: readonly string[]): string | undefined =>
  names.includes(MEMORY_INDEX_FILE) ? MEMORY_INDEX_FILE : names.find(isMemoryIndexFile)

/** The index of a folder whose project moves, under the project's new name. */
function movedIndex(index: string, folder: MemoryFolder, project: string, move: PathMove): string {
  const head = `# Project memory: ${folderName(folder.project, move.platform)}`
  const rest = index.slice(head.length)
  if (!index.startsWith(head) || !/^\r?\n/.test(rest)) return index
  return `# Project memory: ${folderName(project, move.platform)}${rest}`
}

/** Moves every folder that ends up in `target` as one, so none takes a name another one has. */
async function mergeOps(
  target: string,
  folders: readonly MemoryFolder[],
  move: PathMove,
): Promise<JournalOp[]> {
  const there = await namesIn(target)
  // The index is written last, so no entry may have its name.
  const taken = new Set([...there, MEMORY_INDEX_FILE].map(nameKey))
  let hasProject = there.includes('project.json')
  const sources: { folder: MemoryFolder; names: string[] }[] = []
  let deleted = await deletionsIn(target)
  for (const folder of folders) {
    sources.push({ folder, names: await namesIn(folder.dir) })
    deleted = mergedDeletions(deleted, await deletionsIn(folder.dir))
  }
  const gone = Object.keys(deleted).map((id) => `${id}.md`)
  const kept = new Set([...gone, ...sources.flatMap(({ names }) => names)].map(nameKey))
  const merges = there.length > 0 || folders.length > 1
  const known = indexIn(there)
  let index = known === undefined ? null : await readFile(path.join(target, known), 'utf8')
  let indexed = false
  const ops: JournalOp[] = []
  for (const { folder, names } of sources) {
    const project = movePath(folder.project, move)!
    const own = indexIn(names)
    const renamed = new Map<string, string>()
    for (const name of names) {
      const file = path.join(folder.dir, name)
      if (!(await stat(file)).isFile()) throw new Error(`${file} is not a file`)
      if (name === 'project.json') {
        if (!hasProject) {
          const read = (await readJson(file))!
          const text = formatted(moveJson(read.value, move), read.text)
          ops.push(writeOp(path.join(target, name), text))
          hasProject = true
        }
      } else if (name !== own && (name !== DELETIONS_FILE || !merges)) {
        const next = taken.has(nameKey(name)) ? freeName(name, taken, kept) : name
        taken.add(nameKey(next))
        renamed.set(name, next)
        ops.push(copyOp(file, path.join(target, next)))
      }
      ops.push({ kind: 'remove', file })
    }
    if (own === undefined) continue
    const text = await readFile(path.join(folder.dir, own), 'utf8')
    const moved = relinked(movedIndex(text, folder, project, move), renamed)
    index = index === null ? moved : `${[index.trimEnd(), ...indexLines(moved)].join('\n')}\n`
    indexed = true
  }
  if (merges && gone.length > 0) {
    // An entry that one of the folders still has is not deleted.
    const left = Object.entries(deleted).filter(([id]) => !taken.has(nameKey(`${id}.md`)))
    ops.push(writeOp(path.join(target, DELETIONS_FILE), deletionsText(Object.fromEntries(left))))
  }
  if (indexed && index !== null) ops.push(writeOp(path.join(target, MEMORY_INDEX_FILE), index))
  return ops
}

async function memoryOps(folders: readonly MemoryFolder[], move: PathMove): Promise<JournalOp[]> {
  const targets = new Map<string, { target: string; from: MemoryFolder[] }>()
  for (const folder of folders) {
    const target = path.join(
      path.dirname(folder.dir),
      projectDirName(movePath(folder.project, move)!),
    )
    const key = pathKey(await canonicalPath(target), move.platform)
    if (key === pathKey(await canonicalPath(folder.dir), move.platform)) continue
    const group = targets.get(key)
    if (group) group.from.push(folder)
    else targets.set(key, { target, from: [folder] })
  }
  const ops: JournalOp[] = []
  for (const { target, from } of targets.values()) append(ops, await mergeOps(target, from, move))
  return ops
}

/** Every file a move replaces, worked out before anything is written; the databases come last. */
async function opsFor(
  userDataPath: string,
  { id, from, to, at }: MoveRequest,
  { platform, log }: MoveOptions,
): Promise<JournalOp[]> {
  const move: PathMove = { from, to, platform }
  const moves = [...(await storedMoves(userDataPath, log)), { id, from, to, at }]
  const ops: JournalOp[] = [
    writeOp(movesFile(userDataPath), `${JSON.stringify({ version: 1, moves })}\n`),
  ]
  for (const file of await jsonFiles(userDataPath)) {
    const read = await readJson(file)
    if (!read) continue
    const value = movedFile(path.basename(file), read.value, move)
    if (value !== read.value) ops.push(writeOp(file, formatted(value, read.text)))
  }
  append(ops, await memoryOps(await memoryFolders(userDataPath, move), move))
  return ops
}

/** The databases, changed in place once every file is, by what the plan kept of the request. */
function databasesStep(userDataPath: string, options: MoveOptions): LastStep {
  const state = path.join(userDataPath, 'state')
  return {
    run: async ({ id, data }) => {
      const { from, to } = (data ?? {}) as Partial<PathMove>
      if (typeof from !== 'string' || typeof to !== 'string') {
        throw new StuckError(
          path.join(workFolder(userDataPath), 'plan.json'),
          new Error('it is damaged'),
          'damaged',
        )
      }
      moveDatabases(state, id, { from, to, platform: options.platform }, options)
    },
    begun: async ({ id }) => anyMade(state, id),
  }
}

/**
 * How much more free space the move needs than the disk has, 0 when it has enough: every file it
 * may replace has its old and its new copy for a while, and the rows that change in a database are
 * written twice. An upper bound, so it may ask for more than the change takes. Reads only.
 */
export async function missingSpace(
  userDataPath: string,
  move: PathMove,
  free: FreeSpace = freeSpace,
): Promise<number> {
  const size = (file: string): Promise<number> =>
    stat(file).then(
      (info) => info.size,
      () => 0,
    )
  let needed = SPARE_BYTES
  for (const file of await jsonFiles(userDataPath)) needed += 2 * (await size(file))
  for (const { dir } of await memoryFolders(userDataPath, move)) {
    for (const name of await namesIn(dir)) needed += 2 * (await size(path.join(dir, name)))
  }
  needed += databaseRoom(path.join(userDataPath, 'state'), move)
  return Math.max(0, needed - (await free(userDataPath)))
}

/** Rounded up, so freeing what it says is enough. */
const megabytes = (bytes: number): string => `${(Math.ceil(bytes / 100_000) / 10).toFixed(1)} MB`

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
    const moves = pathKey(project.path, platform) === pathKey(from, platform)
    if (next === null) staying.set(await realKey(project.path, platform), project.name)
    else landing.push(next)
    for (const folder of project.folders ?? []) {
      if (movePath(folder, move) !== null) continue
      const key = await realKey(folder, platform)
      // The project's own extra folder may become its folder, and so may one of a project whose
      // own folder is gone: it leaves that project's list.
      if (key === targetKey && (moves || (await folderGone(project.path, platform)))) continue
      extras.set(key, project.name)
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

/**
 * Every move made here, oldest first, with both folders as they were then. What is stored by a
 * project's folder outside the host, as on a device that is away for long, follows by making each
 * once in this order, so none is ever changed or dropped, whatever has the folders now.
 *
 * It only records what was done, so a damaged file is moved aside and the list starts empty.
 */
export async function storedMoves(
  userDataPath: string,
  log?: MoveLog,
): Promise<ProjectFolderMove[]> {
  const file = movesFile(userDataPath)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const moves = movesOf(text)
  if (moves) return moves
  const backup = corruptName(file, Date.now())
  await rename(file, backup)
  log?.(
    'error',
    `${path.basename(file)} could not be read; it was moved to ${path.basename(backup)} and the list of changed project folders starts empty`,
  )
  return []
}

function movesOf(text: string): ProjectFolderMove[] | null {
  try {
    const value = JSON.parse(text) as unknown
    const moves = isJson(value) ? value.moves : null
    return isProjectMoves(moves) ? moves : null
  } catch {
    return null
  }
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

type RequestRead =
  { kind: 'missing' } | { kind: 'malformed' } | { kind: 'ok'; request: MoveRequest }

/**
 * Reads `project-move-request.json`, distinguishing missing and malformed files from transient or
 * permission I/O errors so an unreadable request is kept and surfaced instead of deleted.
 */
async function readRequest(
  file: string,
  readText: (file: string) => Promise<string> = (target) => readFile(target, 'utf8'),
): Promise<RequestRead> {
  let text: string
  try {
    text = await readText(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    return { kind: 'malformed' }
  }
  const request = requestOf(value)
  return request ? { kind: 'ok', request } : { kind: 'malformed' }
}

/**
 * Makes the move that was asked for, or ends one the last process died in. Call it before any
 * file of the state folder is read. Null when there was nothing to do. It throws when the change
 * could be ended neither way or the pending request file could not be read, and then no host may
 * start; the next start tries again.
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

  const journal = { step: options.step, last: databasesStep(userDataPath, options) }
  const { outcome, id: whose } = await recoverJournal(work, journal)
  const read = await readRequest(file, options.readRequestFile)
  if (read.kind === 'missing') return null
  if (read.kind === 'malformed') {
    await rm(file, { force: true })
    return null
  }
  const { request } = read
  // What an earlier change left behind says nothing about this one.
  if (whose === request.id) {
    if (outcome === 'finished') return settle(request)
    // One that already ended this way once is not tried over and over at every start.
    return settle(request, t('project.folderInterrupted'))
  }

  const last = await lastMove(userDataPath)
  if (last?.id === request.id) {
    await rm(file, { force: true })
    return last
  }

  const move: PathMove = { from: request.from, to: request.to, platform: options.platform }
  try {
    // The process died after the change was made and before it was noted here.
    if ((await storedMoves(userDataPath, options.log)).some(({ id }) => id === request.id)) {
      return settle(request)
    }
    const projects = await storedProjects(userDataPath)
    const known = projects.some(
      (project) => pathKey(project.path, move.platform) === pathKey(move.from, move.platform),
    )
    if (!known) throw new Error(t('project.noProject', { path: move.from }))
    const refusal = await moveRefusal(move.from, move.to, projects, move.platform)
    if (refusal) throw new Error(`${t('project.folderRefused')} (${refusal.reason})`)
    const missing = await missingSpace(userDataPath, move, options.free)
    if (missing > 0) throw new Error(t('project.folderSpace', { size: megabytes(missing) }))
    const ops = await opsFor(userDataPath, request, options)
    const { id, from, to } = request
    await runJournal(work, { id, ops, data: { from, to } }, journal)
  } catch (error) {
    if (error instanceof Interrupted || error instanceof StuckError) throw error
    return settle(request, reasonOf(error))
  }
  return settle(request)
}

/** The system's code where there is one, as its message repeats the file's path. */
function causeOf({ cause }: FileError): string {
  const { code, message } = cause as NodeJS.ErrnoException
  // SQLite has one code for everything and says what is wrong in the message.
  return code === undefined || code === 'ERR_SQLITE_ERROR' ? message : code
}

/** What to tell the user, with the file that was in the way and what to do about it. */
function reasonOf(error: unknown): string {
  if (isDiskFullError(error)) return t('project.folderDiskFull')
  if (!(error instanceof FileError)) return (error as Error).message
  return t('project.folderFile', { file: error.file, reason: causeOf(error) })
}

/** The same for one that keeps the host from starting until the change can be ended. */
export function stuckMessage(error: StuckError): string {
  const { file, state } = error
  if (state === 'damaged') return t('project.folderDamaged', { file })
  if (isDiskFullError(error)) return t('project.folderStuckFull')
  const key = state === 'forward' ? 'project.folderHalf' : 'project.folderStuck'
  return t(key, { file, reason: causeOf(error) })
}
