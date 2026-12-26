// Pure model, validation, filtering, and persistence helpers for saved multi-host workspaces.

import { randomId } from './random-id'

/** Key identifying this computer inside workspace member lists and sidebar host filters. */
export const THIS_COMPUTER_HOST_ID = 'this-computer'

/** Filter token for dynamically showing only online computers. */
export const ONLINE_HOSTS_FILTER = 'online-hosts'

/** Prefix used in persisted `view:v1` `hostFilter` values for saved workspaces. */
export const WORKSPACE_FILTER_PREFIX = 'ws:'

export const MAX_HOST_WORKSPACES = 50
export const MAX_HOST_WORKSPACE_NAME_CHARS = 40
export const MAX_HOST_WORKSPACE_ID_CHARS = 64
export const MAX_HOST_WORKSPACE_HOSTS = 200
export const MAX_HOST_WORKSPACE_HOST_ID_CHARS = 128

/** Inline member-name limits before a workspace menu row collapses to a host count. */
export const WORKSPACE_INLINE_MAX_MEMBERS = 2
export const WORKSPACE_INLINE_MAX_CHARS = 18

export type WorkspaceMemberSummary =
  { kind: 'empty' } | { kind: 'names'; text: string } | { kind: 'count'; count: number }

/**
 * Chooses whether a workspace menu row shows member names inline or collapses to a count so the
 * workspace name stays visible and long multi-host lists never overflow the popover.
 */
export function resolveWorkspaceMemberSummary(
  memberNames: readonly string[],
  separator: string,
): WorkspaceMemberSummary {
  if (memberNames.length === 0) return { kind: 'empty' }
  if (memberNames.length === 1) return { kind: 'names', text: memberNames[0]! }
  if (memberNames.length <= WORKSPACE_INLINE_MAX_MEMBERS) {
    const joined = memberNames.join(separator)
    if (joined.length <= WORKSPACE_INLINE_MAX_CHARS) {
      return { kind: 'names', text: joined }
    }
  }
  return { kind: 'count', count: memberNames.length }
}

const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

/** A client-local named group of paired hosts for one-click sidebar switching. */
export interface HostWorkspace {
  id: string
  name: string
  hostIds: string[]
}

/** Formats a workspace id as a `view:v1` `hostFilter` token (`ws:<id>`). */
export function workspaceFilterOf(id: string): string {
  return `${WORKSPACE_FILTER_PREFIX}${id}`
}

/** Extracts the workspace id from a `hostFilter` value, or null when it is not a workspace filter. */
export function parseWorkspaceFilter(filter: string | null | undefined): string | null {
  if (typeof filter !== 'string' || !filter.startsWith(WORKSPACE_FILTER_PREFIX)) return null
  const id = filter.slice(WORKSPACE_FILTER_PREFIX.length)
  return id.length > 0 ? id : null
}

/** Returns whether `filter` selects a saved workspace (`ws:<id>`). */
export function isWorkspaceFilter(filter: string | null | undefined): boolean {
  return parseWorkspaceFilter(filter) !== null
}

/** Generates a new unique workspace identifier compatible with `isHostWorkspaceId`. */
export function createHostWorkspaceId(): string {
  return randomId()
}

/** Validates a stored workspace identifier. */
export function isHostWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_HOST_WORKSPACE_ID_CHARS &&
    WORKSPACE_ID_RE.test(value)
  )
}

/** Validates a single member host identifier stored in `HostWorkspace.hostIds`. */
export function isHostWorkspaceHostId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HOST_WORKSPACE_HOST_ID_CHARS &&
    value === value.trim() &&
    !CONTROL_CHAR_RE.test(value)
  )
}

/** Normalizes user input into a clean single-line workspace name clamped on code-point boundaries. */
export function normalizeHostWorkspaceName(raw: string): string {
  const collapsed = raw
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= MAX_HOST_WORKSPACE_NAME_CHARS) return collapsed
  let out = ''
  for (const ch of collapsed) {
    if (out.length + ch.length > MAX_HOST_WORKSPACE_NAME_CHARS) break
    out += ch
  }
  return out.trim()
}

/** Deduplicates and normalizes a workspace's member host id list while preserving order. */
export function normalizeHostWorkspaceHostIds(hostIds: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of hostIds) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!isHostWorkspaceHostId(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_HOST_WORKSPACE_HOSTS) break
  }
  return out
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const WORKSPACE_KEYS = new Set(['id', 'name', 'hostIds'])

/** Strictly validates a `hostWorkspaces` settings patch value; returns an error message or null. */
export function validateHostWorkspaces(value: unknown, path = 'hostWorkspaces'): string | null {
  if (!Array.isArray(value) || value.length > MAX_HOST_WORKSPACES) {
    return `"${path}" must be an array of at most ${MAX_HOST_WORKSPACES} workspaces`
  }
  const seenIds = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const entry = value[i]
    const entryPath = `${path}[${i}]`
    if (!isPlainRecord(entry) || Object.keys(entry).some((key) => !WORKSPACE_KEYS.has(key))) {
      return `"${entryPath}" must be an object with "id", "name", and "hostIds"`
    }
    if (!isHostWorkspaceId(entry.id)) {
      return `"${entryPath}.id" must be a valid workspace id`
    }
    if (seenIds.has(entry.id)) {
      return `"${path}" must not repeat workspace id "${entry.id}"`
    }
    seenIds.add(entry.id)
    if (
      typeof entry.name !== 'string' ||
      entry.name.length === 0 ||
      entry.name.length > MAX_HOST_WORKSPACE_NAME_CHARS ||
      entry.name !== entry.name.trim() ||
      CONTROL_CHAR_RE.test(entry.name)
    ) {
      return `"${entryPath}.name" must be a non-empty trimmed string of at most ${MAX_HOST_WORKSPACE_NAME_CHARS} characters`
    }
    if (!Array.isArray(entry.hostIds) || entry.hostIds.length > MAX_HOST_WORKSPACE_HOSTS) {
      return `"${entryPath}.hostIds" must be an array of at most ${MAX_HOST_WORKSPACE_HOSTS} host ids`
    }
    const seenHosts = new Set<string>()
    for (const hostId of entry.hostIds) {
      if (!isHostWorkspaceHostId(hostId)) {
        return `"${entryPath}.hostIds" contains an invalid host id`
      }
      if (seenHosts.has(hostId)) {
        return `"${entryPath}.hostIds" must not repeat "${hostId}"`
      }
      seenHosts.add(hostId)
    }
  }
  return null
}

/** Leniently reads stored workspaces from disk or browser storage, dropping malformed entries. */
export function sanitizeHostWorkspaces(raw: unknown): HostWorkspace[] {
  if (!Array.isArray(raw)) return []
  const out: HostWorkspace[] = []
  const seenIds = new Set<string>()
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue
    if (!isHostWorkspaceId(entry.id) || seenIds.has(entry.id)) continue
    if (typeof entry.name !== 'string') continue
    const name = normalizeHostWorkspaceName(entry.name)
    if (!name) continue
    const rawHostIds = Array.isArray(entry.hostIds) ? entry.hostIds : []
    const hostIds = normalizeHostWorkspaceHostIds(
      rawHostIds.filter((item): item is string => typeof item === 'string'),
    )
    seenIds.add(entry.id)
    out.push({ id: entry.id, name, hostIds })
    if (out.length >= MAX_HOST_WORKSPACES) break
  }
  return out
}

/** Looks up the workspace referenced by `filter` (`ws:<id>`), or null when absent or not a workspace. */
export function findHostWorkspace(
  workspaces: readonly HostWorkspace[],
  filter: string | null | undefined,
): HostWorkspace | null {
  const id = parseWorkspaceFilter(filter)
  if (!id) return null
  return workspaces.find((ws) => ws.id === id) ?? null
}

/**
 * Resolves a workspace's paired member host ids (`null` for this computer, string for paired
 * remotes), preserving this computer first and then known remotes in their list order. Unknown or
 * removed remote host ids are ignored without mutating the stored workspace.
 */
export function resolveWorkspaceMemberHostIds(
  workspace: HostWorkspace,
  knownRemoteHostIds: readonly string[],
): (string | null)[] {
  const members = new Set(workspace.hostIds)
  const out: (string | null)[] = []
  if (members.has(THIS_COMPUTER_HOST_ID)) out.push(null)
  for (const hostId of knownRemoteHostIds) {
    if (members.has(hostId)) out.push(hostId)
  }
  return out
}

/**
 * Resolves display names of a workspace's paired members (this computer first when included, then
 * matching paired remotes in `remotes` order; offline paired remotes stay included).
 */
export function resolveWorkspaceMemberNames(
  workspace: HostWorkspace,
  selfName: string,
  remotes: readonly { id: string; name: string }[],
): string[] {
  const members = new Set(workspace.hostIds)
  const names: string[] = []
  if (members.has(THIS_COMPUTER_HOST_ID)) names.push(selfName)
  for (const host of remotes) {
    if (members.has(host.id)) names.push(host.name)
  }
  return names
}

/**
 * Resolves the visible host ids for the sidebar and global pages:
 * - `null`: every host in `orderedAll`
 * - `online-hosts`: this computer (`null`) plus online remote hosts
 * - `ws:<id>`: the workspace's member hosts in `orderedAll` order (offline members included);
 *   falls back to `orderedAll` when the workspace is missing or has zero remaining paired hosts
 * - `this-computer` or a remote host id: that single host, falling back to `orderedAll` if removed
 */
export function resolveShownHostIds({
  orderedAll,
  onlineRemoteIds,
  filter,
  workspaces,
}: {
  orderedAll: readonly (string | null)[]
  onlineRemoteIds: ReadonlySet<string>
  filter: string | null
  workspaces: readonly HostWorkspace[]
}): (string | null)[] {
  if (filter === null) return [...orderedAll]
  if (filter === ONLINE_HOSTS_FILTER) {
    return orderedAll.filter((id) => id === null || onlineRemoteIds.has(id))
  }
  const workspace = findHostWorkspace(workspaces, filter)
  if (isWorkspaceFilter(filter)) {
    if (!workspace) return [...orderedAll]
    const members = new Set<string | null>()
    for (const hostId of workspace.hostIds) {
      members.add(hostId === THIS_COMPUTER_HOST_ID ? null : hostId)
    }
    const matched = orderedAll.filter((id) => members.has(id))
    return matched.length > 0 ? matched : [...orderedAll]
  }
  const one = filter === THIS_COMPUTER_HOST_ID ? null : filter
  return orderedAll.includes(one) ? [one] : [...orderedAll]
}

/**
 * Resolves the effective host switcher selection value against current paired remote hosts and
 * saved workspaces; unknown remotes, deleted workspaces, or workspaces with zero paired members
 * fall back to `null` (All hosts).
 */
export function resolveChosenHostFilter(
  filter: string | null,
  knownRemoteHostIds: readonly string[],
  workspaces: readonly HostWorkspace[] = [],
): string | null {
  if (filter === null || filter === THIS_COMPUTER_HOST_ID || filter === ONLINE_HOSTS_FILTER) {
    return filter
  }
  if (isWorkspaceFilter(filter)) {
    const workspace = findHostWorkspace(workspaces, filter)
    if (!workspace) return null
    return resolveWorkspaceMemberHostIds(workspace, knownRemoteHostIds).length > 0 ? filter : null
  }
  return knownRemoteHostIds.includes(filter) ? filter : null
}

/** New-session host scope derived from the active workspace. */
export interface WorkspaceNewSessionScope<T extends { id: string }> {
  workspace: HostWorkspace
  includesThisComputer: boolean
  remoteHosts: T[]
  memberHostIds: (string | null)[]
  /** First online member (this computer first when it is a member), or first offline member. */
  defaultHostId: string | null
}

/**
 * Computes New Session's allowed host list and default target host for the active workspace.
 * Returns null when no workspace is active or when zero paired members remain.
 */
export function resolveWorkspaceNewSessionScope<
  T extends { id: string; online: boolean; connecting?: boolean },
>(workspace: HostWorkspace | null, remotes: readonly T[]): WorkspaceNewSessionScope<T> | null {
  if (!workspace) return null
  const members = new Set(workspace.hostIds)
  const includesThisComputer = members.has(THIS_COMPUTER_HOST_ID)
  const remoteHosts = remotes.filter((host) => members.has(host.id))
  const memberHostIds: (string | null)[] = [
    ...(includesThisComputer ? [null] : []),
    ...remoteHosts.map((host) => host.id),
  ]
  if (memberHostIds.length === 0) return null
  let defaultHostId: string | null
  if (includesThisComputer) {
    defaultHostId = null
  } else {
    const firstOnline = remoteHosts.find((host) => host.online)
    const firstConnecting = firstOnline ? undefined : remoteHosts.find((host) => host.connecting)
    defaultHostId = (firstOnline ?? firstConnecting ?? remoteHosts[0]!).id
  }
  return {
    workspace,
    includesThisComputer,
    remoteHosts,
    memberHostIds,
    defaultHostId,
  }
}

/** Appends a new workspace if within limits and valid; returns the updated list and added entry. */
export function addHostWorkspace(
  workspaces: readonly HostWorkspace[],
  input: { id?: string; name: string; hostIds: readonly string[] },
): { workspaces: HostWorkspace[]; added: HostWorkspace } | null {
  if (workspaces.length >= MAX_HOST_WORKSPACES) return null
  const name = normalizeHostWorkspaceName(input.name)
  if (!name) return null
  const id = input.id ?? createHostWorkspaceId()
  if (!isHostWorkspaceId(id) || workspaces.some((ws) => ws.id === id)) return null
  const added: HostWorkspace = {
    id,
    name,
    hostIds: normalizeHostWorkspaceHostIds(input.hostIds),
  }
  return { workspaces: [...workspaces, added], added }
}

/** Renames an existing workspace in place; returns null when the normalized name is empty. */
export function renameHostWorkspace(
  workspaces: readonly HostWorkspace[],
  id: string,
  draftName: string,
): HostWorkspace[] | null {
  const name = normalizeHostWorkspaceName(draftName)
  if (!name) return null
  let changed = false
  const next = workspaces.map((ws) => {
    if (ws.id !== id) return ws
    if (ws.name === name) return ws
    changed = true
    return { ...ws, name }
  })
  return changed ? next : [...workspaces]
}

/** Toggles one host's membership in a workspace without touching any other workspace. */
export function toggleHostWorkspaceMember(
  workspaces: readonly HostWorkspace[],
  workspaceId: string,
  hostId: string,
  included: boolean,
): HostWorkspace[] {
  if (!isHostWorkspaceHostId(hostId)) return [...workspaces]
  return workspaces.map((ws) => {
    if (ws.id !== workspaceId) return ws
    const has = ws.hostIds.includes(hostId)
    if (included === has) return ws
    const hostIds = included
      ? normalizeHostWorkspaceHostIds([...ws.hostIds, hostId])
      : ws.hostIds.filter((id) => id !== hostId)
    return { ...ws, hostIds }
  })
}

/** Deletes a workspace by id without touching hosts or sessions. */
export function removeHostWorkspace(
  workspaces: readonly HostWorkspace[],
  id: string,
): HostWorkspace[] {
  return workspaces.filter((ws) => ws.id !== id)
}

/**
 * Serializes changes to the saved workspaces. Settings replace the list whole, so each change is
 * computed from the list as the change before it left it. A change that returns null writes nothing.
 */
export function createHostWorkspacesUpdater(
  read: () => readonly HostWorkspace[],
  write: (next: HostWorkspace[]) => Promise<void>,
): (change: (latest: readonly HostWorkspace[]) => HostWorkspace[] | null) => Promise<void> {
  let last: Promise<void> = Promise.resolve()
  return (change) => {
    const run = last.then(async () => {
      const next = change(read())
      if (next) await write(next)
    })
    last = run.catch(() => {})
    return run
  }
}

/**
 * Reconciles `hostFilter` against the saved workspaces list once settings have loaded:
 * keeps the choice across startup while settings load, and falls back to `null` (All hosts) if
 * an active workspace was deleted.
 */
export function reconcileActiveWorkspaceFilter(
  currentFilter: string | null,
  workspaces: readonly HostWorkspace[],
  settingsLoaded: boolean,
): string | null {
  if (!settingsLoaded || !isWorkspaceFilter(currentFilter)) return currentFilter
  return findHostWorkspace(workspaces, currentFilter) ? currentFilter : null
}
