import type { TFunction } from 'i18next'
import type { SessionSummary } from '@shared/agent-host'
import { githubReferenceFromLink, schemelessGitHubLinks } from '@shared/git'
import { subagentRunning } from '@shared/session-groups'
import type { BackgroundTaskView, ThreadState } from '@shared/thread'
import { labelText, toolLabel } from '@renderer/features/session/entries/helpers'
import { ansiRuns } from '@renderer/features/session/entries/shell'
import type { SubagentDigest, SubagentStep } from '@renderer/features/session/subagent/progress'
import { listedSubagents } from '@renderer/features/sidebar/subagents'

export interface BoardActivity {
  /** Background tasks, sub-agents and child sessions at work. */
  running: number
  /** Sub-agents and child sessions waiting for the user's answer. */
  needs: number
}

/**
 * Whether a session belongs to `parentId`'s board: its unarchived sub-agents and child sessions
 * (such as those started through `start_session`), excluding prepared drafts.
 */
export function isBoardChild(
  child: Pick<SessionSummary, 'parentId' | 'origin' | 'archivedAt' | 'prepared'>,
  parentId: string,
): boolean {
  return (
    child.parentId === parentId &&
    (child.origin === 'subagent' || child.origin === 'user') &&
    child.archivedAt === null &&
    !child.prepared
  )
}

const childIndexes = new WeakMap<
  Readonly<Record<string, SessionSummary>>,
  Map<string, SessionSummary[]>
>()

/**
 * The sessions under each parent, made once for each version of the sessions: every pane's board
 * button reads its children on every update, which scanned every session each time.
 */
function childrenOf(
  byId: Readonly<Record<string, SessionSummary>>,
  parentId: string,
): readonly SessionSummary[] {
  let index = childIndexes.get(byId)
  if (!index) {
    index = new Map()
    for (const session of Object.values(byId)) {
      if (!session.parentId) continue
      const list = index.get(session.parentId)
      if (list) list.push(session)
      else index.set(session.parentId, [session])
    }
    childIndexes.set(byId, index)
  }
  return index.get(parentId) ?? []
}

/** Unarchived sub-agents and child sessions under `parentId`, deduplicated by id. */
export function boardChildren(
  byId: Readonly<Record<string, SessionSummary>>,
  parentId: string,
): SessionSummary[] {
  const seen = new Set<string>()
  const out: SessionSummary[] = []
  for (const child of childrenOf(byId, parentId)) {
    if (!isBoardChild(child, parentId) || seen.has(child.id)) continue
    seen.add(child.id)
    out.push(child)
  }
  return out
}

/** Running and waiting counts across `parentId`'s board children. */
export function boardChildActivity(
  byId: Readonly<Record<string, SessionSummary>>,
  parentId: string,
): BoardActivity {
  let running = 0
  let needs = 0
  for (const child of boardChildren(byId, parentId)) {
    if (subagentWaiting(child)) needs++
    else if (subagentRunning(child)) running++
  }
  return { running, needs }
}

/**
 * Live keys for `parentId`'s board children, for the board button's unread dot. A child that starts
 * waiting for the user is news again, so its state is part of its key.
 */
export function boardChildKeys(
  byId: Readonly<Record<string, SessionSummary>>,
  parentId: string,
): string[] {
  const keys: string[] = []
  for (const child of boardChildren(byId, parentId)) {
    if (subagentWaiting(child)) keys.push(`agent:${child.id}:needs`)
    else if (subagentRunning(child)) keys.push(`agent:${child.id}:running`)
  }
  return keys
}

/** Running tasks first, the latest started first, then the ended ones, the latest ended first. */
export function backgroundOrder(tasks: readonly BackgroundTaskView[]): BackgroundTaskView[] {
  const running = tasks.filter((task) => task.status === 'running')
  const ended = tasks.filter((task) => task.status !== 'running')
  return [
    ...running.sort((a, b) => b.startedAt - a.startedAt),
    ...ended.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt)),
  ]
}

export function subagentWaiting(child: Pick<SessionSummary, 'status'>): boolean {
  return child.status === 'awaiting_permission'
}

export function subagentFailed(child: Pick<SessionSummary, 'status' | 'attention'>): boolean {
  return child.status === 'failed' || child.attention === 'error'
}

/** The sub-agents and child sessions the way the board lists them: those waiting for the user, then the rest. */
export function boardSubagents(children: readonly SessionSummary[]): SessionSummary[] {
  const seen = new Set<string>()
  const unique = children.filter((child) => {
    if (seen.has(child.id)) return false
    seen.add(child.id)
    return true
  })
  const listed = listedSubagents(unique, true)
  return [...listed.filter(subagentWaiting), ...listed.filter((child) => !subagentWaiting(child))]
}

/** The last line a command printed that says something; a progress bar's last redraw counts. */
export function lastLine(output: string): string | null {
  const plain = ansiRuns(output)
    .map((run) => run.text)
    .join('')
  const lines = plain.split(/\r\n|\r|\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line) return line
  }
  return null
}

/** How an ended task finished in a few words: the exit code its agent reported, else why it failed. */
export function endedNote(task: BackgroundTaskView, t: TFunction<'board'>): string | null {
  if (task.status === 'running') return null
  const code = /\(exit code (-?\d+)\)/.exec(task.summary ?? '')?.[1]
  if (code !== undefined) return t('detail.exit', { code })
  return task.status === 'failed' ? task.summary : null
}

function stepText(
  step: Pick<SubagentStep, 'toolKind' | 'title' | 'locations' | 'rawInput'>,
  projectPath: string,
) {
  return labelText(toolLabel(step, projectPath))
}

/** What a sub-agent is doing now: its call in flight, else null. */
export function currentStep(digest: SubagentDigest | null, projectPath: string): string | null {
  const step = digest?.steps.findLast((s) => s.status === 'in_progress' || s.status === 'pending')
  return step ? stepText(step, projectPath) : null
}

/** What a waiting sub-agent asks to do, else null. */
export function askedStep(digest: SubagentDigest | null, projectPath: string): string | null {
  const step = digest?.steps.find((s) => s.waiting)
  return step ? stepText(step, projectPath) : null
}

/** An artifact the thread wrote, by the thread's last entry about it. */
export interface BoardArtifact {
  entryId: string
  artifactId: string
}

// Read once per order: an entry's kind, action and artifact never change after it is added.
const written = new WeakMap<readonly string[], BoardArtifact[]>()

/** The artifacts the thread wrote and did not delete, the latest written first. */
export function threadArtifacts({
  order,
  byId,
}: Pick<ThreadState, 'order' | 'byId'>): BoardArtifact[] {
  const cached = written.get(order)
  if (cached) return cached
  const last = new Map<string, { entryId: string; deleted: boolean }>()
  for (const id of order) {
    const entry = byId[id]
    if (entry?.kind !== 'artifact') continue
    // Deleting first moves the artifact to the end of the map's order.
    last.delete(entry.artifactId)
    last.set(entry.artifactId, { entryId: entry.id, deleted: entry.action === 'delete' })
  }
  const artifacts = [...last]
    .filter(([, entry]) => !entry.deleted)
    .map(([artifactId, entry]) => ({ entryId: entry.entryId, artifactId }))
    .reverse()
  written.set(order, artifacts)
  return artifacts
}

const HTTPS_GITHUB_URL =
  /https:\/\/(?:www\.)?github\.com\/[^\s<>"'`)\]}\u3000-\u303f\u4e00-\u9fff]+/g

function extractGitHubReferences(text: string): string[] {
  if (!text.includes('github.com/')) return []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (href: string) => {
    const cleaned = href.replace(/[.,;:!?]+$/, '')
    const ref = githubReferenceFromLink(cleaned)
    if (!ref || seen.has(ref.url)) return
    seen.add(ref.url)
    out.push(ref.url)
  }
  for (const match of text.matchAll(HTTPS_GITHUB_URL)) push(match[0])
  for (const link of schemelessGitHubLinks(text)) push(link.url)
  return out
}

/**
 * Canonical GitHub PR/issue/stack URLs mentioned in live thread replies and prompts, latest first.
 * Keeps the board's Status section responsive in real time without waiting on SQLite output polling.
 */
// A board reads the references again on every update of any thread, and the thread on every
// patch: the whole result is kept for its state, and each entry's links for the entry, which is
// replaced, not changed, when it grows.
const referenced = new WeakMap<
  ThreadState['byId'],
  { order: ThreadState['order']; references: string[] }
>()
const entryReferences = new WeakMap<object, string[]>()

export function threadReferences({ order, byId }: Pick<ThreadState, 'order' | 'byId'>): string[] {
  const kept = referenced.get(byId)
  if (kept?.order === order) return kept.references
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry || (entry.kind !== 'agent' && entry.kind !== 'user')) continue
    let found = entryReferences.get(entry)
    if (!found) {
      found = extractGitHubReferences(
        entry.kind === 'agent'
          ? entry.markdown
          : entry.content
              .map((part) => (part.type === 'text' ? part.text : ''))
              .filter(Boolean)
              .join('\n'),
      )
      entryReferences.set(entry, found)
    }
    for (let j = found.length - 1; j >= 0; j--) {
      const url = found[j]!
      if (seen.has(url)) continue
      seen.add(url)
      out.push(url)
    }
  }
  referenced.set(byId, { order, references: out })
  return out
}

/** The counts in words, each null when zero: "3 running" and "1 needs you". */
export function summaryParts(
  t: TFunction<'board'>,
  { running, needs }: BoardActivity,
): { running: string | null; needs: string | null } {
  return {
    running: running > 0 ? t('summary.running', { count: running }) : null,
    needs: needs > 0 ? t('summary.needs', { count: needs }) : null,
  }
}

export const DRAWER_AUTO_PEEK_MS = 5_000

export type DrawerSectionId = 'agents' | 'terminals' | 'status' | 'artifacts'

export const DRAWER_SECTIONS: readonly DrawerSectionId[] = [
  'agents',
  'terminals',
  'status',
  'artifacts',
]

export interface DrawerPartitionKeys {
  shown: readonly string[]
  folded: readonly string[]
}

export interface DrawerPartitionSnapshot {
  shown: Set<string>
  folded: Set<string>
}

export interface DrawerAutoPeekOptions {
  /** Per-section readiness flag; sections whose data is still loading (`false`) skip auto-peek. */
  ready?: Partial<Record<DrawerSectionId, boolean>>
  /** Per-section parent open state; collapsed sections (`false`) never trigger auto-peek. */
  sectionOpen?: Partial<Record<DrawerSectionId, boolean>>
  /** Per-section manual `+N` drawer state; manually toggled drawers (`true` or `false`) skip auto-peek. */
  historyOpen?: Partial<Record<DrawerSectionId, boolean>>
}

/**
 * Returns section ids where an item moved from the visible list into the folded `+N` drawer
 * between consecutive renders (skipping initial mount, session switches, loading transitions,
 * collapsed sections, and manually toggled drawers).
 */
export function detectDrawerAutoPeek(
  prev: Record<DrawerSectionId, DrawerPartitionSnapshot | null> | null,
  next: Record<DrawerSectionId, DrawerPartitionKeys>,
  options?: DrawerAutoPeekOptions,
): DrawerSectionId[] {
  if (!prev) return []
  const triggered: DrawerSectionId[] = []
  for (const id of DRAWER_SECTIONS) {
    if (options?.ready?.[id] === false) continue
    if (options?.sectionOpen?.[id] === false) continue
    if (options?.historyOpen?.[id] !== undefined) continue
    const p = prev[id]
    if (!p) continue
    const n = next[id]
    if (n.folded.some((key) => p.shown.has(key) && !p.folded.has(key))) {
      triggered.push(id)
    }
  }
  return triggered
}

function snapshotPartition(keys: DrawerPartitionKeys): DrawerPartitionSnapshot {
  return { shown: new Set(keys.shown), folded: new Set(keys.folded) }
}

export function snapshotPartitions(
  keys: Record<DrawerSectionId, DrawerPartitionKeys>,
  ready?: Partial<Record<DrawerSectionId, boolean>>,
): Record<DrawerSectionId, DrawerPartitionSnapshot | null> {
  return {
    agents: ready?.agents === false ? null : snapshotPartition(keys.agents),
    terminals: ready?.terminals === false ? null : snapshotPartition(keys.terminals),
    status: ready?.status === false ? null : snapshotPartition(keys.status),
    artifacts: ready?.artifacts === false ? null : snapshotPartition(keys.artifacts),
  }
}
