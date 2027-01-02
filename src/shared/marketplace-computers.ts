// Pure logic for installing across several computers: which computers a picker offers and why one
// is greyed, how many computers have an item, what the item page says about each computer, how
// Installed lines computers up side by side, and what "Set up like" copies.

import type { Platform } from './platform'
import type { PluginSource } from './plugins'
import { gitPluginKey } from './plugin-git'

/** What the picker knows about one computer. */
export interface ComputerFacts {
  /** The host id, or null for this computer. */
  id: string | null
  name: string
  platform: Platform
  /** This computer: the one the window runs on. */
  thisComputer: boolean
  online: boolean
  connecting: boolean
  lastOnlineAt: number | null
  /** Whether it runs the desktop app; null while it has not said. */
  desktop: boolean | null
  /** False for a computer that belongs to someone else. */
  owned: boolean
}

/** What decides whether a computer can take an item. */
export interface ItemFacts {
  /** Only the desktop app can run it; a computer running Kettu without the app cannot. */
  desktopOnly?: boolean
  /** The systems it runs on; absent means every system. */
  platforms?: readonly Platform[]
  /** Whether Kettu can put it on another computer from here; false means this computer alone. */
  remoteInstallable?: boolean
  /** It is set up on one computer at a time, so a picker lets only one be chosen. */
  oneAtATime?: boolean
}

/** Why a computer cannot be picked, most telling first. */
export type ComputerWhy =
  | { kind: 'not-yours' }
  | { kind: 'connecting' }
  | { kind: 'offline'; lastOnlineAt: number | null }
  | { kind: 'needs-desktop' }
  | { kind: 'platform'; platforms: readonly Platform[] }
  | { kind: 'from-there' }
  | { kind: 'installed' }
  /** A reason the caller words itself, such as a name another item already has there. */
  | { kind: 'conflict'; text: string }

export interface ComputerChoice {
  id: string | null
  /** Why it cannot be picked; empty when it can. */
  why: ComputerWhy[]
  /** Picked when the picker opens: online, runs it, and does not have it yet. */
  picked: boolean
  /** The computer cannot run the item at all, whatever its state. */
  cannotRun: boolean
}

/** Whether `computer` can run `item`, apart from being online or having it. */
export function canRunOn(computer: ComputerFacts, item: ItemFacts): boolean {
  if (item.desktopOnly && computer.desktop === false) return false
  if (item.platforms && item.platforms.length > 0 && !item.platforms.includes(computer.platform)) {
    return false
  }
  return true
}

/**
 * One choice per computer, in the order given: every online computer that runs the item and does
 * not have it is picked, and each other computer says why it is not. `conflicts` holds the words
 * for a computer the caller knows cannot take it, such as one where its name is already used.
 */
export function resolveComputerChoices(
  computers: readonly ComputerFacts[],
  item: ItemFacts,
  installedOn: ReadonlySet<string | null>,
  conflicts?: ReadonlyMap<string | null, string>,
): ComputerChoice[] {
  const choices = computers.map((computer) => {
    const why: ComputerWhy[] = []
    const cannotRun = !canRunOn(computer, item)
    if (!computer.owned) why.push({ kind: 'not-yours' })
    if (computer.connecting) why.push({ kind: 'connecting' })
    else if (!computer.online) why.push({ kind: 'offline', lastOnlineAt: computer.lastOnlineAt })
    if (cannotRun) {
      if (item.desktopOnly && computer.desktop === false) why.push({ kind: 'needs-desktop' })
      else why.push({ kind: 'platform', platforms: item.platforms ?? [] })
    } else if (item.remoteInstallable === false && !computer.thisComputer) {
      why.push({ kind: 'from-there' })
    }
    if (installedOn.has(computer.id)) why.push({ kind: 'installed' })
    else if (computer.online && !cannotRun) {
      const text = conflicts?.get(computer.id)
      if (text) why.push({ kind: 'conflict', text })
    }
    return { id: computer.id, why, picked: why.length === 0, cannotRun }
  })
  if (item.oneAtATime) {
    // Only the first computer that can take it starts picked.
    const first = choices.find((choice) => choice.picked)
    for (const choice of choices) choice.picked = choice === first
  }
  return choices
}

/** The ids of the computers a picker starts with picked. */
export function defaultPickedIds(choices: readonly ComputerChoice[]): (string | null)[] {
  return choices.filter((choice) => choice.picked).map((choice) => choice.id)
}

export interface Presence {
  /** Computers that have it. */
  installed: number
  /** Computers that could have it: the ones that run it and are the person's own. */
  total: number
  state: 'none' | 'some' | 'all'
}

/** How many computers have an item, for the pill beside it. */
export function summarizePresence(
  computers: readonly ComputerFacts[],
  item: ItemFacts,
  installedOn: ReadonlySet<string | null>,
): Presence {
  let installed = 0
  let total = 0
  for (const computer of computers) {
    if (!computer.owned || !canRunOn(computer, item)) continue
    total += 1
    if (installedOn.has(computer.id)) installed += 1
  }
  const state = installed === 0 ? 'none' : installed >= total ? 'all' : 'some'
  return { installed, total, state }
}

export type ThingState = 'ok' | 'off' | 'update' | AttentionState

/**
 * The states that need the person, as opposed to a routine update or a switch turned off. A
 * review is an update, or a change of tools, that waits for the person to look at it. `recalled` is
 * a plugin Kettu turned off because it is malicious.
 */
export type AttentionState = 'recalled' | 'failed' | 'sign-in' | 'setup' | 'review'

export function isAttention(state: ThingState): state is AttentionState {
  return state !== 'ok' && state !== 'off' && state !== 'update'
}

/** What one computer has of an item, as the item page's list of computers shows it. */
export interface RailInput {
  installed: boolean
  version: string | null
  /** A newer version Kettu knows of for this computer's copy. */
  latest: string | null
  /** Who is signed in there, when the item signs in. */
  account: string | null
  /** What needs the person on an installed copy: a sign-in, a setting, or a broken connection. */
  attention?: AttentionState | null
  /** The last install that failed there, with its cause. */
  failure: { reason: string | null } | null
  busy: boolean
}

export type RailRow =
  | { kind: 'connecting' }
  | { kind: 'busy' }
  | { kind: 'ready'; version: string | null; account: string | null }
  | { kind: 'update'; version: string | null; latest: string }
  | { kind: 'attention'; state: AttentionState; version: string | null }
  | { kind: 'failed'; reason: string | null }
  | { kind: 'offline'; installed: boolean; version: string | null; lastOnlineAt: number | null }
  | { kind: 'cannot'; why: ComputerWhy }
  | { kind: 'missing' }

/** The state of one row of "On your computers". */
export function shapeRailRow(
  choice: ComputerChoice,
  computer: ComputerFacts,
  input: RailInput,
): RailRow {
  if (computer.connecting) return { kind: 'connecting' }
  if (!computer.online) {
    return {
      kind: 'offline',
      installed: input.installed,
      version: input.version,
      lastOnlineAt: computer.lastOnlineAt,
    }
  }
  if (input.busy) return { kind: 'busy' }
  if (input.installed) {
    if (input.attention) {
      return { kind: 'attention', state: input.attention, version: input.version }
    }
    if (input.latest && input.latest !== input.version) {
      return { kind: 'update', version: input.version, latest: input.latest }
    }
    return { kind: 'ready', version: input.version, account: input.account }
  }
  if (input.failure) return { kind: 'failed', reason: input.failure.reason }
  const blocking = choice.why.find(
    (reason) =>
      reason.kind === 'not-yours' ||
      reason.kind === 'needs-desktop' ||
      reason.kind === 'platform' ||
      reason.kind === 'from-there' ||
      reason.kind === 'conflict',
  )
  if (blocking) return { kind: 'cannot', why: blocking }
  return { kind: 'missing' }
}

/** The kinds the side-by-side table groups by, in the order it shows them. */
export const MATRIX_KINDS = ['mcp', 'skills', 'workflows', 'plugins'] as const
export type MatrixKind = (typeof MATRIX_KINDS)[number]

/** One installed thing on one computer. */
export interface ComputerThing extends ItemFacts {
  /** The same on every computer for the same thing. */
  key: string
  kind: MatrixKind
  name: string
  /** The second line: the publisher, or a short fact about it. */
  meta: string
  state: ThingState
  version: string | null
  /** A Marketplace item Kettu can put on another computer; false for what only one holds. */
  portable: boolean
  /** It needs its own token on each computer, so Set up like leaves it for the person. */
  ownToken?: boolean
  /** The newer version Kettu knows of for this copy; null or absent when it is current. */
  latest?: string | null
  /** Who is signed in there, for a thing that signs in. */
  account?: string | null
  /** What putting it on another computer asks the person, which its card in Set up like says. */
  ask?: 'consent' | 'sign-in' | 'key'
}

export type MatrixCell =
  | { kind: 'has'; state: ThingState; version: string | null }
  | { kind: 'add' }
  | { kind: 'cannot' }
  | { kind: 'none' }

export interface MatrixRow {
  key: string
  kind: MatrixKind
  name: string
  meta: string
  cells: Map<string | null, MatrixCell>
}

export interface MatrixGroup {
  kind: MatrixKind
  rows: MatrixRow[]
}

/**
 * The side-by-side table: a row per thing, a cell per computer. A computer with the thing shows
 * how it is doing; one without it shows + when it is online, runs it and Kettu can put it there,
 * and a dash when it cannot run it. An offline computer never shows +, since nothing is queued for
 * it.
 */
export function buildMatrix(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  kinds: readonly MatrixKind[] = MATRIX_KINDS,
): MatrixGroup[] {
  const rows = new Map<string, MatrixRow>()
  const facts = new Map<string, ComputerThing>()
  for (const computer of computers) {
    for (const thing of thingsByComputer.get(computer.id) ?? []) {
      if (!rows.has(thing.key)) {
        rows.set(thing.key, {
          key: thing.key,
          kind: thing.kind,
          name: thing.name,
          meta: thing.meta,
          cells: new Map(),
        })
        facts.set(thing.key, thing)
      }
      rows.get(thing.key)!.cells.set(computer.id, {
        kind: 'has',
        state: thing.state,
        version: thing.version,
      })
    }
  }
  for (const row of rows.values()) {
    const thing = facts.get(row.key)!
    for (const computer of computers) {
      if (row.cells.has(computer.id)) continue
      if (!canRunOn(computer, thing)) {
        row.cells.set(computer.id, { kind: 'cannot' })
      } else if (
        thing.portable &&
        computer.online &&
        computer.owned &&
        (thing.remoteInstallable !== false || computer.thisComputer)
      ) {
        row.cells.set(computer.id, { kind: 'add' })
      } else {
        row.cells.set(computer.id, { kind: 'none' })
      }
    }
  }
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  return kinds
    .map((kind) => ({
      kind,
      rows: [...rows.values()]
        .filter((row) => row.kind === kind)
        .sort((a, b) => collator.compare(a.name, b.name)),
    }))
    .filter((group) => group.rows.length > 0)
}

/** How many things the table shows and how many computers they sit on, for the summary line. */
export function countMatrix(
  groups: readonly MatrixGroup[],
  computers: readonly ComputerFacts[],
): { things: number; computers: number } {
  let things = 0
  for (const group of groups) things += group.rows.length
  return { things, computers: computers.length }
}

/** How many copies, on computers that are online, have an update waiting. */
export function countUpdates(
  groups: readonly MatrixGroup[],
  computers: readonly ComputerFacts[],
): number {
  const online = new Set(
    computers.filter((computer) => computer.online && computer.owned).map((c) => c.id),
  )
  let count = 0
  for (const group of groups) {
    for (const row of group.rows) {
      for (const [id, cell] of row.cells) {
        if (online.has(id) && cell.kind === 'has' && cell.state === 'update') count += 1
      }
    }
  }
  return count
}

/** An install that failed on a computer, as kept while the window is open. */
export interface AttentionFailure {
  hostId: string | null
  key: string
  kind: MatrixKind
  name: string
  meta: string
  reason: string | null
}

/** One card of Installed's Needs you: a thing that is not working on one computer. */
export interface NeedsYouItem {
  /** Unique per computer and thing. */
  id: string
  hostId: string | null
  key: string
  kind: MatrixKind
  name: string
  meta: string
  why: AttentionState
  /** The cause an install gave when it failed. */
  reason: string | null
  /** The thing is not on that computer: its install failed there. */
  notInstalled: boolean
}

/**
 * What needs the person across computers, each with the computer it is on: a copy that has to
 * sign in again or be set up, one whose connection fails, and an install that did not go through.
 * Only computers that are online count, since nothing can be done on one that is away.
 */
export function collectNeedsYou(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  failures: readonly AttentionFailure[],
): NeedsYouItem[] {
  const items: NeedsYouItem[] = []
  for (const computer of computers) {
    if (!computer.online || !computer.owned) continue
    const things = thingsByComputer.get(computer.id) ?? []
    const here = new Set(things.map((thing) => thing.key))
    for (const thing of things) {
      if (!isAttention(thing.state)) continue
      items.push({
        id: `${computer.id ?? ''}|${thing.key}`,
        hostId: computer.id,
        key: thing.key,
        kind: thing.kind,
        name: thing.name,
        meta: thing.meta,
        why: thing.state,
        reason: null,
        notInstalled: false,
      })
    }
    for (const failure of failures) {
      if (failure.hostId !== computer.id || here.has(failure.key)) continue
      items.push({
        id: `${computer.id ?? ''}|${failure.key}`,
        hostId: computer.id,
        key: failure.key,
        kind: failure.kind,
        name: failure.name,
        meta: failure.meta,
        why: 'failed',
        reason: failure.reason,
        notInstalled: true,
      })
    }
  }
  return items
}

/** What `to` lacks that `from` has, and can take. */
export interface SetUpGap {
  from: string | null
  to: string | null
  missing: ComputerThing[]
}

/** The things `from` has that `to` does not and can run, which Kettu can put there. */
export function missingOn(
  from: readonly ComputerThing[],
  to: readonly ComputerThing[],
  target: ComputerFacts,
): ComputerThing[] {
  if (!target.online || !target.owned) return []
  const have = new Set(to.map((thing) => thing.key))
  return from.filter(
    (thing) =>
      thing.portable &&
      !have.has(thing.key) &&
      canRunOn(target, thing) &&
      (thing.remoteInstallable !== false || target.thisComputer),
  )
}

/**
 * The pair the "Set up like" banner offers: the online computer missing the most of what another
 * has. Ties go to the one the other has the most of, then to the order given.
 */
export function pickSetUpGap(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
): SetUpGap | null {
  let best: (SetUpGap & { fromCount: number }) | null = null
  for (const to of computers) {
    for (const from of computers) {
      if (from.id === to.id || !from.online) continue
      const fromThings = thingsByComputer.get(from.id) ?? []
      const missing = missingOn(fromThings, thingsByComputer.get(to.id) ?? [], to)
      if (missing.length === 0) continue
      if (
        !best ||
        missing.length > best.missing.length ||
        (missing.length === best.missing.length && fromThings.length > best.fromCount)
      ) {
        best = { from: from.id, to: to.id, missing, fromCount: fromThings.length }
      }
    }
  }
  return best ? { from: best.from, to: best.to, missing: best.missing } : null
}

/** The keys of the missing things "Set up like" picks at first: all but those needing a token. */
export function defaultSetUpPicks(missing: readonly ComputerThing[]): string[] {
  return missing.filter((thing) => !thing.ownToken).map((thing) => thing.key)
}

/**
 * The key a thing has on every computer that holds it, so the table lines the copies up: its
 * kind and the id its listing or registry entry carries, which does not change between computers.
 */
export function thingKey(kind: MatrixKind | 'native', id: string): string {
  return `${kind}:${id}`
}

/** Whether a plugin install keeps the caller on its current page instead of opening the plugin page. */
export type PluginInstallStay = boolean | (() => boolean)

/** One interactive install waiting in `useThingInstaller`'s queue. */
export interface ThingAskEntry<T> {
  id: number
  value: T
}

/** FIFO queue state for interactive installs (plugins and OAuth/key MCPs) in `useThingInstaller`. */
export interface ThingAskQueueState<T> {
  entries: readonly ThingAskEntry<T>[]
  /** Number of active multi-item install batches (such as "Set up like") still enqueueing items. */
  pendingBatches: number
  nextId: number
}

export function createThingAskQueue<T>(): ThingAskQueueState<T> {
  return { entries: [], pendingBatches: 0, nextId: 0 }
}

export function beginThingAskBatch<T>(state: ThingAskQueueState<T>): ThingAskQueueState<T> {
  return { ...state, pendingBatches: state.pendingBatches + 1 }
}

export function endThingAskBatch<T>(state: ThingAskQueueState<T>): ThingAskQueueState<T> {
  return state.pendingBatches === 0 ? state : { ...state, pendingBatches: state.pendingBatches - 1 }
}

export function enqueueThingAsk<T>(
  state: ThingAskQueueState<T>,
  value: NoInfer<T>,
): { state: ThingAskQueueState<T>; entry: ThingAskEntry<T> } {
  const id = state.nextId + 1
  const entry: ThingAskEntry<T> = { id, value }
  return {
    entry,
    state: {
      ...state,
      nextId: id,
      entries: [...state.entries, entry],
    },
  }
}

export function finishThingAsk<T>(state: ThingAskQueueState<T>, id: number): ThingAskQueueState<T> {
  const entries = state.entries.filter((entry) => entry.id !== id)
  return entries.length === state.entries.length ? state : { ...state, entries }
}

/**
 * Whether installing the active queued plugin (`activeId`) must stay on the current page so the
 * queue stays mounted. Returns true while any other queued ask waits or a multi-item batch is still
 * enqueueing targets, and false once the queue has no remaining items.
 */
export function shouldStayAfterPluginAsk<T>(
  state: ThingAskQueueState<T>,
  activeId: number,
): boolean {
  if (state.pendingBatches > 0) return true
  return state.entries.some((entry) => entry.id !== activeId)
}

/**
 * Whether a single-host plugin install should navigate to the plugin's page after finishing.
 * Non-queued installs land by default; queued installs pass a live `stay` guard that returns true
 * until the queue finishes.
 */
export function shouldLandAfterPluginInstall(stay?: PluginInstallStay): boolean {
  const keepCurrentPage = typeof stay === 'function' ? stay() : Boolean(stay)
  return !keepCurrentPage
}

/** Serializable metadata attached to a plugin install consent sheet. */
export interface PluginInstallMeta {
  /** The listing's publisher, for a plugin from the Kettu Marketplace. */
  publisher?: string
  official?: boolean
}

/**
 * Serializable parameters for retrying a failed plugin install on one computer without retaining
 * a closure over an originating component's local hook state.
 */
export interface PluginInstallRetryParams {
  kind: 'plugin'
  source: PluginSource
  targetHostId: string | null
  /** Optional additional computers to retry sequentially in the same grouped retry. */
  otherHostIds?: readonly (string | null)[]
  meta: PluginInstallMeta
  /** Serializable boolean snapshot of whether to keep the current page open after installing. */
  stay?: boolean
}

/** A single-computer retry target expanded from a `PluginInstallRetryParams`. */
export interface PluginInstallRetryTarget {
  source: PluginSource
  hostId: string | null
  meta: PluginInstallMeta
  /** Requested `stay` preference once no more retries remain in the queue. */
  stay?: boolean
}

export function pluginSourceKey(source: PluginSource): string {
  if (source.kind === 'git') return gitPluginKey(source)
  return source.kind === 'local'
    ? `local:${source.path}`
    : source.kind === 'github'
      ? `github:${source.url}`
      : `kettu:${source.id}`
}

/** Stable deduplication key for one plugin install retry on one computer. */
export function pluginRetryTargetKey(hostId: string | null, source: PluginSource): string {
  return `${hostId ?? ''}|${pluginSourceKey(source)}`
}

/**
 * Expands a single or grouped `PluginInstallRetryParams` into an ordered, deduplicated list of
 * per-computer targets (`targetHostId` followed by any unique `otherHostIds`).
 */
export function expandPluginInstallRetryTargets(
  retry: PluginInstallRetryParams,
): PluginInstallRetryTarget[] {
  const seen = new Set<string | null>()
  const targets: PluginInstallRetryTarget[] = []
  for (const hostId of [retry.targetHostId, ...(retry.otherHostIds ?? [])]) {
    if (seen.has(hostId)) continue
    seen.add(hostId)
    targets.push({
      source: retry.source,
      hostId,
      meta: { ...retry.meta },
      ...(retry.stay !== undefined ? { stay: retry.stay } : {}),
    })
  }
  return targets
}

export interface PluginRetryStartOptions {
  /** Live `stay` predicate: stays on the current page while more retries remain queued. */
  stay: () => boolean
  /** Signals that the opened consent dialog closed so the next queued computer can start. */
  onClose: () => void
}

export interface PluginRetryQueue {
  /**
   * Enqueues every unique computer in `retry` (`targetHostId` + `otherHostIds`) and processes them
   * sequentially, one consent card at a time. Resolves `true` once a consent card opens (or when
   * new hosts are appended to an already-active retry queue), and `false` if no host could open or
   * all hosts were already active/queued or the queue is disposed.
   */
  enqueue: (retry: PluginInstallRetryParams) => Promise<boolean>
  /** Cancels pending retries on unmount so no further inspections start after teardown. */
  dispose: () => void
}

/**
 * Coordinates single and grouped multi-computer plugin retries sequentially against one consent
 * dialog host. Deduplicates repeated `(hostId, source)` entries within a grouped retry and against
 * active/pending retries, advances past hosts whose inspection fails, and keeps the caller on its
 * current page until the final queued host finishes.
 */
export function createPluginRetryQueue(
  startTarget: (
    target: PluginInstallRetryTarget,
    options: PluginRetryStartOptions,
  ) => Promise<boolean> | boolean,
): PluginRetryQueue {
  interface QueuedRetry {
    id: number
    key: string
    target: PluginInstallRetryTarget
  }

  let disposed = false
  let nextId = 0
  let active: QueuedRetry | null = null
  const pending: QueuedRetry[] = []

  const hasKey = (key: string): boolean =>
    active?.key === key || pending.some((entry) => entry.key === key)

  const drainNext = async (): Promise<boolean> => {
    while (!disposed && active === null && pending.length > 0) {
      const entry = pending.shift()!
      active = entry
      let closed = false
      let opened: boolean

      const finish = (): void => {
        if (closed) return
        closed = true
        if (active?.id !== entry.id) return
        active = null
        if (!disposed) void drainNext()
      }

      const stay = (): boolean => Boolean(entry.target.stay) || pending.length > 0

      try {
        opened = Boolean(await startTarget(entry.target, { stay, onClose: finish }))
      } catch {
        opened = false
      }

      if (disposed) {
        if (active?.id === entry.id) active = null
        return false
      }

      if (opened) {
        return true
      }

      if (active?.id === entry.id) active = null
    }
    return false
  }

  return {
    async enqueue(retry) {
      if (disposed) return false
      const targets = expandPluginInstallRetryTargets(retry)
      let added = 0
      for (const target of targets) {
        const key = pluginRetryTargetKey(target.hostId, target.source)
        if (hasKey(key)) continue
        pending.push({ id: ++nextId, key, target })
        added += 1
      }
      if (added === 0) return false
      if (active !== null) return true
      return drainNext()
    },
    dispose() {
      disposed = true
      active = null
      pending.length = 0
    },
  }
}

/** Combines one or more serializable retries for the same plugin into a single consent request. */
export function combinePluginInstallRetries(
  retries: readonly PluginInstallRetryParams[],
): PluginInstallRetryParams | null {
  const [first, ...rest] = retries
  if (!first) return null
  const seen = new Set<string | null>([first.targetHostId])
  const otherHostIds: (string | null)[] = []
  for (const hostId of first.otherHostIds ?? []) {
    if (!seen.has(hostId)) {
      seen.add(hostId)
      otherHostIds.push(hostId)
    }
  }
  for (const next of rest) {
    for (const hostId of [next.targetHostId, ...(next.otherHostIds ?? [])]) {
      if (!seen.has(hostId)) {
        seen.add(hostId)
        otherHostIds.push(hostId)
      }
    }
  }
  return {
    kind: 'plugin',
    source: first.source,
    targetHostId: first.targetHostId,
    ...(otherHostIds.length > 0 ? { otherHostIds } : {}),
    meta: { ...first.meta },
    ...(first.stay !== undefined ? { stay: first.stay } : {}),
  }
}

/** Builds a plain serializable retry payload for a failed plugin install. */
export function buildPluginInstallRetry(input: {
  source: PluginSource
  targetHostId: string | null
  meta?: PluginInstallMeta
  stay?: PluginInstallStay
}): PluginInstallRetryParams {
  const stay = typeof input.stay === 'function' ? Boolean(input.stay()) : input.stay
  return {
    kind: 'plugin',
    source: input.source,
    targetHostId: input.targetHostId,
    meta: {
      ...(input.meta?.publisher !== undefined ? { publisher: input.meta.publisher } : {}),
      ...(input.meta?.official !== undefined ? { official: input.meta.official } : {}),
    },
    ...(stay !== undefined ? { stay } : {}),
  }
}

export type PluginRetryHandler = (retry: PluginInstallRetryParams) => Promise<boolean> | boolean

export interface PluginRetryRegistry {
  /** Registers a mounted plugin-install dialog host; returns an unregister callback for unmount. */
  register: (handler: PluginRetryHandler) => () => void
  /** Whether any mounted host can currently present a plugin consent dialog. */
  hasHost: () => boolean
  /**
   * Routes a serializable plugin install retry to the most recently mounted host. Returns false
   * immediately without inspecting if no host is currently mounted.
   */
  dispatch: (retry: PluginInstallRetryParams) => Promise<boolean>
}

/** Coordinates cross-page plugin install retries against whichever dialog host is mounted. */
export function createPluginRetryRegistry(): PluginRetryRegistry {
  const hosts: { id: number; handler: PluginRetryHandler }[] = []
  let nextId = 0

  return {
    register(handler) {
      const id = ++nextId
      hosts.push({ id, handler })
      return () => {
        const index = hosts.findIndex((entry) => entry.id === id)
        if (index !== -1) hosts.splice(index, 1)
      }
    },
    hasHost() {
      return hosts.length > 0
    },
    async dispatch(retry) {
      const active = hosts[hosts.length - 1]
      if (!active) return false
      return Boolean(await active.handler(retry))
    },
  }
}

export interface PluginInspectController<Plan extends { token: string }> {
  /** Whether the owning UI host is currently mounted and can present a consent dialog. */
  isMounted: () => boolean
  /** Marks a read key as in flight; returns false when the same host/source read is already running. */
  beginRead: (readKey: string) => boolean
  /** Releases the in-flight read key and busy state after inspect finishes or fails. */
  endRead: (readKey: string) => void
  /** Runs `plugins.inspect` for the target host and source. */
  inspect: () => Promise<Plan>
  /**
   * Hands the inspected plan to the mounted UI host. Returns false if no UI can adopt ownership
   * of `plan.token`, causing the token to be discarded immediately.
   */
  adopt: (plan: Plan) => boolean
  /** Discards an inspected `plan.token` that could not be adopted by any mounted UI. */
  discard: (token: string) => void
  /** Reports an inspection error (for example via a toast). */
  onError: (error: unknown) => void
}

/**
 * Inspects a plugin package only while a mounted UI host can adopt the staged `plan.token`.
 * If the host unmounts before or during inspection, or declines adoption, the staged token is
 * discarded immediately so it never leaks on the target host.
 */
export async function executePluginInspect<Plan extends { token: string }>(
  readKey: string,
  controller: PluginInspectController<Plan>,
): Promise<boolean> {
  if (!controller.isMounted()) return false
  if (!controller.beginRead(readKey)) return false
  try {
    const plan = await controller.inspect()
    if (!controller.isMounted() || !controller.adopt(plan)) {
      controller.discard(plan.token)
      return false
    }
    return true
  } catch (error) {
    controller.onError(error)
    return false
  } finally {
    controller.endRead(readKey)
  }
}

export interface MultiHostPluginBatchResult {
  hostId: string | null
  ok: boolean
}

export interface MultiHostPluginBatchOutcome {
  /** True when every picked target failed so the consent modal stays open with the error. */
  allFailed: boolean
  /**
   * True when the initial inspected host's staged `plan.token` should be discarded now.
   * Stays false when all targets failed (keeping the token valid if the user re-checks the
   * initial host and retries) or when the initial host itself installed successfully.
   */
  shouldDiscardInitialPlan: boolean
  /** True when at least one target succeeded and the consent modal should close. */
  shouldClose: boolean
}

/**
 * Decides whether a multi-host plugin install batch keeps the consent modal open and whether the
 * initial inspected host's staged `plan.token` should be discarded.
 */
export function resolveMultiHostPluginBatchOutcome(
  initialHostId: string | null,
  results: readonly MultiHostPluginBatchResult[],
): MultiHostPluginBatchOutcome {
  if (results.every((result) => !result.ok)) {
    return {
      allFailed: true,
      shouldDiscardInitialPlan: false,
      shouldClose: false,
    }
  }
  const initialSucceeded = results.some((result) => result.hostId === initialHostId && result.ok)
  return {
    allFailed: false,
    shouldDiscardInitialPlan: !initialSucceeded,
    shouldClose: true,
  }
}

/** Explicit computer choice made inside the Marketplace rail picker. */
export interface MarketplaceComputerPickState {
  /** Selected host id (`null` for this computer), or `undefined` when following the sidebar scope. */
  pickedHostId: string | null | undefined
  /** Sidebar `hostFilter` value that was active when the user picked in the Marketplace. */
  forSidebarFilter: string | null | undefined
}

export const INITIAL_MARKETPLACE_COMPUTER_PICK: MarketplaceComputerPickState = {
  pickedHostId: undefined,
  forSidebarFilter: undefined,
}

/** Resets any explicit Marketplace computer pick whenever the sidebar scope changes. */
export function reconcileMarketplaceComputerPick(
  state: MarketplaceComputerPickState,
  sidebarHostFilter: string | null,
): MarketplaceComputerPickState {
  if (state.forSidebarFilter === sidebarHostFilter) return state
  return { pickedHostId: undefined, forSidebarFilter: sidebarHostFilter }
}

/** Records an explicit Marketplace computer pick without modifying the sidebar scope. */
export function pickMarketplaceComputer(
  hostId: string | null,
  sidebarHostFilter: string | null,
): MarketplaceComputerPickState {
  return { pickedHostId: hostId, forSidebarFilter: sidebarHostFilter }
}

/**
 * Resolves the single computer every Marketplace page acts on:
 * 1. Explicit deep-link `pinnedHostId` if still known.
 * 2. Explicit Marketplace rail pick while the sidebar scope has not changed and the host is still
 *    known (an offline host stays chosen instead of switching silently).
 * 3. Otherwise the sidebar's single host, or this computer (`null`) when the sidebar shows every
 *    computer.
 */
export function resolveMarketplaceComputer(input: {
  pick: MarketplaceComputerPickState
  sidebarHostFilter: string | null
  sidebarVisibleHostIds: readonly (string | null)[]
  pinnedHostId?: string | null
  knownHostIds: readonly string[]
}): string | null {
  const isKnown = (id: string | null): boolean => id === null || input.knownHostIds.includes(id)
  if (input.pinnedHostId !== undefined && isKnown(input.pinnedHostId)) {
    return input.pinnedHostId
  }
  if (
    input.pick.pickedHostId !== undefined &&
    input.pick.forSidebarFilter === input.sidebarHostFilter &&
    isKnown(input.pick.pickedHostId)
  ) {
    return input.pick.pickedHostId
  }
  if (input.sidebarVisibleHostIds.length === 1) {
    const single = input.sidebarVisibleHostIds[0]!
    return isKnown(single) ? single : null
  }
  return null
}

/** Minimum computer count at which the rail computer menu shows its name filter input. */
export const RAIL_PICKER_FILTER_THRESHOLD = 9

/**
 * Orders computers for the Marketplace rail picker:
 * this computer first, then online computers (most things needing attention first, then by name),
 * then offline computers by most recently seen (`lastOnlineAt` desc, then by name).
 */
export function orderRailComputers<T extends ComputerFacts>(
  computers: readonly T[],
  needsByHost: ReadonlyMap<string | null, number>,
): T[] {
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  return [...computers].sort((a, b) => {
    if (a.thisComputer !== b.thisComputer) return a.thisComputer ? -1 : 1
    const aReachable = a.online || a.connecting
    const bReachable = b.online || b.connecting
    if (aReachable !== bReachable) return aReachable ? -1 : 1
    if (aReachable && bReachable) {
      if (a.online !== b.online) return a.online ? -1 : 1
      const aNeeds = needsByHost.get(a.id) ?? 0
      const bNeeds = needsByHost.get(b.id) ?? 0
      if (aNeeds !== bNeeds) return bNeeds - aNeeds
      return collator.compare(a.name, b.name)
    }
    const aSeen = a.lastOnlineAt ?? -1
    const bSeen = b.lastOnlineAt ?? -1
    if (aSeen !== bSeen) return bSeen - aSeen
    return collator.compare(a.name, b.name)
  })
}

/** Filters ordered rail computers by name (case-insensitive substring match). */
export function filterRailComputers<T extends Pick<ComputerFacts, 'name'>>(
  computers: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return [...computers]
  return computers.filter((computer) => computer.name.toLocaleLowerCase().includes(needle))
}

/** One item present on other online computers that is not yet on the chosen computer. */
export interface OtherComputerItem {
  key: string
  thing: ComputerThing
  /** Online other computers (including this computer when another is chosen) that hold it. */
  hostIds: (string | null)[]
  /** Number of online other computers that have this item. */
  count: number
  /** True when Kettu can install it onto the chosen computer from here. */
  installable: boolean
}

/**
 * Computes items on other online computers (plus this computer) that are missing from `chosenId`
 * and can run on `chosenId`. Sorted by how many computers have the item (desc), then installable
 * items ahead of self-only ones, then by name. Offline computers do not count toward it.
 */
export function computeOnOtherComputers(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  chosenId: string | null,
  kind?: MatrixKind,
): OtherComputerItem[] {
  const chosen = computers.find((computer) => computer.id === chosenId)
  if (!chosen) return []
  const chosenKeys = new Set((thingsByComputer.get(chosen.id) ?? []).map((thing) => thing.key))
  const byKey = new Map<string, { thing: ComputerThing; hostIds: (string | null)[] }>()

  for (const computer of computers) {
    if (computer.id === chosen.id) continue
    if (!computer.owned || (!computer.thisComputer && !computer.online)) continue
    for (const thing of thingsByComputer.get(computer.id) ?? []) {
      if (kind && thing.kind !== kind) continue
      if (chosenKeys.has(thing.key)) continue
      if (!canRunOn(chosen, thing)) continue
      const existing = byKey.get(thing.key)
      if (existing) {
        if (!existing.hostIds.includes(computer.id)) existing.hostIds.push(computer.id)
        if (!existing.thing.portable && thing.portable) existing.thing = thing
      } else {
        byKey.set(thing.key, { thing, hostIds: [computer.id] })
      }
    }
  }

  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  return [...byKey.values()]
    .map(({ thing, hostIds }): OtherComputerItem => ({
      key: thing.key,
      thing,
      hostIds,
      count: hostIds.length,
      installable:
        thing.portable &&
        chosen.owned &&
        (thing.remoteInstallable !== false || chosen.thisComputer),
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.installable === b.installable ? 0 : a.installable ? -1 : 1) ||
        collator.compare(a.thing.name, b.thing.name),
    )
}

/**
 * Picks the best default source computer for "Set up <target> like <source>": the online computer
 * (other than `targetId`) with the most installable missing items for `targetId`.
 */
export function pickBestSourceForTarget(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  targetId: string | null,
): string | null {
  const target = computers.find((computer) => computer.id === targetId)
  const others = computers.filter((computer) => computer.id !== targetId)
  if (!target || others.length === 0) return others[0]?.id ?? null
  const targetThings = thingsByComputer.get(target.id) ?? []
  let bestId: string | null | undefined
  let bestMissing = -1
  let bestTotal = -1
  for (const from of others) {
    if (!from.thisComputer && !from.online) continue
    const fromThings = thingsByComputer.get(from.id) ?? []
    const missing = missingOn(fromThings, targetThings, target).length
    if (missing > bestMissing || (missing === bestMissing && fromThings.length > bestTotal)) {
      bestId = from.id
      bestMissing = missing
      bestTotal = fromThings.length
    }
  }
  return bestId !== undefined ? bestId : others[0]!.id
}

export const MIN_COMPARE_COMPUTERS = 2
export const MAX_COMPARE_COMPUTERS = 4

function computerDifferenceCount(
  aThings: readonly ComputerThing[],
  bThings: readonly ComputerThing[],
): number {
  const aMap = new Map(aThings.map((thing) => [thing.key, thing.state]))
  const bMap = new Map(bThings.map((thing) => [thing.key, thing.state]))
  let diffs = 0
  for (const [key, state] of aMap) {
    if (bMap.get(key) !== state) diffs += 1
  }
  for (const key of bMap.keys()) {
    if (!aMap.has(key)) diffs += 1
  }
  return diffs
}

/**
 * Picks the default computers for Compare (2 to 3 computers, max 4):
 * this computer, the chosen computer, and the online computer(s) with the most differences
 * relative to the chosen computer. Falls back to offline computers only if fewer than 2 computers
 * would otherwise be selected.
 */
export function pickDefaultCompareIds(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  chosenId: string | null,
): (string | null)[] {
  if (computers.length <= MIN_COMPARE_COMPUTERS) return computers.map((computer) => computer.id)
  const picked: (string | null)[] = []
  const add = (id: string | null) => {
    if (!picked.includes(id) && computers.some((computer) => computer.id === id)) picked.push(id)
  }
  const local = computers.find((computer) => computer.thisComputer)
  if (local) add(local.id)
  add(chosenId)

  const chosenThings = thingsByComputer.get(chosenId) ?? []
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  const onlineCandidates = computers
    .filter(
      (computer) => !picked.includes(computer.id) && (computer.thisComputer || computer.online),
    )
    .map((computer) => ({
      id: computer.id,
      name: computer.name,
      diffs: computerDifferenceCount(chosenThings, thingsByComputer.get(computer.id) ?? []),
    }))
    .sort((a, b) => b.diffs - a.diffs || collator.compare(a.name, b.name))

  const targetCount = Math.min(3, computers.length)
  for (const candidate of onlineCandidates) {
    if (picked.length >= targetCount) break
    picked.push(candidate.id)
  }
  if (picked.length < MIN_COMPARE_COMPUTERS) {
    for (const computer of computers) {
      if (picked.length >= MIN_COMPARE_COMPUTERS) break
      add(computer.id)
    }
  }
  return picked.slice(0, MAX_COMPARE_COMPUTERS)
}

/** Whether a compare row is identical across every compared computer (all have it cleanly). */
export function isIdenticalCompareRow(
  row: MatrixRow,
  comparedIds: readonly (string | null)[],
): boolean {
  if (comparedIds.length === 0) return true
  let commonState: ThingState | null = null
  for (const id of comparedIds) {
    const cell = row.cells.get(id)
    if (!cell || cell.kind !== 'has') return false
    if (isAttention(cell.state) || cell.state === 'update') return false
    if (commonState === null) commonState = cell.state
    else if (cell.state !== commonState) return false
  }
  return true
}

/** Filters compare matrix groups when "Only differences" is toggled, returning shown and hidden counts. */
export function filterCompareGroups(
  groups: readonly MatrixGroup[],
  comparedIds: readonly (string | null)[],
  onlyDifferences: boolean,
): { groups: MatrixGroup[]; shownCount: number; hiddenCount: number } {
  let shownCount = 0
  let hiddenCount = 0
  const filtered: MatrixGroup[] = []
  for (const group of groups) {
    const rows = onlyDifferences
      ? group.rows.filter((row) => {
          const same = isIdenticalCompareRow(row, comparedIds)
          if (same) hiddenCount += 1
          return !same
        })
      : group.rows
    if (rows.length > 0) {
      shownCount += rows.length
      filtered.push({ kind: group.kind, rows })
    }
  }
  return { groups: filtered, shownCount, hiddenCount }
}

/** One non-Marketplace item matching a search query only on another computer. */
export interface OtherComputerSearchMatch {
  hostId: string | null
  hostName: string
  hostOnline: boolean
  thingKey: string
  thingName: string
  kind: MatrixKind
}

/**
 * Counts how many owned computers hold each item key, and how many computers other than `chosenId`
 * hold it (for the quiet "on N of your computers" note on search rows).
 */
export function buildItemPresenceCounts(
  computers: readonly ComputerFacts[],
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>,
  chosenId: string | null,
): Map<string, { total: number; otherCount: number }> {
  const hostsByKey = new Map<string, Set<string | null>>()
  for (const computer of computers) {
    if (!computer.owned) continue
    for (const thing of thingsByComputer.get(computer.id) ?? []) {
      let set = hostsByKey.get(thing.key)
      if (!set) {
        set = new Set()
        hostsByKey.set(thing.key, set)
      }
      set.add(computer.id)
    }
  }
  const out = new Map<string, { total: number; otherCount: number }>()
  for (const [key, set] of hostsByKey) {
    const hasChosen = set.has(chosenId)
    out.set(key, { total: set.size, otherCount: set.size - (hasChosen ? 1 : 0) })
  }
  return out
}

/**
 * Finds non-Marketplace items (manually added servers, local skills, local plugins, custom
 * workflows) matching `query` on other computers that are not present on `chosenId` or in the
 * Marketplace results.
 */
export function findOtherComputerOnlyMatches(input: {
  query: string
  chosenId: string | null
  computers: readonly ComputerFacts[]
  thingsByComputer: ReadonlyMap<string | null, readonly ComputerThing[]>
  marketplaceKeys?: ReadonlySet<string>
}): OtherComputerSearchMatch[] {
  const needle = input.query.trim().toLocaleLowerCase()
  if (!needle) return []
  const chosenKeys = new Set(
    (input.thingsByComputer.get(input.chosenId) ?? []).map((thing) => thing.key),
  )
  const out: OtherComputerSearchMatch[] = []
  for (const computer of input.computers) {
    if (computer.id === input.chosenId || !computer.owned) continue
    for (const thing of input.thingsByComputer.get(computer.id) ?? []) {
      if (thing.portable) continue
      if (chosenKeys.has(thing.key)) continue
      if (input.marketplaceKeys?.has(thing.key)) continue
      const hay = `${thing.name} ${thing.meta}`.toLocaleLowerCase()
      if (!hay.includes(needle)) continue
      out.push({
        hostId: computer.id,
        hostName: computer.name,
        hostOnline: computer.thisComputer || computer.online,
        thingKey: thing.key,
        thingName: thing.name,
        kind: thing.kind,
      })
    }
  }
  return out
}
