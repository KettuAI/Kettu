import { ALREADY_ANSWERED } from '@shared/agent-host'
import { singleLineCommandPreview } from '@shared/command-preview'
import type { ToolDrawing } from '@shared/drawing'
import { hookFailureSummary, parseHookFailureEntry } from '@shared/hook-failure'
import { isMcpToolDisplay, mcpToolSummaryOf, parseJsonToolInput } from '@shared/mcp-call'
import {
  entryMessageId,
  isDiffContentItem,
  toolContentItems,
  type DiffContentItem,
  type FormValues,
  type FromDevice,
  type PermissionKind,
  type QuestionAnswer,
  type SessionStatus,
  type ToolEntry,
  type ToolKind,
} from '@shared/thread'
import { basename, duration, relativePath } from '@renderer/lib/format'
import { errorCode, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { usePluginRefsStore } from '@renderer/stores/plugin-refs'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTerminalsStore } from '@renderer/stores/terminals'
import { nameHints } from '../project-names'
import { agyLabel, type AgentSessionName } from './agy-tools'
import { mcpLabel, type CallNames } from './mcp-tools'
import { drawingOfEntry, drawnCount } from './row-pictures'
import { commandOutput, extractCommandContent } from './shell'
import { stopReasonText } from './turn-end'

export { commandOutput, extractCommandContent, stopReasonText }

/**
 * Brings a card that waits for the user into view while its thread follows the end. A reader
 * further up stays where they are, and the jump-to-latest button shows the wait instead.
 */
export function revealWaiting(card: HTMLElement | null): void {
  const viewport = card?.closest('[data-slot="message-scroller-viewport"]')
  // MessageScroller leaves `end` out while it follows the end or is there.
  if (viewport?.getAttribute('data-scrollable')?.split(' ').includes('end')) return
  card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

/** A Collapsible panel animating its height, the one layout animation the design allows. */
export const PANEL =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-(--duration-base) ease-out-expo data-ending-style:h-0 data-starting-style:h-0'

type FileKind = 'read' | 'edit' | 'delete' | 'move'

const FILE_KINDS: Partial<Record<ToolKind, FileKind>> = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
}

// Read when a row draws, so a name that arrives later shows on the row's next update.
const CALL_NAMES: CallNames = {
  session: (id) => {
    const summary = useSessionsStore.getState().byId[id]
    return summary ? sessionTitle(summary) : null
  },
  terminal: (id) => {
    const terminal = useTerminalsStore.getState().byId[id]
    return terminal ? (terminal.name ?? (terminal.title || terminal.shell)) : null
  },
  plugin: (tool) => {
    for (const sources of Object.values(usePluginRefsStore.getState().byHost)) {
      const source = sources.find((item) => item.tools?.includes(tool))
      if (source) return source.title
    }
    return null
  },
}

// agy names its sub-agents and the sessions it messages by its own ids for them.
const AGY_SESSION_NAME: AgentSessionName = (agentSessionId) => {
  for (const summary of Object.values(useSessionsStore.getState().byId)) {
    if (summary.agentId === 'antigravity' && summary.acpSessionId === agentSessionId) {
      return sessionTitle(summary)
    }
  }
  return null
}

export type ToolLabel = {
  verb: string | null
  target: string | null
  kind: 'path' | 'command' | 'title' | 'tool'
  /** Every file of an edit whose target names only the first, a line each. */
  files?: string
}

/** The files an edit touched, each once: those of its diffs, else its locations. */
function editedPaths(entry: Pick<ToolEntry, 'locations'> & Partial<Pick<ToolEntry, 'content'>>) {
  // Codex sends a patch's files only in its diffs, and locations only with a permission request.
  const diffs = entry.content ? toolContentItems({ content: entry.content }) : []
  const paths = diffs.filter(isDiffContentItem).map((d) => d.path)
  return [...new Set(paths.length > 0 ? paths : entry.locations.map((l) => l.path))]
}

/**
 * What the header names: a verb with a path or command, an MCP tool by its name with what it acts
 * on, or the agent's own title. A finished call's verb is in the past tense ("Edited", "Ran").
 */
export function toolLabel(
  entry: Pick<ToolEntry, 'toolKind' | 'title' | 'locations' | 'rawInput'> &
    Partial<Pick<ToolEntry, 'status' | 'content' | 'description' | 'drawing'>>,
  projectPath: string,
  done = false,
): ToolLabel {
  const drawing = drawingOfEntry(entry)
  if (drawing) {
    return {
      verb: i18n.t(drawing.state === 'drawing' ? 'session:drawing.making' : 'session:drawing.make'),
      target: drawing.prompt ?? null,
      kind: 'tool',
    }
  }
  const mcp = mcpLabel(entry, projectPath, CALL_NAMES) ?? agyLabel(entry, AGY_SESSION_NAME)
  if (mcp) return mcp
  const hookFailure = parseHookFailureEntry(entry)
  if (hookFailure) {
    const { hookEvent: event, hookMatcher: matcher } = hookFailure
    const name = !event
      ? null
      : matcher
        ? i18n.t('session:tool.hookNameMatcher', { event, matcher })
        : i18n.t('session:tool.hookName', { event })
    return {
      verb: i18n.t('session:tool.hookFailed'),
      target: hookFailureSummary(hookFailure, name) || null,
      kind: 'tool',
    }
  }
  const verbs = done ? 'session:tool.verbDone' : 'session:tool.verb'
  const fileKind = FILE_KINDS[entry.toolKind]
  const location = entry.locations[0]?.path
  const edited = fileKind === 'edit' ? editedPaths(entry) : []
  if (edited.length > 1) {
    return {
      verb: i18n.t(`${verbs}.edit`),
      target: i18n.t('session:tool.filesMore', {
        name: basename(edited[0]!),
        count: edited.length - 1,
        total: edited.length,
      }),
      kind: 'title',
      files: edited.map((path) => relativePath(path, projectPath)).join('\n'),
    }
  }
  if (fileKind && location) {
    return {
      verb: i18n.t(`${verbs}.${fileKind}`),
      target: relativePath(location, projectPath),
      kind: 'path',
    }
  }
  if (entry.toolKind === 'execute') {
    // Non-shell tools misclassified as `execute` carry JSON arguments (such as `{}`) instead of a
    // shell command; keep their tool title visible rather than rendering `Run {}`.
    if (parseJsonToolInput(entry.rawInput) !== null) {
      const titled = entry.title.replace(/^run\s+/i, '').trim()
      if (titled !== '') {
        const summary = mcpToolSummaryOf(entry.rawInput, [titled])
        if (summary) return { verb: titled, target: summary, kind: 'tool' }
        if (/^\S+\s*[:：]\s*\S+$/.test(titled)) {
          return { verb: null, target: titled, kind: 'title' }
        }
        return { verb: i18n.t(`${verbs}.run`), target: titled, kind: 'tool' }
      }
    }
    // Without the input, the title is the agent's own label and may already say "Run".
    const target = entry.rawInput ?? entry.title.replace(/^run\s+/i, '')
    return { verb: i18n.t(`${verbs}.run`), target, kind: 'command' }
  }
  return { verb: null, target: entry.title, kind: 'title' }
}

/** A label as one line, as a card or a list names the call: "Read a.ts", "Find settings · proxy". */
export function labelText(label: ToolLabel): string {
  const target = label.target ? singleLineCommandPreview(label.target) : null
  if (!label.verb || !target) return label.verb ?? target ?? ''
  const separator = label.kind === 'tool' ? i18n.t('session:summary.separator') : ' '
  return `${label.verb}${separator}${target}`
}

/** An option's answer; `note` goes with an option that takes one, such as keeping on planning. */
export function respondToPermission(
  sessionId: string,
  requestId: string,
  optionId: string,
  note?: string,
) {
  return host('permissions.respond', {
    sessionId,
    requestId,
    optionId,
    ...(note ? { note } : {}),
  })
}

/** An MCP server's form, submitted with its values. */
export function respondWithValues(sessionId: string, requestId: string, values: FormValues) {
  return host('permissions.respond', { sessionId, requestId, values })
}

/** The answers to an ask's questions, only those given; none at all skips every one. */
export function respondToQuestions(
  sessionId: string,
  requestId: string,
  answers: QuestionAnswer[],
) {
  return host('permissions.respond', { sessionId, requestId, answers })
}

/**
 * Where the request a late answer went to was answered first: that device, or null for one of the
 * host's windows; undefined when the error says something else.
 */
export function answeredBy(error: unknown): FromDevice | null | undefined {
  if (errorCode(error) !== 'not_found') return undefined
  const data = (error as { data?: { reason?: unknown; device?: unknown } }).data
  if (data?.reason !== ALREADY_ANSWERED) return undefined
  const device = data.device as Partial<FromDevice> | null | undefined
  return typeof device?.id === 'string' && typeof device.name === 'string'
    ? { id: device.id, name: device.name }
    : null
}

/** The usual answer to a request: allowing it once, else the agent's first option. */
export function primaryOption(options: readonly { kind: PermissionKind }[]): number {
  return Math.max(
    0,
    options.findIndex((o) => o.kind === 'allow_once'),
  )
}

/** An option's name in parts, the `code` spans apart; an unpaired backtick reads as written. */
export function codeSpans(name: string): { text: string; code: boolean }[] {
  const parts = name.split('`')
  if (parts.length % 2 === 0) return [{ text: name, code: false }]
  return parts.map((text, i) => ({ text, code: i % 2 === 1 })).filter((part) => part.text !== '')
}

/** A run of completed lookups as one line: "Read a.ts, b.ts and 2 more · Searched 3 times". */
export function groupLabel(steps: RunStep[]): string {
  return runSummary(steps)
    .parts.map((part) => part.text)
    .join(i18n.t('session:summary.separator'))
}

type Diff = DiffContentItem

// The digests this window made of a diff that creates its file, which a digest does not say.
const creating = new WeakSet<Diff>()

/** Whether a diff creates its file. */
export function createsFile(diff: Diff): boolean {
  return diff.type === 'diff' ? diff.oldText === null && !diff.beforeUnknown : creating.has(diff)
}

export function markCreatesFile(digest: Diff): void {
  creating.add(digest)
}

/** A step of a folded run, as its summary counts it. */
export type RunStep =
  | { kind: 'thought'; durationMs?: number; streaming?: boolean }
  // An agent's write to project memory.
  | { kind: 'memory' }
  | {
      kind: 'tool'
      toolKind: ToolKind
      status: ToolEntry['status']
      /** The files it touched: an edit's from its diffs, else its first location. */
      paths: string[]
      /** An edit's diffs, which tell a created file and give the stats. */
      diffs?: Diff[]
      description?: string
      /** The agent's own name for the work this call is part of. */
      label?: string
      /** How many pictures a call that draws made. */
      drawn?: number
    }

const DRAWING_STATUS: Partial<Record<ToolDrawing['state'], ToolEntry['status']>> = {
  drawing: 'in_progress',
  failed: 'failed',
}

/** A tool call as a step of a folded run. */
export function toolStep(entry: ToolEntry): Extract<RunStep, { kind: 'tool' }> {
  const toolKind: ToolKind =
    entry.toolKind === 'execute' && isMcpToolDisplay(entry) ? 'other' : entry.toolKind
  const drawing = drawingOfEntry(entry)
  const base = {
    kind: 'tool' as const,
    toolKind,
    // A call can end before its picture is there, or bring none.
    status: drawing ? (DRAWING_STATUS[drawing.state] ?? entry.status) : entry.status,
    ...(drawing ? { drawn: drawnCount(entry) } : {}),
  }
  const description = {
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.label !== undefined ? { label: entry.label } : {}),
  }
  if (entry.toolKind !== 'edit') {
    const first = entry.locations[0]?.path
    return { ...base, paths: first !== undefined ? [first] : [], ...description }
  }
  const diffs = toolContentItems(entry).filter(isDiffContentItem)
  return { ...base, paths: editedPaths(entry), diffs, ...description }
}

/** A part of a fold line, with the diffs whose stats follow it. */
export interface SummaryPart {
  text: string
  /** What the part counts: a tool kind, a thought, a plan. */
  kind?: RunPart
  /** The file names inside `text`, which the fold line sets apart. */
  names?: string
  diffs?: Diff[]
}

type FilePart = 'read' | 'create' | 'edit' | 'delete' | 'move'

type RunPart =
  FilePart | 'thought' | 'plan' | 'memory' | 'execute' | 'search' | 'fetch' | 'drawing' | 'other'

/** What a step adds to a part: an edit adds one unit per file it touched. */
interface Unit {
  part: RunPart
  step: RunStep
  path?: string
  diffs?: Diff[]
}

function unitsOf(step: RunStep, created: Set<string>): Unit[] {
  if (step.kind !== 'tool') return [{ part: step.kind, step }]
  if (step.drawn !== undefined) return [{ part: 'drawing', step }]
  switch (step.toolKind) {
    case 'edit':
      if (step.paths.length === 0) return [{ part: 'edit', step, diffs: step.diffs }]
      // A file the run created stays Created through the edits that follow.
      return step.paths.map((path) => ({
        part: created.has(path) ? 'create' : 'edit',
        step,
        path,
        diffs: step.diffs?.filter((d) => d.path === path),
      }))
    case 'read':
    case 'delete':
    case 'move':
      return [{ part: step.toolKind, step, path: step.paths[0] }]
    case 'execute':
    case 'search':
    case 'fetch':
      return [{ part: step.toolKind, step }]
    default:
      return [{ part: 'other', step }]
  }
}

/** "Read a.ts", "Read a.ts, b.ts and 6 more", or "Read 3 files" when none has a path. */
function filesText(part: FilePart, paths: (string | undefined)[]): SummaryPart {
  const known = [...new Set(paths.filter((p) => p !== undefined))]
  // Files, not calls: the same file read twice counts once.
  const files = known.length + paths.filter((p) => p === undefined).length
  if (known.length === 0) return { text: i18n.t(`session:summary.${part}`, { count: files }) }
  const shown = known.slice(0, 2)
  // Two shown files that share a name add the folders that tell them apart.
  const hints = nameHints(shown)
  const names = shown
    .map((path) => {
      const hint = hints.get(path)
      return hint ? `${hint}/${basename(path)}` : basename(path)
    })
    .join(i18n.t('session:summary.nameSeparator'))
  const more = files - shown.length
  const text =
    more === 0
      ? i18n.t(`session:summary.${part}Named`, { names })
      : i18n.t(`session:summary.${part}More`, { names, more })
  return { text, names }
}

/** What a kind's units add to a fold line: its words, without the kind they stand for. */
function partsOf(part: RunPart, units: Unit[]): Omit<SummaryPart, 'kind'>[] {
  const n = units.length
  switch (part) {
    case 'thought': {
      const ms = units.reduce(
        (sum, u) => sum + (u.step.kind === 'thought' ? (u.step.durationMs ?? 0) : 0),
        0,
      )
      return [
        {
          text:
            ms >= 1000
              ? i18n.t('session:summary.thoughtFor', { duration: duration(ms) })
              : i18n.t('session:summary.thought'),
        },
      ]
    }
    case 'plan':
      return [{ text: i18n.t('session:summary.plan') }]
    case 'memory':
      return [{ text: i18n.t('session:summary.memory', { count: n }) }]
    case 'execute': {
      const only = units[0]?.step
      const description = n === 1 && only?.kind === 'tool' ? only.description : undefined
      return [{ text: description ?? i18n.t('session:summary.execute', { count: n }) }]
    }
    case 'search':
      return [{ text: i18n.t('session:summary.search', { count: n }) }]
    case 'fetch':
      return [{ text: i18n.t('session:summary.fetch', { count: n }) }]
    case 'drawing': {
      const made = units.reduce((sum, u) => sum + (u.step.kind === 'tool' ? u.step.drawn! : 0), 0)
      return [
        {
          text:
            made > 0
              ? i18n.t('session:drawing.made', { count: made })
              : i18n.t('session:drawing.make'),
        },
      ]
    }
    case 'other':
      return [{ text: i18n.t('session:summary.tool', { count: n }) }]
    default: {
      const files = filesText(
        part,
        units.map((u) => u.path),
      )
      if (part !== 'create' && part !== 'edit') return [files]
      return [{ ...files, diffs: units.flatMap((u) => u.diffs ?? []) }]
    }
  }
}

/**
 * A folded run's summary, "Read README.md and 6 more · Created offload.py · Ran 5 commands": one
 * part per kind in the order it first appears; a lone command is named by its description.
 * Thoughts name a part only in a run of nothing else: "Thought for 25 s".
 */
export function runSummary(steps: RunStep[]): {
  parts: SummaryPart[]
  failed: number
  running: boolean
} {
  const created = new Set<string>()
  for (const step of steps) {
    if (step.kind !== 'tool') continue
    for (const diff of step.diffs ?? []) if (createsFile(diff)) created.add(diff.path)
  }
  const byPart = new Map<RunPart, Unit[]>()
  for (const step of steps) {
    for (const unit of unitsOf(step, created)) {
      const list = byPart.get(unit.part)
      if (list) list.push(unit)
      else byPart.set(unit.part, [unit])
    }
  }
  const named = byPart.size > 1 ? [...byPart].filter(([part]) => part !== 'thought') : [...byPart]
  const parts = named.flatMap(([part, units]): SummaryPart[] =>
    partsOf(part, units).map((text) => ({ ...text, kind: part })),
  )
  return {
    parts,
    failed: steps.filter((s) => s.kind === 'tool' && s.status === 'failed').length,
    running: steps.some((s) => {
      if (s.kind === 'memory') return false
      if (s.kind === 'thought') return !!s.streaming
      return s.status === 'pending' || s.status === 'in_progress'
    }),
  }
}

/** The names an agent gave the work of a run's tool calls, each once, in order. */
export function runLabels(steps: RunStep[]): string[] {
  const labels = new Set<string>()
  for (const step of steps) if (step.kind === 'tool' && step.label) labels.add(step.label)
  return [...labels]
}

export { thoughtTitle } from '@renderer/lib/thought-title'

export { reportSentence } from './session-report'

export type ForkCapabilities = {
  forkSession: boolean
  forkAtMessage: boolean
  forkAtMessageFallback?: boolean
}

/**
 * The agent message a reply's Fork starts the new session at, or null when it offers none. The
 * latest reply forks the whole session, which any agent with `session/fork` can; an earlier one
 * uses native `forkAtMessage` when available and carrying a message id, or falls back when the
 * agent supports carried-context earlier-reply forks.
 */
export function forkEntry(
  reply: { latest: boolean; agentIds: readonly string[] },
  agent: ForkCapabilities | undefined,
): string | null {
  const last = reply.agentIds.at(-1)
  if (typeof last !== 'string' || last === '' || !agent?.forkSession) return null
  if (reply.latest) return last
  if (agent.forkAtMessage && entryMessageId(last) !== null) return last
  return agent.forkAtMessageFallback ? last : null
}

/** 判断指定回复的分叉按钮是否将走「历史消息点上下文延续」降级路径。 */
export function isCarriedForkEntry(
  reply: { latest: boolean; agentIds: readonly string[] },
  agent: ForkCapabilities | undefined,
): boolean {
  const last = reply.agentIds.at(-1)
  if (typeof last !== 'string' || last === '' || !agent?.forkSession || reply.latest) return false
  if (agent.forkAtMessage && entryMessageId(last) !== null) return false
  return agent.forkAtMessageFallback === true
}

/** Whether a reply's Fork cannot start in this session status. A running turn does not stop it. */
export function forkBlocked(status: SessionStatus): boolean {
  return status === 'starting' || status === 'failed' || status === 'auth_required'
}
