// The Artifacts page's list: the filters, then the groups and their order.

import type { ProjectIcon, ProjectRepository } from '@shared/agent-host'
import {
  ARTIFACT_KEEP_DELETED_MS,
  artifactModifiedAt,
  compareArtifactsByModifiedAt,
  type ArtifactSession,
  type ArtifactSummary,
} from '@shared/artifacts'
import type { AgentId } from '@shared/thread'
import { basename } from '@renderer/lib/format'

/**
 * How the page lays its cards out: one grid by recency, by name or in the user's own order, or a
 * group per project or session.
 */
export type ArtifactArrange = 'recent' | 'project' | 'session' | 'name' | 'custom'

export const ARRANGEMENTS: readonly ArtifactArrange[] = [
  'recent',
  'project',
  'session',
  'name',
  'custom',
]

/** What the status filter picks: changed since last opened, waiting for a reply, published. */
export type ArtifactStatus = 'updated' | 'reply' | 'published'

export const ARTIFACT_STATUSES: readonly ArtifactStatus[] = ['updated', 'reply', 'published']

/** The kinds Kettu makes: the types first, then pages. */
export type ArtifactKind = 'document' | 'slides' | 'sheet' | 'diagram' | 'web' | 'canvas'

export const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'document',
  'slides',
  'sheet',
  'diagram',
  'web',
  'canvas',
]

export function artifactKind(
  artifact: Pick<ArtifactSummary, 'type' | 'pages' | 'canvas'>,
): ArtifactKind {
  if (artifact.type) return artifact.type
  return artifact.canvas || artifact.pages >= 2 ? 'canvas' : 'web'
}

/** Changed since the owner last opened it, on a host that keeps that; never while being written. */
export function isUnseen(artifact: ArtifactSummary): boolean {
  const seen = artifact.seen
  return (
    seen !== undefined &&
    artifact.deletedAt === null &&
    artifact.editing.length === 0 &&
    (seen === null || seen < artifact.version)
  )
}

/** When this device last showed each artifact, by id. */
export type OpenedTimes = Readonly<Record<string, number>>

/** The `count` artifacts most recently modified. */
export function latestArtifacts(
  list: readonly ArtifactSummary[],
  count: number,
): ArtifactSummary[] {
  return [...list].sort(compareArtifactsByModifiedAt).slice(0, count)
}

/** Opened times as stored, keeping only well-formed entries. */
export function parseOpened(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  )
}

/**
 * The times with `id` shown at `at`; once the lists are known (`known`), only artifacts still on
 * this computer keep theirs.
 */
export function withOpened(
  opened: OpenedTimes,
  id: string,
  at: number,
  known: ReadonlySet<string> | null,
): Record<string, number> {
  const next: Record<string, number> = { [id]: at }
  for (const [other, time] of Object.entries(opened)) {
    if (other !== id && (!known || known.has(other))) next[other] = time
  }
  return next
}

/** What the project filter picks for the artifacts under No project; a folder is never empty. */
export const NO_PROJECT = ''

export interface ListFilter {
  /** Text the title holds; blank keeps every title. */
  title: string
  kind: ArtifactKind | null
  /** Projects' folders, or NO_PROJECT; none keeps every project. */
  project: readonly string[]
  /** The agents of the session it shows under; none keeps every artifact. */
  agent?: readonly AgentId[]
  /** The agent of an artifact's session, null when it was imported or its session is gone. */
  agentOf?: (sessionId: string) => AgentId | null
  /** Statuses, any of which keeps an artifact; none keeps every artifact. */
  status?: readonly ArtifactStatus[]
  hasStatus?: (artifact: ArtifactSummary, status: ArtifactStatus) => boolean
}

/** A group's heading; the page names it. */
export type GroupKind =
  | {
      kind: 'project'
      path: string
      name: string
      icon?: ProjectIcon
      repositories?: ProjectRepository[]
    }
  | { kind: 'no-project' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'all' }

export interface Group {
  key: string
  of: GroupKind
  artifacts: ArtifactSummary[]
}

export interface ListContext {
  /** The sidebar's projects, in its order. */
  projects: readonly {
    path: string
    name: string
    icon?: ProjectIcon
    repositories?: ProjectRepository[]
  }[]
  /** Names in the interface language, with numbers in numeric order. */
  collator: Intl.Collator
  /** An artifact's place in the user's own order, the lowest first. */
  rank?: (artifact: ArtifactSummary) => number
}

/** Folded for matching: no case, no accents. */
export function foldForMatch(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase()
}

/**
 * Where `query` first stands in `text`, ignoring case, for marking it; null when it does not, as
 * when only its accents differ, which the filter still matches.
 */
export function matchAt(text: string, query: string): { from: number; to: number } | null {
  if (!query) return null
  const lower = text.toLocaleLowerCase()
  if (lower.length !== text.length) return null
  const from = lower.indexOf(query.toLocaleLowerCase())
  return from < 0 ? null : { from, to: from + query.length }
}

/** The artifacts the filter keeps: the title holds its text, of its kind, in its project. */
export function filterArtifacts(
  list: readonly ArtifactSummary[],
  { title, kind, project, agent = [], agentOf, status = [], hasStatus }: ListFilter,
): ArtifactSummary[] {
  const wanted = foldForMatch(title.trim())
  return list.filter(
    (artifact) =>
      (!wanted || foldForMatch(artifact.title).includes(wanted)) &&
      (!kind || artifactKind(artifact) === kind) &&
      (agent.length === 0 || agent.includes(agentOf?.(artifact.sessionId) as AgentId)) &&
      (status.length === 0 || status.some((s) => hasStatus?.(artifact, s))) &&
      (project.length === 0 ||
        (artifact.scratch ? project.includes(NO_PROJECT) : project.includes(artifact.project))),
  )
}

/** The agents whose sessions made the artifacts, in the order given, for the agent filter. */
export function agentsOf(
  list: readonly ArtifactSummary[],
  agentOf: (sessionId: string) => AgentId | null,
  order: readonly AgentId[],
): AgentId[] {
  const found = new Set<AgentId>()
  for (const artifact of list) {
    const agent = agentOf(artifact.sessionId)
    if (agent) found.add(agent)
  }
  return [...order.filter((id) => found.has(id)), ...[...found].filter((id) => !order.includes(id))]
}

/** The projects the artifacts are in, in the grouping's order, for the project filter. */
export function projectsOf(
  list: readonly ArtifactSummary[],
  context: Pick<ListContext, 'projects' | 'collator'>,
): GroupKind[] {
  return projectGroups(list, context).map((group) => group.of)
}

/**
 * The page's groups, from artifacts already filtered: one grid, or a group per project or session
 * with the most recently active first. Cards go by recency, by name or as the user put them.
 */
export function groupArtifacts(
  list: readonly ArtifactSummary[],
  arrange: ArtifactArrange,
  context: ListContext,
): Group[] {
  const time = (artifact: ArtifactSummary): number => artifactModifiedAt(artifact) ?? 0
  const { collator, rank } = context
  const cards = [...list].sort((a, b) =>
    arrange === 'name'
      ? collator.compare(a.title, b.title) || compareArtifactsByModifiedAt(a, b)
      : arrange === 'custom' && rank
        ? rank(a) - rank(b) || compareArtifactsByModifiedAt(a, b)
        : compareArtifactsByModifiedAt(a, b),
  )
  if (cards.length === 0) return []
  if (arrange === 'recent' || arrange === 'name' || arrange === 'custom') {
    return [{ key: 'all', of: { kind: 'all' }, artifacts: cards }]
  }
  if (arrange === 'session') {
    // The cards are newest first, so each session's first card sets its place.
    const bySession = new Map<string, ArtifactSummary[]>()
    for (const artifact of cards) {
      const mine = bySession.get(artifact.sessionId)
      if (mine) mine.push(artifact)
      else bySession.set(artifact.sessionId, [artifact])
    }
    return [...bySession].map(([sessionId, artifacts]) => ({
      key: `session\n${sessionId}`,
      of: { kind: 'session', sessionId },
      artifacts,
    }))
  }
  return projectGroups(cards, context).sort(
    (a, b) => time(b.artifacts[0]!) - time(a.artifacts[0]!) || a.key.localeCompare(b.key),
  )
}

/** Projects in the sidebar's order, then folders no longer in the sidebar by name, then No project. */
function projectGroups(
  cards: readonly ArtifactSummary[],
  context: Pick<ListContext, 'projects' | 'collator'>,
): Group[] {
  const byFolder = new Map<string, ArtifactSummary[]>()
  const scratch: ArtifactSummary[] = []
  for (const artifact of cards) {
    if (artifact.scratch) {
      scratch.push(artifact)
      continue
    }
    const mine = byFolder.get(artifact.project)
    if (mine) mine.push(artifact)
    else byFolder.set(artifact.project, [artifact])
  }
  const groups: Group[] = []
  for (const project of context.projects) {
    const mine = byFolder.get(project.path)
    if (!mine) continue
    byFolder.delete(project.path)
    groups.push({ key: project.path, of: { kind: 'project', ...project }, artifacts: mine })
  }
  const removed = [...byFolder].map(([path, artifacts]) => ({
    key: path,
    of: { kind: 'project', path, name: basename(path) } as const,
    artifacts,
  }))
  removed.sort((a, b) => context.collator.compare(a.of.name, b.of.name))
  groups.push(...removed)
  if (scratch.length)
    groups.push({ key: 'no-project', of: { kind: 'no-project' }, artifacts: scratch })
  return groups
}

/** New session's draft with the line that asks for a kind: after a blank line when it has text. */
export function withAskLine(draft: string, line: string): string {
  const written = draft.replace(/\s+$/, '')
  return written ? `${written}\n\n${line}` : line
}

/** How many sessions the artifact's top shows as avatars before it counts the rest. */
const PRESENCE_SHOWN = 3

export interface PresenceShown {
  all: ArtifactSession[]
  shown: ArtifactSession[]
  more: number
}

/**
 * Who shows at an artifact's top: the editing sessions first, then the reading ones, each in the
 * order it started; three at most, or two and the count of the rest from four.
 */
export function presenceShown(sessions: readonly ArtifactSession[]): PresenceShown {
  const all = [
    ...sessions.filter((session) => session.editing),
    ...sessions.filter((session) => !session.editing),
  ]
  if (all.length <= PRESENCE_SHOWN) return { all, shown: all, more: 0 }
  const shown = all.slice(0, PRESENCE_SHOWN - 1)
  return { all, shown, more: all.length - shown.length }
}

const DAY = 24 * 60 * 60 * 1000

/** Whole days before Recently deleted removes an artifact for good: 30 on the day it went. */
export function daysLeft(deletedAt: number, now: number): number {
  // `now` ticks every 30 s, so a deletion just made can be newer than it.
  const since = Math.max(0, now - deletedAt)
  return Math.max(1, Math.ceil((ARTIFACT_KEEP_DELETED_MS - since) / DAY))
}
