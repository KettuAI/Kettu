// When a project's repositories are read again after a turn: those the turn worked in at once, the
// others, which only a command that does not name them can have changed, within minutes. A project
// that no view shows waits until one does. The lists of files of its folders follow the turn too.

import type { Project, SessionSummary } from '@shared/agent-host'
import { diffPathOf, toolContentItems, type ThreadEntry, type ToolEntry } from '@shared/thread'
import { isReadOnlyCommand } from '@renderer/features/session/media/tool-changes'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { sessionFolder } from '@renderer/lib/session-folder'
import { loadProjectRepositories, shownRepositoryProjects, staleRepositories } from './git'
import { isPathWithinRepo, repoPathBasename } from './project-repos'
import { useProjectsStore } from './projects'
import { useThreadsStore } from './threads'

/** Turns that end close together are read for once. */
const SETTLE_MS = 1_500
/** The longest a host answers from what it read before. */
const OTHERS_AFTER_MS = 2 * 60_000
/** The most repositories a request may name. */
const MAX_NAMED = 128

interface Turn {
  sessionId: string
  /** The folder its session works in. */
  folder: string
  /** The prompt it began with; undefined when this window does not hold it. */
  prompt: string | undefined
}

/** By project, the turns that just ended in it. */
const ended = new Map<string, { turns: Turn[]; timer: ReturnType<typeof setTimeout> }>()
/** By project, what reads the repositories its turns did not work in. */
const waits = new Map<string, ReturnType<typeof setTimeout>>()
/** By project, how many views beside the panes show its repositories. */
const viewers = new Map<string, number>()

function isShown(projectPath: string): boolean {
  if (isPageHidden()) return false
  return viewers.has(projectPath) || shownRepositoryProjects().has(projectPath)
}

function readAll(projectPath: string): void {
  void loadProjectRepositories(projectPath, { force: true }).catch(() => {})
}

function readIfStale(projectPath: string): void {
  if (staleRepositories.has(projectPath) && isShown(projectPath)) readAll(projectPath)
}

function turnOf(summary: SessionSummary): Turn {
  const sessionId = summary.id
  return { sessionId, folder: sessionFolder(summary), prompt: lastPrompt(sessionId) }
}

/**
 * Which of the folders the session's turn that just ended ran in, edited or named, in its reply as
 * well; all of them when that is not known.
 */
export function foldersOfTurn(summary: SessionSummary, folders: ReadonlySet<string>): Set<string> {
  const touched = touchedBy([turnOf(summary)], true)
  return new Set(touched ? [...folders].filter(touched) : folders)
}

/** A turn ended in the project, which has several repositories. */
export function projectTurnEnded(projectPath: string, summary: SessionSummary): void {
  const before = ended.get(projectPath)
  clearTimeout(before?.timer)
  const turns = [...(before?.turns ?? []), turnOf(summary)]
  const timer = setTimeout(() => {
    ended.delete(projectPath)
    readAfter(projectPath, turns)
  }, SETTLE_MS)
  ended.set(projectPath, { turns, timer })
}

function readAfter(projectPath: string, turns: readonly Turn[]): void {
  const project = useProjectsStore.getState().projects.find(({ path }) => path === projectPath)
  if (!project) return
  staleRepositories.add(projectPath)
  if (!isShown(projectPath)) return
  const only = workedIn(project, turns)
  if (only === null) {
    readAll(projectPath)
    return
  }
  if (only.length > 0) void loadProjectRepositories(projectPath, { only }).catch(() => {})
  if (waits.has(projectPath)) return
  const timer = setTimeout(() => {
    waits.delete(projectPath)
    readIfStale(projectPath)
  }, OTHERS_AFTER_MS)
  waits.set(projectPath, timer)
}

/** The repositories the turns ran in, edited or named in a command; null when that is not known. */
function workedIn(project: Project, turns: readonly Turn[]): string[] | null {
  const repositories = (project.repositories ?? []).filter((repo) => repo.git && !repo.missing)
  const touched = touchedBy(turns)
  if (!touched) return null
  const found = repositories.filter(({ path }) => touched(path))
  if (found.length === repositories.length || found.length > MAX_NAMED) return null
  return found.map(({ path }) => path)
}

/** Tells the folders the turns worked in; null when that is not known. */
function touchedBy(
  turns: readonly Turn[],
  withReplies = false,
): ((folder: string) => boolean) | null {
  const named: string[] = []
  for (const turn of turns) {
    const texts = namedInTurn(turn, withReplies)
    if (!texts) return null
    named.push(...texts)
  }
  return (path) => {
    if (turns.some(({ folder }) => isPathWithinRepo(folder, path))) return true
    const name = repoPathBasename(path).toLowerCase()
    return named.some((text) => text.includes(name))
  }
}

const isPrompt = (entry: ThreadEntry | undefined): boolean =>
  entry?.kind === 'user' && !entry.steered && !entry.shown

function lastPrompt(sessionId: string): string | undefined {
  const thread = useThreadsStore.getState().replicas[sessionId]?.state
  return thread?.order.findLast((id) => isPrompt(thread.byId[id]))
}

/** What the calls since the turn's prompt named; null when this window does not hold them all. */
function namedInTurn({ sessionId, prompt }: Turn, withReplies: boolean): string[] | null {
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state || replica.gap || prompt === undefined) return null
  const { order, byId } = replica.state
  const from = order.lastIndexOf(prompt)
  if (from < 0) return null
  const texts: string[] = []
  for (const id of order.slice(from)) {
    const entry = byId[id]
    const text = entry?.kind === 'tool' ? namedInCall(entry) : ''
    if (entry?.kind === 'subagent' || text === null) return null
    texts.push(withReplies && entry?.kind === 'agent' ? entry.markdown.toLowerCase() : text)
  }
  return texts
}

/** Empty for a call that only read; null for one whose long input the window was not sent. */
function namedInCall(entry: ToolEntry): string | null {
  const { toolKind, title, rawInput } = entry
  if (toolKind === 'read' || toolKind === 'search' || toolKind === 'fetch') return ''
  const texts = entry.locations.map(({ path }) => path)
  for (const item of toolContentItems(entry)) {
    const path = diffPathOf(item)
    if (path !== null) texts.push(path)
  }
  // The input of an edit holds what it wrote, which its files already tell enough about.
  if (toolKind !== 'edit' || texts.length === 0) {
    if (rawInput === undefined && 'rawInputDigest' in entry) return null
    if (toolKind === 'execute' && isReadOnlyCommand(rawInput ?? title)) return ''
    texts.push(title, rawInput ?? '')
  }
  return texts.join('\n').toLowerCase()
}

/** Reads the project's repositories for a view that shows them, until the call it returns. */
export function showRepositories(projectPath: string): () => void {
  viewers.set(projectPath, (viewers.get(projectPath) ?? 0) + 1)
  const force = staleRepositories.has(projectPath)
  void loadProjectRepositories(projectPath, { force }).catch(() => {})
  return () => {
    const count = (viewers.get(projectPath) ?? 1) - 1
    if (count > 0) viewers.set(projectPath, count)
    else viewers.delete(projectPath)
  }
}

subscribePageVisibility((hidden) => {
  if (hidden) return
  for (const projectPath of staleRepositories) readIfStale(projectPath)
})
