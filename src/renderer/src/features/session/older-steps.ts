// Tool calls arrive whole as an agent works, long outputs included. Once a finished step is a few
// turns back, this window holds it as a reopened session does: its long texts as digests, read from
// the host again when the step is opened.
//
// The texts go once nothing on the page holds the step they came with. A memoized callback, or an
// effect's cleanup, holds all that its component had in hand when it was made, so a component that
// has steps in hand makes those in a function of their own.

import { FILE_ACCESS_TOOL } from '@shared/file-access'
import { utf8ByteLength } from '@shared/file-name'
import { isMcpToolDisplay, kettuGatewayCallOf, parseJsonToolInput } from '@shared/mcp-call'
import {
  hasToolDigest,
  toolContentItems,
  type DiffContent,
  type DigestedToolEntry,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import { digestToolCall, type ChangedLines } from '@shared/tool-digest'
import { countCache } from '@renderer/lib/cache-sizes'
import { resolveSessionHost } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { whenIdle } from '@renderer/lib/when-idle'
import { useFindStore } from '@renderer/stores/find'
import { useSettingsStore } from '@renderer/stores/settings'
import { isPrefetchHostOnline } from '@renderer/stores/thread-prefetch'
import { useThreadsStore, type Replica } from '@renderer/stores/threads'
import { createsFile, markCreatesFile, toolLabel, toolStep } from './entries/helpers'
import { drawingOfEntry } from './entries/row-pictures'
import { commandOutput, exitOf } from './entries/shell'
import { toolCallStatus, toolHasBody } from './entries/tool-call-model'
import { cachedStats, diffsSettled } from './entries/use-diff-stats'
import { shouldAutoExpandStep } from './entries/use-opened'
import { shareSignatureSlot, signatureOf } from './thread-items'

/** The turns at a thread's end whose steps stay whole. */
const WHOLE_TURNS = 3
/** Long enough after a turn begins for the window to have drawn it. */
const WAIT_MS = 5_000
/** The time one go may take, well within a frame. */
const SLICE_MS = 5

// The sessions in which a turn began, and so others grew old, since their steps were looked at.
const waiting = new Set<string>()
let scheduled = false

// The steps that need no second look, among them every short form made here.
const looked = new WeakSet<ThreadEntry>()
// The short forms that went in with the last go. They go in once more with the next: React holds
// what a component drew before its last render, which until then are the long texts.
const wentInOnce = new WeakSet<ThreadEntry>()

countCache('shortSteps', () => {
  const { replicas } = useThreadsStore.getState()
  return Object.values(replicas).reduce(
    (sum, { state }) => sum + Object.values(state?.byId ?? {}).filter(hasToolDigest).length,
    0,
  )
})

/** Where the last turns of a thread begin; 0 while it has no older ones. */
function lastTurnsFrom(state: ThreadState): number {
  const signature = signatureOf(state)
  let from = signature.length
  for (let turns = 0; turns < WHOLE_TURNS && from > 0; turns++) {
    from = signature.lastIndexOf('u', from - 1)
  }
  return Math.max(0, from)
}

// The starts of other hosts that sent digests, and so read a step whole when asked.
const digesting = new Set<string>()

/** Whether the session's host gives the whole text of a step again. */
function canReadAgain(sessionId: string, { epoch }: Replica): boolean {
  const hostId = resolveSessionHost(sessionId)
  // This computer's host is as new as the window.
  if (hostId === null && !isWeb) return true
  if (hostId === undefined || epoch === undefined) return false
  if (!isPrefetchHostOnline(sessionId, isWeb)) return false
  const sentDigest = (entry: ThreadEntry): boolean => hasToolDigest(entry) && !looked.has(entry)
  if (!digesting.has(epoch)) {
    const { replicas } = useThreadsStore.getState()
    const sent = Object.values(replicas).some(
      (replica) =>
        replica.epoch === epoch && Object.values(replica.state?.byId ?? {}).some(sentDigest),
    )
    if (!sent) return false
    digesting.add(epoch)
  }
  return true
}

interface TextInUse {
  steps: ReadonlySet<string>
  threads: ReadonlySet<string>
}

/**
 * The steps whose text is on screen, and the threads all of whose steps may be. Read from the page,
 * since the view of a hidden session keeps what is open in it but runs no effects.
 */
function textInUse(): TextInUse {
  const steps = new Set<string>()
  const threads = new Set<string>()
  const holders = document.querySelectorAll<HTMLElement>(
    '.ks-step-opened, [data-holds-steps], [data-holds-thread]',
  )
  for (const { dataset } of holders) {
    if (dataset.holdsThread) threads.add(dataset.holdsThread)
    else if (dataset.holdsSteps) {
      for (const id of JSON.parse(dataset.holdsSteps) as string[]) steps.add(id)
    } else if (dataset.entryId) steps.add(dataset.entryId)
  }
  return { steps, threads }
}

/** Whether the settings have the step open as soon as it is in view. */
function opensByItself(entry: ToolEntry): boolean {
  const prefs = useSettingsStore.getState().settings.thread
  if (prefs.autoExpandTools === 'none') return false
  // A plugin may draw the call of its tool, which opens with any of the settings.
  return isMcpToolDisplay(entry) || shouldAutoExpandStep(entry, toolCallStatus(entry.status), prefs)
}

/** What the window shows as a change's counts; null while it has not counted them. */
function countsOf(diff: DiffContent): ChangedLines | null {
  const stats = cachedStats([diff])
  if (stats) return { added: stats.insertions, removed: stats.deletions }
  return diffsSettled([diff]) ? { added: null, removed: null } : null
}

/** All that a closed step says, and that places it in the thread. */
function factsOf(entry: ToolEntry, session: ThreadState['session']): string {
  const char = signatureOf({ session, order: [entry.id], byId: { [entry.id]: entry } })
  // The thread leaves it out.
  if (char === 'x') return char
  const { projectPath } = session
  const label = toolLabel(entry, projectPath, entry.status === 'completed')
  const command = label.kind === 'command' ? label.target : null
  const output = command === null ? null : commandOutput(toolContentItems(entry), command)
  return JSON.stringify([
    char,
    label,
    { ...toolStep(entry), diffs: null },
    toolHasBody(entry, projectPath),
    exitOf(output, entry.status, null).code,
    // By which a plugin's view finds the call of its tool.
    kettuGatewayCallOf(entry.title, parseJsonToolInput(entry.rawInput))?.tool,
  ])
}

/** The short form of a finished step; the step itself when that would not read the same closed. */
function shortForm(entry: ToolEntry, session: ThreadState['session']): ToolEntry {
  // What these show closed comes from their texts.
  if (entry.subtask || drawingOfEntry(entry) || entry.title.includes(FILE_ACCESS_TOOL)) return entry
  const short: DigestedToolEntry = digestToolCall(entry, utf8ByteLength, countsOf)
  if (short === entry) return entry
  const whole = toolContentItems(entry)
  for (const [index, item] of short.content.entries()) {
    if (item.type !== 'digest' || item.of !== 'diff') continue
    if (item.added === null) return entry
    const diff = whole[index]
    if (diff?.type === 'diff' && createsFile(diff)) markCreatesFile(item)
  }
  const facts = factsOf(entry, session)
  if (factsOf(short as ToolEntry, session) === facts) return short as ToolEntry
  // A step may go by its input, as one with a long command does.
  if (short.rawInput === entry.rawInput || short.content === entry.content) return entry
  const withInput = { ...entry, content: short.content } as ToolEntry
  return factsOf(withInput, session) === facts ? withInput : entry
}

/** A short form as an entry of its own, which has all that shows it render once more. */
function anew(short: ToolEntry): ToolEntry {
  const content = toolContentItems(short).map((item) => {
    // A diff that stayed whole is counted as the object it is.
    if (item.type !== 'digest') return item
    const own = { ...item }
    if (item.of === 'diff' && own.of === 'diff' && createsFile(item)) markCreatesFile(own)
    return own
  })
  return { ...short, content } as ToolEntry
}

/** Shortens a session's older steps; false when it takes another go. */
function shorten(sessionId: string, inUse: TextInUse, until: number): boolean {
  const replica = useThreadsStore.getState().replicas[sessionId]
  const state = replica?.state
  if (!state) return true
  const from = lastTurnsFrom(state)
  if (from === 0 || inUse.threads.has(sessionId) || useFindStore.getState().shown[sessionId]) {
    return true
  }
  if (!canReadAgain(sessionId, replica)) return true

  let byId: ThreadState['byId'] | null = null
  let begun = false
  let done = true
  for (const id of state.order.slice(0, from)) {
    const entry = state.byId[id]
    if (entry?.kind !== 'tool' || inUse.steps.has(id)) continue
    const again = wentInOnce.has(entry)
    if (looked.has(entry) && !again) continue
    if (entry.status === 'pending' || entry.status === 'in_progress') continue
    if (opensByItself(entry)) continue
    if (begun && performance.now() > until) {
      done = false
      break
    }
    begun = true
    looked.add(entry)
    const short = again ? anew(entry) : shortForm(entry, state.session)
    if (short === entry) continue
    looked.add(short)
    if (!again) {
      wentInOnce.add(short)
      done = false
    }
    byId ??= { ...state.byId }
    byId[id] = short
  }
  if (byId) {
    const next: ThreadState = { ...state, byId }
    shareSignatureSlot(state, next)
    useThreadsStore.setState((s) => ({
      replicas: { ...s.replicas, [sessionId]: { ...replica, state: next } },
    }))
  }
  return done
}

function run(): void {
  scheduled = false
  const inUse = textInUse()
  const until = performance.now() + SLICE_MS
  for (const sessionId of waiting) {
    if (!shorten(sessionId, inUse, until)) break
    waiting.delete(sessionId)
  }
  schedule(0)
}

function schedule(wait: number): void {
  if (scheduled || waiting.size === 0) return
  scheduled = true
  setTimeout(() => whenIdle(run), wait)
}

/** Shortens the steps that grow old, in every session this window holds, from now on. */
export function shortenOlderSteps(): void {
  const look = (now: Record<string, Replica>, before: Record<string, Replica>): void => {
    for (const [sessionId, { state }] of Object.entries(now)) {
      const known = before[sessionId]?.state?.order
      if (!state || state.order === known) continue
      const added = state.order.slice(known?.length ?? 0)
      if (!added.some((id) => state.byId[id]?.kind === 'user')) continue
      waiting.add(sessionId)
      schedule(WAIT_MS)
    }
  }
  useThreadsStore.subscribe((state, before) => look(state.replicas, before.replicas))
  look(useThreadsStore.getState().replicas, {})
}
