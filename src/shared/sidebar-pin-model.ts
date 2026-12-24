// Pure sidebar pinning model: effective pin places across arrangements, shared Pin menu planning,
// ordering within Pinned's three blocks (Bots, Projects, Sessions), and section/count partitioning.

import { scopedBotIdForHost } from './bot-sidebar-dedupe'
import type { HostPinScope, PinnedProjectSortMode, SessionPinScope } from './pin-types'
import { hostPinScope, sessionPinScope } from './session-pin'

/** Where a pinned item visually lives in the current sidebar arrangement. */
export type PinPlace = 'project' | 'host' | 'sidebar'

/** Kind of sidebar item that can appear in a Pin menu. */
export type PinItemKind =
  'session' | 'task' | 'project' | 'no-project' | 'bot' | 'project-group' | 'bot-group'

export type PinDisableReason = 'update_host'

export interface PinMenuOption {
  place: PinPlace
  /** True when the item currently sits at this place (shows trailing tick, hides shortcut). */
  checked: boolean
  disabled: boolean
  reason?: PinDisableReason
  /** Menu accelerator shown on session rows when not checked. */
  shortcut?: 'P' | 'Shift+P'
}

export interface PinMenuPlan {
  /**
   * - `'none'`: item cannot be pinned at all (e.g. sub-session, Bot work session).
   * - `'single'`: one applicable place (groups always; projects/Bots without a computer layer).
   * - `'submenu'`: two or more places shown in the fixed order `project`, `host`, `sidebar`.
   */
  mode: 'none' | 'single' | 'submenu'
  /** Effective visual place in the current arrangement, or null when unpinned. */
  current: PinPlace | null
  options: PinMenuOption[]
  /** True when currently pinned and unpinning is offered. */
  canUnpin: boolean
  unpinDisabled: boolean
  unpinShortcut?: 'P'
  /** For `mode === 'single'`, the one toggle action (Pin / Unpin). */
  single?: {
    pinned: boolean
    place: PinPlace
    disabled: boolean
    reason?: PinDisableReason
  }
}

export interface PlanPinMenuInput {
  kind: PinItemKind
  /** Stored wire pin scope (`null` when unpinned; `'global'` = on its computer). */
  scope: SessionPinScope | null
  /** True only in By computer arrangement with two or more hosts shown. */
  hasHostLayer: boolean
  /** True when the item's host advertises `NoProject.sidebarPins: true`. */
  hostSupportsSidebarPins: boolean
  /** For sessions: whether the session may be pinned inside its project / No project. */
  canProjectPin?: boolean
  /** True when the item's host is offline. */
  away?: boolean
}

/**
 * Resolves where a stored pin appears in the current arrangement:
 * without a computer layer (Flat, one computer, or one shown), a computer-level pin (`'global'`)
 * folds up into `'sidebar'` (the top Pinned section), ordered after `'sidebar'` pins.
 */
export function effectivePinPlace(
  scope: SessionPinScope | null,
  hasHostLayer: boolean,
): PinPlace | null {
  if (scope === null) return null
  if (scope === 'project') return 'project'
  if (scope === 'sidebar') return 'sidebar'
  return hasHostLayer ? 'host' : 'sidebar'
}

/** Whether an item with `scope` belongs in the top cross-computer `Pinned` section. */
export function isInPinnedSection(scope: SessionPinScope | null, hasHostLayer: boolean): boolean {
  return effectivePinPlace(scope, hasHostLayer) === 'sidebar'
}

/** Whether an item with `scope` sits under its own computer's heading (By computer only). */
export function isUnderHostPins(scope: SessionPinScope | null, hasHostLayer: boolean): boolean {
  return effectivePinPlace(scope, hasHostLayer) === 'host'
}

/**
 * Converts a chosen UI `PinPlace` into the wire scope sent to the host.
 * Returns `undefined` when an older host (`!hostSupportsSidebarPins`) should receive no scope
 * parameter (e.g. `projects.pin` or `tasks.update` without `scope` / `pinScope`).
 */
export function pinPlaceToWireScope(
  place: PinPlace,
  kind: PinItemKind,
  hostSupportsSidebarPins: boolean,
): SessionPinScope | undefined {
  if (place === 'project') return 'project'
  if (place === 'sidebar') {
    if (!hostSupportsSidebarPins) {
      // On an older host without a computer layer, plain Pin on a project, No project, or task
      // omits scope / pinScope so the host treats it as an ordinary pin.
      return kind === 'project' || kind === 'no-project' || kind === 'task' ? undefined : 'global'
    }
    return 'sidebar'
  }
  // place === 'host'
  if (
    !hostSupportsSidebarPins &&
    (kind === 'project' || kind === 'no-project' || kind === 'task')
  ) {
    return undefined
  }
  return 'global'
}

/**
 * Whether choosing `targetPlace` should be a no-op:
 * clicking the already-checked place changes nothing, so an on-computer (`'global'`) item shown in
 * Pinned without a computer layer keeps `'global'` on disk and returns under its computer in By
 * computer arrangement.
 */
export function isNoOpPinChoice(
  currentScope: SessionPinScope | null,
  targetPlace: PinPlace,
  hasHostLayer: boolean,
): boolean {
  return effectivePinPlace(currentScope, hasHostLayer || targetPlace === 'host') === targetPlace
}

/**
 * Computes the shared Pin menu structure for `...`, right-click, and the hover pin popover.
 * Places always appear in the fixed order `project`, `host`, `sidebar`.
 */
export function planPinMenu(input: PlanPinMenuInput): PinMenuPlan {
  const {
    kind,
    scope,
    hasHostLayer,
    hostSupportsSidebarPins,
    canProjectPin = kind === 'session' || kind === 'task',
    away = false,
  } = input
  const isSession = kind === 'session'
  // An older computer knows only its own pins, so a session there keeps that place without a
  // computer layer too.
  const offersHost = hasHostLayer || (isSession && !hostSupportsSidebarPins)
  const current = effectivePinPlace(scope, offersHost)
  const options: PinMenuOption[] = []

  const addOption = (place: PinPlace, disabled: boolean, reason?: PinDisableReason) => {
    const checked = current === place
    let shortcut: 'P' | 'Shift+P' | undefined
    if (isSession && !checked && !disabled) {
      if (place === 'project' && current === null) shortcut = 'P'
      else if (place === 'sidebar') shortcut = 'Shift+P'
    }
    options.push({
      place,
      checked,
      disabled,
      ...(disabled && reason ? { reason } : {}),
      ...(shortcut ? { shortcut } : {}),
    })
  }

  if (kind === 'session') {
    if (canProjectPin) addOption('project', away)
    if (offersHost) addOption('host', away)
    addOption(
      'sidebar',
      away || !hostSupportsSidebarPins,
      !away && !hostSupportsSidebarPins ? 'update_host' : undefined,
    )
  } else if (kind === 'task') {
    if (canProjectPin && hostSupportsSidebarPins) addOption('project', away)
    if (hasHostLayer) {
      addOption('host', away)
      addOption(
        'sidebar',
        away || !hostSupportsSidebarPins,
        !away && !hostSupportsSidebarPins ? 'update_host' : undefined,
      )
    } else {
      // Without a computer layer: new hosts pin to 'sidebar', older hosts send no `pinScope`.
      addOption('sidebar', away)
    }
  } else if (kind === 'project' || kind === 'no-project') {
    if (hasHostLayer) {
      addOption('host', away)
      addOption(
        'sidebar',
        away || !hostSupportsSidebarPins,
        !away && !hostSupportsSidebarPins ? 'update_host' : undefined,
      )
    } else {
      // Single plain Pin / Unpin row without a computer layer: older hosts omit `scope` and pin
      // on that host, which shows in Pinned when there is no computer layer.
      addOption('sidebar', away)
    }
  } else if (kind === 'bot') {
    const reason = !away && !hostSupportsSidebarPins ? ('update_host' as const) : undefined
    if (hasHostLayer) addOption('host', away || !hostSupportsSidebarPins, reason)
    addOption('sidebar', away || !hostSupportsSidebarPins, reason)
  } else if (kind === 'project-group' || kind === 'bot-group') {
    const reason = !away && !hostSupportsSidebarPins ? ('update_host' as const) : undefined
    addOption('sidebar', away || !hostSupportsSidebarPins, reason)
  }

  if (options.length === 0) {
    return { mode: 'none', current, options, canUnpin: false, unpinDisabled: true }
  }

  const canUnpin = current !== null
  const unpinDisabled =
    away ||
    (!hostSupportsSidebarPins &&
      (kind === 'bot' || kind === 'project-group' || kind === 'bot-group'))

  if (options.length === 1) {
    const only = options[0]!
    return {
      mode: 'single',
      current,
      options,
      canUnpin,
      unpinDisabled,
      ...(isSession && canUnpin ? { unpinShortcut: 'P' as const } : {}),
      single: {
        pinned: current !== null,
        place: only.place,
        disabled: current !== null ? unpinDisabled : only.disabled,
        ...(current === null && only.disabled && only.reason ? { reason: only.reason } : {}),
      },
    }
  }

  return {
    mode: 'submenu',
    current,
    options,
    canUnpin,
    unpinDisabled,
    ...(isSession && canUnpin ? { unpinShortcut: 'P' as const } : {}),
  }
}

/**
 * Computes the shared Pin menu for multi-selected items: offers only places every selected item
 * supports, checked when every item is at that place, and Unpin when at least one is pinned.
 */
export function planMultiPinMenu(inputs: readonly PlanPinMenuInput[]): PinMenuPlan {
  if (inputs.length === 0) {
    return { mode: 'none', current: null, options: [], canUnpin: false, unpinDisabled: true }
  }
  if (inputs.length === 1) return planPinMenu(inputs[0]!)
  const plans = inputs.map(planPinMenu)
  const order: readonly PinPlace[] = ['project', 'host', 'sidebar']
  const allSessions = inputs.every((item) => item.kind === 'session')
  const anyPinned = plans.some((plan) => plan.current !== null)
  const commonCurrent = plans.every((plan) => plan.current === plans[0]!.current)
    ? plans[0]!.current
    : null

  const options: PinMenuOption[] = []
  for (const place of order) {
    const matching = plans
      .map((plan) => plan.options.find((opt) => opt.place === place))
      .filter((opt): opt is PinMenuOption => opt !== undefined)
    if (matching.length !== plans.length) continue
    const checked = matching.every((opt) => opt.checked)
    const disabled = matching.some((opt) => opt.disabled)
    const anyAway = inputs.some((item) => item.away)
    const reason =
      disabled && !anyAway && matching.some((opt) => opt.reason === 'update_host')
        ? ('update_host' as const)
        : undefined
    let shortcut: 'P' | 'Shift+P' | undefined
    if (allSessions && !checked && !disabled) {
      if (place === 'project' && !anyPinned) shortcut = 'P'
      else if (place === 'sidebar') shortcut = 'Shift+P'
    }
    options.push({
      place,
      checked,
      disabled,
      ...(reason ? { reason } : {}),
      ...(shortcut ? { shortcut } : {}),
    })
  }

  const canUnpin = anyPinned
  const unpinDisabled = plans.some((plan) => plan.current !== null && plan.unpinDisabled)
  if (options.length === 0) {
    return { mode: 'none', current: commonCurrent, options, canUnpin: false, unpinDisabled: true }
  }
  if (options.length === 1) {
    const only = options[0]!
    return {
      mode: 'single',
      current: commonCurrent,
      options,
      canUnpin,
      unpinDisabled,
      ...(allSessions && canUnpin ? { unpinShortcut: 'P' as const } : {}),
      single: {
        pinned: commonCurrent !== null,
        place: only.place,
        disabled: commonCurrent !== null ? unpinDisabled : only.disabled,
        ...(commonCurrent === null && only.disabled && only.reason ? { reason: only.reason } : {}),
      },
    }
  }
  return {
    mode: 'submenu',
    current: commonCurrent,
    options,
    canUnpin,
    unpinDisabled,
    ...(allSessions && canUnpin ? { unpinShortcut: 'P' as const } : {}),
  }
}

export interface SeedablePinnedItem {
  key: string
  pinnedAt: number
  /** True when pinned globally (`pinScope === 'sidebar'`); false when computer-pinned (`'global'`). */
  sidebarPinned: boolean
}

/**
 * Canonical seed order for pinned items the user has not dragged yet:
 * `'sidebar'` pins first, then on-computer (`'global'`) pins, each by `pinnedAt` ascending, then
 * `key` ascending. Used so dragging a subset in By computer never promotes hidden on-computer pins
 * ahead of globally pinned items when viewed in Flat.
 */
export function seedPinnedOrder(entries: readonly SeedablePinnedItem[]): string[] {
  return [...entries]
    .sort((a, b) => {
      const tierA = a.sidebarPinned ? 0 : 1
      const tierB = b.sidebarPinned ? 0 : 1
      if (tierA !== tierB) return tierA - tierB
      return a.pinnedAt - b.pinnedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    })
    .map((entry) => entry.key)
}

/** Builds the canonical pinned-row seed order across all pinned sessions and tasks. */
export function seedPinnedRowIds(
  sessions: readonly { id: string; pinnedAt?: number | null; pinScope?: SessionPinScope }[],
  tasks: readonly { id: string; pinnedAt?: number | null; pinScope?: SessionPinScope }[],
): string[] {
  const entries: SeedablePinnedItem[] = []
  for (const session of sessions) {
    if (session.pinnedAt == null) continue
    entries.push({
      key: session.id,
      pinnedAt: session.pinnedAt,
      sidebarPinned: session.pinScope === 'sidebar',
    })
  }
  for (const task of tasks) {
    if (task.pinnedAt == null) continue
    entries.push({
      key: task.id,
      pinnedAt: task.pinnedAt,
      sidebarPinned: task.pinScope === 'sidebar',
    })
  }
  return seedPinnedOrder(entries)
}

/** Builds the canonical pinned-folder seed order across all pinned projects and No project groups. */
export function seedPinnedFolderKeys(
  folders: readonly { key: string; pinnedAt: number; pinScope?: 'sidebar' }[],
): string[] {
  return seedPinnedOrder(
    folders.map((folder) => ({
      key: folder.key,
      pinnedAt: folder.pinnedAt,
      sidebarPinned: folder.pinScope === 'sidebar',
    })),
  )
}

/** Builds the canonical pinned-Bot seed order across all hosts' `BotGroupsState.pins`. */
export function seedPinnedBotIds(
  byHost: Readonly<
    Record<
      string,
      { pins?: Readonly<Record<string, { pinnedAt: number; pinScope?: 'sidebar' }>> } | undefined
    >
  >,
): string[] {
  const entries: SeedablePinnedItem[] = []
  for (const [hostKey, state] of Object.entries(byHost)) {
    if (!state?.pins) continue
    const hostId = hostKey === '' ? null : hostKey
    for (const [rawId, pin] of Object.entries(state.pins)) {
      entries.push({
        key: scopedBotIdForHost(hostId, rawId),
        pinnedAt: pin.pinnedAt,
        sidebarPinned: pin.pinScope === 'sidebar',
      })
    }
  }
  return seedPinnedOrder(entries)
}

/**
 * Reorders `shown` items by moving `from` to `to`, merging into a global `savedOrder` (preserving
 * entries belonging to hidden hosts/sections in place).
 */
export function mergePinnedOrder(
  savedOrder: readonly string[] | undefined,
  shown: readonly string[],
  from: number,
  to: number,
  allKeys: readonly string[],
): string[] | null {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= shown.length ||
    to >= shown.length ||
    shown.length < 2
  ) {
    return null
  }
  const reordered = [...shown]
  const [moved] = reordered.splice(from, 1)
  if (!moved) return null
  reordered.splice(to, 0, moved)

  const base: string[] = []
  const seen = new Set<string>()
  for (const key of savedOrder ?? []) {
    if (!seen.has(key)) {
      seen.add(key)
      base.push(key)
    }
  }
  for (const key of allKeys) {
    if (!seen.has(key)) {
      seen.add(key)
      base.push(key)
    }
  }
  const shownSet = new Set(reordered)
  let cursor = 0
  const merged = base.map((key) => (shownSet.has(key) ? reordered[cursor++]! : key))
  while (cursor < reordered.length) merged.push(reordered[cursor++]!)
  return merged
}

export interface OrderablePinnedEntry {
  key: string
  pinnedAt: number
  /** True when the entry is computer-pinned (`'global'`) folded into Pinned without a host layer. */
  foldedFromHost?: boolean
}

/**
 * Sorts entries inside a Pinned block in manual/pin order:
 * - entries present in `customOrder` come first in that order;
 * - remaining entries follow with global (`'sidebar'`) items before folded on-computer (`'global'`)
 *   items, then `pinnedAt` ascending, then `key` ascending.
 */
export function sortPinnedEntries<T extends OrderablePinnedEntry>(
  entries: readonly T[],
  customOrder?: readonly string[] | null,
): T[] {
  const rank = new Map<string, number>()
  if (customOrder && customOrder.length > 0) {
    for (const [index, key] of customOrder.entries()) {
      if (!rank.has(key)) rank.set(key, index)
    }
  }
  return [...entries].sort((a, b) => {
    if (rank.size > 0) {
      const rankA = rank.get(a.key) ?? Number.POSITIVE_INFINITY
      const rankB = rank.get(b.key) ?? Number.POSITIVE_INFINITY
      if (rankA !== rankB) return rankA - rankB
    }
    const hostA = a.foldedFromHost ? 1 : 0
    const hostB = b.foldedFromHost ? 1 : 0
    if (hostA !== hostB) return hostA - hostB
    return a.pinnedAt - b.pinnedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
}

export interface SortablePinnedProject extends OrderablePinnedEntry {
  name: string
  lastActivityAt: number
  /** Higher rank sorts first in `activity` mode (e.g. waiting > running > idle). */
  activityRank?: number
}

/**
 * Sorts pinned projects (or pinned project groups) according to `NoProject.pinnedProjectSort`:
 * - `'custom'`: user drag order where saved, else global before computer-pinned, `pinnedAt` asc.
 * - `'activity'`: active rank desc, then `lastActivityAt` desc, then `pinnedAt` asc, then key.
 * - `'name'`: localized alphabetical name, then key.
 */
export function sortPinnedProjectsByMode<T extends SortablePinnedProject>(
  entries: readonly T[],
  mode: PinnedProjectSortMode,
  customOrder?: readonly string[] | null,
  locale?: string,
): T[] {
  if (mode === 'custom') return sortPinnedEntries(entries, customOrder)
  if (mode === 'name') {
    return [...entries].sort(
      (a, b) =>
        a.name.localeCompare(b.name, locale, { sensitivity: 'base' }) || a.key.localeCompare(b.key),
    )
  }
  return [...entries].sort((a, b) => {
    const rankDiff = (b.activityRank ?? 0) - (a.activityRank ?? 0)
    if (rankDiff !== 0) return rankDiff
    const timeDiff = b.lastActivityAt - a.lastActivityAt
    if (timeDiff !== 0) return timeDiff
    return a.pinnedAt - b.pinnedAt || a.key.localeCompare(b.key)
  })
}

// ── Pure sidebar section partitioning & counts ───────────────────────────────────────────────────

export interface PartitionBot {
  id: string
  hostId: string | null
  groupId?: string | null
  pinnedAt?: number | null
  pinScope?: 'sidebar'
}

export interface PartitionBotGroup {
  id: string
  hostId: string | null
  pinnedAt?: number | null
}

export interface PartitionProject {
  path: string
  hostId: string | null
  groupId?: string | null
  scratch?: boolean
  pinnedAt?: number | null
  pinScope?: 'sidebar'
}

export interface PartitionProjectGroup {
  id: string
  hostId: string | null
  pinnedAt?: number | null
}

export interface PartitionRow {
  id: string
  hostId: string | null
  pinnedAt?: number | null
  pinScope?: SessionPinScope
}

export interface PartitionSidebarInput {
  hasHostLayer: boolean
  hosts: readonly (string | null)[]
  bots: readonly PartitionBot[]
  botGroups: readonly PartitionBotGroup[]
  projects: readonly PartitionProject[]
  projectGroups: readonly PartitionProjectGroup[]
  rows: readonly PartitionRow[]
}

export interface PartitionSidebarResult {
  pinned: {
    botGroups: PartitionBotGroup[]
    bots: PartitionBot[]
    projectGroups: PartitionProjectGroup[]
    projects: PartitionProject[]
    rows: PartitionRow[]
    count: number
  }
  /** Non-pinned Bots outside Pinned (also excluding members of pinned Bot groups). */
  remainingBotsCount: number
  /** Non-scratch projects outside Pinned (also excluding members of pinned project groups). */
  remainingProjectsCount: number
  byHost: Record<
    string,
    {
      hostPinnedBots: PartitionBot[]
      remainingBots: PartitionBot[]
      remainingBotGroups: PartitionBotGroup[]
      hostPinnedProjects: PartitionProject[]
      remainingProjects: PartitionProject[]
      remainingProjectGroups: PartitionProjectGroup[]
      hostPinnedRows: PartitionRow[]
      /** True when this host has items in Pinned above and nothing left under its heading. */
      allInPinned: boolean
    }
  >
}

function hostKey(hostId: string | null): string {
  return hostId ?? ''
}

function scopedGroupKey(hostId: string | null, id: string): string {
  return `${hostKey(hostId)}:${id}`
}

/**
 * Pure reference model of what appears in Pinned vs under each computer (or in Bots / Projects),
 * enforcing "one thing in one place", group-member escape on individual pin, and exact header
 * counts across both arrangements.
 */
export function partitionSidebarPins(input: PartitionSidebarInput): PartitionSidebarResult {
  const { hasHostLayer, hosts } = input
  const hostSet = new Set(hosts)

  const bots = input.bots.filter((b) => hostSet.has(b.hostId))
  const botGroups = input.botGroups.filter((g) => hostSet.has(g.hostId))
  const projects = input.projects.filter((p) => hostSet.has(p.hostId))
  const projectGroups = input.projectGroups.filter((g) => hostSet.has(g.hostId))
  const rows = input.rows.filter((r) => hostSet.has(r.hostId))

  const pinnedBotGroupKeys = new Set<string>()
  const pinnedBotGroups: PartitionBotGroup[] = []
  for (const g of botGroups) {
    if (g.pinnedAt != null) {
      pinnedBotGroupKeys.add(scopedGroupKey(g.hostId, g.id))
      pinnedBotGroups.push(g)
    }
  }

  const pinnedProjectGroupKeys = new Set<string>()
  const pinnedProjectGroups: PartitionProjectGroup[] = []
  for (const g of projectGroups) {
    if (g.pinnedAt != null) {
      pinnedProjectGroupKeys.add(scopedGroupKey(g.hostId, g.id))
      pinnedProjectGroups.push(g)
    }
  }

  const pinnedBots: PartitionBot[] = []
  const hostPinnedBotsByHost = new Map<string, PartitionBot[]>()
  const remainingBotsByHost = new Map<string, PartitionBot[]>()
  let remainingBotsCount = 0

  for (const bot of bots) {
    const scope: HostPinScope | null = hostPinScope(bot)
    const place = effectivePinPlace(scope, hasHostLayer)
    if (place === 'sidebar') {
      pinnedBots.push(bot)
      continue
    }
    if (place === 'host') {
      const list = hostPinnedBotsByHost.get(hostKey(bot.hostId)) ?? []
      list.push(bot)
      hostPinnedBotsByHost.set(hostKey(bot.hostId), list)
      remainingBotsCount++
      continue
    }
    const inPinnedGroup =
      bot.groupId != null && pinnedBotGroupKeys.has(scopedGroupKey(bot.hostId, bot.groupId))
    if (inPinnedGroup) continue
    const list = remainingBotsByHost.get(hostKey(bot.hostId)) ?? []
    list.push(bot)
    remainingBotsByHost.set(hostKey(bot.hostId), list)
    remainingBotsCount++
  }

  const pinnedProjects: PartitionProject[] = []
  const hostPinnedProjectsByHost = new Map<string, PartitionProject[]>()
  const remainingProjectsByHost = new Map<string, PartitionProject[]>()
  let remainingProjectsCount = 0

  for (const project of projects) {
    const scope: HostPinScope | null = hostPinScope(project)
    const place = effectivePinPlace(scope, hasHostLayer)
    if (place === 'sidebar') {
      pinnedProjects.push(project)
      continue
    }
    if (place === 'host') {
      const list = hostPinnedProjectsByHost.get(hostKey(project.hostId)) ?? []
      list.push(project)
      hostPinnedProjectsByHost.set(hostKey(project.hostId), list)
      if (!project.scratch) remainingProjectsCount++
      continue
    }
    const inPinnedGroup =
      project.groupId != null &&
      pinnedProjectGroupKeys.has(scopedGroupKey(project.hostId, project.groupId))
    if (inPinnedGroup) continue
    const list = remainingProjectsByHost.get(hostKey(project.hostId)) ?? []
    list.push(project)
    remainingProjectsByHost.set(hostKey(project.hostId), list)
    if (!project.scratch) remainingProjectsCount++
  }

  const pinnedRows: PartitionRow[] = []
  const hostPinnedRowsByHost = new Map<string, PartitionRow[]>()
  for (const row of rows) {
    const scope = sessionPinScope({ pinnedAt: row.pinnedAt ?? null, pinScope: row.pinScope })
    const place = effectivePinPlace(scope, hasHostLayer)
    if (place === 'sidebar') {
      pinnedRows.push(row)
    } else if (place === 'host') {
      const list = hostPinnedRowsByHost.get(hostKey(row.hostId)) ?? []
      list.push(row)
      hostPinnedRowsByHost.set(hostKey(row.hostId), list)
    }
  }

  const hasPinnedOnHost = new Set<string>()
  for (const item of [
    ...pinnedBotGroups,
    ...pinnedBots,
    ...pinnedProjectGroups,
    ...pinnedProjects,
    ...pinnedRows,
  ]) {
    hasPinnedOnHost.add(hostKey(item.hostId))
  }

  const byHost: PartitionSidebarResult['byHost'] = {}
  for (const hostId of hosts) {
    const key = hostKey(hostId)
    const hBots = hostPinnedBotsByHost.get(key) ?? []
    const rBots = remainingBotsByHost.get(key) ?? []
    const rBotGroups = botGroups.filter(
      (g) => g.hostId === hostId && !pinnedBotGroupKeys.has(scopedGroupKey(g.hostId, g.id)),
    )
    const hProjects = hostPinnedProjectsByHost.get(key) ?? []
    const rProjects = remainingProjectsByHost.get(key) ?? []
    const rProjectGroups = projectGroups.filter(
      (g) => g.hostId === hostId && !pinnedProjectGroupKeys.has(scopedGroupKey(g.hostId, g.id)),
    )
    const hRows = hostPinnedRowsByHost.get(key) ?? []
    const hasAnythingRemaining =
      hBots.length > 0 ||
      rBots.length > 0 ||
      rBotGroups.length > 0 ||
      hProjects.length > 0 ||
      rProjects.length > 0 ||
      rProjectGroups.length > 0 ||
      hRows.length > 0
    byHost[key] = {
      hostPinnedBots: hBots,
      remainingBots: rBots,
      remainingBotGroups: rBotGroups,
      hostPinnedProjects: hProjects,
      remainingProjects: rProjects,
      remainingProjectGroups: rProjectGroups,
      hostPinnedRows: hRows,
      allInPinned: !hasAnythingRemaining && hasPinnedOnHost.has(key),
    }
  }

  return {
    pinned: {
      botGroups: pinnedBotGroups,
      bots: pinnedBots,
      projectGroups: pinnedProjectGroups,
      projects: pinnedProjects,
      rows: pinnedRows,
      count:
        pinnedBotGroups.length +
        pinnedBots.length +
        pinnedProjectGroups.length +
        pinnedProjects.length +
        pinnedRows.length,
    },
    remainingBotsCount,
    remainingProjectsCount,
    byHost,
  }
}
