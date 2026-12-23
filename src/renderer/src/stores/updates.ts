import { create } from 'zustand'
import type { FleetHarnessBatchEntry } from '@shared/fleet-harness-updates'
import { createUpdateListRegistry } from '@shared/open-updates'
import type { AgentId } from '@shared/thread'
import {
  compareReleaseVersions,
  isBetaVotingOpen,
  normalizeReleaseVersion,
  shouldDismissUpdatedNoticeOnReleaseNotesClose,
  transitionReleaseNotesOpen,
  transitionUpdateDialogOpen,
  type BetaVerificationSnapshot,
  type BetaVoteRequest,
  type ReleaseHighlightLang,
  type ReleaseHighlightTheme,
  type ReleaseNotes,
  type ReleaseNotesContext,
  type ReleaseNotesRange,
  type UpdateStatus,
} from '@shared/updates'
import { readJson, writeJson } from '@renderer/lib/storage'

/** A harness update asked for in the batch the update card follows, with how it ended so far. */
export interface HarnessBatchEntry {
  agentId: AgentId
  name: string
  from: string | null
  to: string
  ended: 'updated' | 'failed' | null
}

export type { ReleaseNotesContext }

export interface ReleaseNotesTarget {
  version: string
  /** Previous version shown as a span (`0.1.34 → 0.1.35`) when applicable. */
  fromVersion?: string | null
  context: ReleaseNotesContext
  /** Renders an explicit backdrop layer when opened above Settings. */
  overDialog?: boolean
}

interface UpdatesStore {
  status: UpdateStatus | null
  /** Beta verification state for the running build (null until read). */
  beta: BetaVerificationSnapshot | null
  /** Set for 4 s after a check the user started found nothing. */
  justChecked: boolean
  /** Closed here, or initialized already by an earlier window of this version. */
  updatedDismissed: boolean
  /** The dialog that restarts into a downloaded update, which only Restart opens. */
  dialogOpen: boolean
  /** Set when Restart in the release notes opened that dialog, which then leaves the notes out. */
  dialogAfterNotes: { error: unknown } | null
  /** Target release currently shown in the in-app release notes modal, or null when closed. */
  releaseNotesTarget: ReleaseNotesTarget | null
  /** Harness updates asked for that wait for the harness's running sessions to end. */
  harnessWaiting: AgentId[]
  /** Harness updates asked for that wait their turn behind the one installing. */
  harnessQueued: AgentId[]
  /** The update the queue runs now, before its agent reports the task. */
  harnessInstalling: AgentId | null
  /** The harness updates asked for since the card last settled, in the order asked. */
  harnessBatch: HarnessBatchEntry[]
  /** Composite `(hostId, agentId)` keys waiting for running sessions on their host to end. */
  fleetHarnessWaiting: string[]
  /** Composite `(hostId, agentId)` keys queued behind another update on their host. */
  fleetHarnessQueued: string[]
  /** Composite `(hostId, agentId)` keys currently installing across all hosts. */
  fleetHarnessInstalling: string[]
  /** Cross-host harness updates asked for in the active or most recent fleet batch. */
  fleetHarnessBatch: FleetHarnessBatchEntry[]
  /** The update card was closed on updates still to do, so Settings shows a dot until opened. */
  settingsDot: boolean
  /** Counts the asks from outside the window, such as the notch island, to show the update list. */
  listAsked: number
}

const SETTINGS_DOT_KEY = 'updates.settingsDot'
const UPDATED_NOTICE_KEY = 'updates.updatedNotice'

export const useUpdatesStore = create<UpdatesStore>()(() => ({
  status: null,
  beta: null,
  justChecked: false,
  updatedDismissed: false,
  dialogOpen: false,
  dialogAfterNotes: null,
  releaseNotesTarget: null,
  harnessWaiting: [],
  harnessQueued: [],
  harnessInstalling: null,
  harnessBatch: [],
  fleetHarnessWaiting: [],
  fleetHarnessQueued: [],
  fleetHarnessInstalling: [],
  fleetHarnessBatch: [],
  settingsDot: readJson<unknown>(SETTINGS_DOT_KEY, false) === true,
  listAsked: 0,
}))

const updateListRegistry = createUpdateListRegistry()

/**
 * Registers a mounted sidebar update card's details/list Popover opener so `open-updates` can
 * detect whether a list card is currently mounted and open it directly.
 */
export function registerUpdateListSurface(open: () => void): () => void {
  return updateListRegistry.register(open)
}

/** Whether at least one sidebar update card with a list Popover is currently mounted. */
export function hasMountedUpdateListSurface(): boolean {
  return updateListRegistry.hasMounted()
}

/** Shows the update card's list of every update, where the card has one. Returns true if handled. */
export function askUpdateList(): boolean {
  useUpdatesStore.setState((s) => ({ listAsked: s.listAsked + 1 }))
  return updateListRegistry.openAll()
}

/** Shows what the downloaded update brings, with Restart now and Later. */
export function openUpdateDialog(open = true): void {
  useUpdatesStore.setState((s) => ({
    ...transitionUpdateDialogOpen(s, open),
    dialogAfterNotes: null,
  }))
}

/** Opens the in-app release notes modal for a specific version without launching a browser. */
export function openReleaseNotes(target: ReleaseNotesTarget): void {
  useUpdatesStore.setState(transitionReleaseNotesOpen(target))
}

/** Marks the current version's post-update sidebar notice as read so it stays hidden. */
export function dismissUpdatedNotice(): void {
  const { status, updatedDismissed } = useUpdatesStore.getState()
  if (status?.current) {
    writeJson(UPDATED_NOTICE_KEY, status.current)
  }
  if (!updatedDismissed) {
    useUpdatesStore.setState({ updatedDismissed: true })
  }
}

/** Closes the in-app release notes modal and marks the post-update notice read when opened from it. */
export function closeReleaseNotes(): void {
  const { releaseNotesTarget, status } = useUpdatesStore.getState()
  const shouldDismiss = shouldDismissUpdatedNoticeOnReleaseNotesClose(releaseNotesTarget, status)
  if (shouldDismiss && status?.current) {
    writeJson(UPDATED_NOTICE_KEY, status.current)
  }
  useUpdatesStore.setState(
    shouldDismiss
      ? { releaseNotesTarget: null, updatedDismissed: true }
      : { releaseNotesTarget: null },
  )
}

// Renderer-side memory cache so revisiting a release renders synchronously without flicker.
const releaseNotesCache = new Map<string, ReleaseNotes>()
const releaseNotesRangeCache = new Map<string, ReleaseNotesRange>()
const releaseHighlightCache = new Map<string, string | null>()
let releaseNotesRevalidatePending = false
const revalidatedReleaseNotes = new Set<string>()
const revalidatedReleaseNotesRanges = new Set<string>()

export function releaseHighlightCacheKey(
  version: string,
  lang: ReleaseHighlightLang,
  theme: ReleaseHighlightTheme,
): string {
  return `${releaseNotesCacheKey(version)}:${lang}:${theme}`
}

export function getCachedReleaseHighlight(
  version: string,
  lang: ReleaseHighlightLang,
  theme: ReleaseHighlightTheme,
): string | null | undefined {
  return releaseHighlightCache.get(releaseHighlightCacheKey(version, lang, theme))
}

export function setCachedReleaseHighlight(
  version: string,
  lang: ReleaseHighlightLang,
  theme: ReleaseHighlightTheme,
  url: string | null,
): void {
  releaseHighlightCache.set(releaseHighlightCacheKey(version, lang, theme), url)
}

export function deleteCachedReleaseHighlights(version: string): void {
  const prefix = `${releaseNotesCacheKey(version)}:`
  for (const key of [...releaseHighlightCache.keys()]) {
    if (key.startsWith(prefix)) releaseHighlightCache.delete(key)
  }
}

export function releaseNotesCacheKey(version: string): string {
  return normalizeReleaseVersion(version) ?? version.replace(/^v/i, '')
}

/** 归一化跨版本区间缓存键；当 `fromVersion` 缺失或不早于目标版本时按单版本键处理。 */
export function releaseNotesRangeCacheKey(toVersion: string, fromVersion?: string | null): string {
  const to = releaseNotesCacheKey(toVersion)
  const rawFrom = fromVersion ? releaseNotesCacheKey(fromVersion) : null
  const validFrom = rawFrom && compareReleaseVersions(rawFrom, to) < 0 ? rawFrom : null
  return validFrom ? `${validFrom}->${to}` : to
}

export function getCachedReleaseNotes(version: string): ReleaseNotes | undefined {
  return releaseNotesCache.get(releaseNotesCacheKey(version))
}

export function setCachedReleaseNotes(notes: ReleaseNotes): void {
  releaseNotesCache.set(releaseNotesCacheKey(notes.version), notes)
}

export function deleteCachedReleaseNotes(version: string): void {
  releaseNotesCache.delete(releaseNotesCacheKey(version))
}

export function getCachedReleaseNotesRange(
  toVersion: string,
  fromVersion?: string | null,
): ReleaseNotesRange | undefined {
  return releaseNotesRangeCache.get(releaseNotesRangeCacheKey(toVersion, fromVersion))
}

export function setCachedReleaseNotesRange(
  range: ReleaseNotesRange,
  requestedFromVersion?: string | null,
): void {
  const key = releaseNotesRangeCacheKey(
    range.toVersion,
    requestedFromVersion !== undefined ? requestedFromVersion : range.fromVersion,
  )
  releaseNotesRangeCache.set(key, range)
  const canonicalKey = releaseNotesRangeCacheKey(range.toVersion, range.fromVersion)
  if (canonicalKey !== key) releaseNotesRangeCache.set(canonicalKey, range)
  // 同步填充单版本缓存，使后续单版查看与区间查看互相复用。
  for (const item of range.releases) {
    setCachedReleaseNotes(item)
  }
}

export function deleteCachedReleaseNotesRange(
  toVersion: string,
  fromVersion?: string | null,
): void {
  releaseNotesRangeCache.delete(releaseNotesRangeCacheKey(toVersion, fromVersion))
  deleteCachedReleaseNotes(toVersion)
}

export function clearReleaseNotesCache(): void {
  releaseNotesCache.clear()
  releaseNotesRangeCache.clear()
  releaseHighlightCache.clear()
  releaseNotesRevalidatePending = false
  revalidatedReleaseNotes.clear()
  revalidatedReleaseNotesRanges.clear()
}

/**
 * Returns true once per version after an explicit update check so the next open revalidates
 * against upstream instead of sticking to main-process disk/manifest caches.
 */
export function consumeReleaseNotesRevalidate(version: string): boolean {
  if (!releaseNotesRevalidatePending) return false
  const key = releaseNotesCacheKey(version)
  if (revalidatedReleaseNotes.has(key)) return false
  revalidatedReleaseNotes.add(key)
  return true
}

/** 显式检查更新后，每个版本区间仅触发一次强制上游重验。 */
export function consumeReleaseNotesRangeRevalidate(
  toVersion: string,
  fromVersion?: string | null,
): boolean {
  if (!releaseNotesRevalidatePending) return false
  const key = releaseNotesRangeCacheKey(toVersion, fromVersion)
  if (revalidatedReleaseNotesRanges.has(key)) return false
  revalidatedReleaseNotesRanges.add(key)
  return true
}

export function setSettingsDot(on: boolean): void {
  if (useUpdatesStore.getState().settingsDot === on) return
  useUpdatesStore.setState({ settingsDot: on })
  writeJson(SETTINGS_DOT_KEY, on)
}

let justCheckedTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Restart on the update card and in its list: the dialog that shows what the downloaded update
 * brings, whose Restart now installs it. Running sessions are asked about by main's quit
 * confirmation.
 */
export function restartToUpdate(): void {
  openUpdateDialog()
}

/**
 * Restarts into the update from its release notes at once. Only work that the restart would stop
 * opens the update dialog, without the notes just read; main asks about unsaved files itself.
 */
export async function restartFromReleaseNotes(): Promise<void> {
  const { updates } = window.kettu
  const ask = (error: unknown): void => {
    closeReleaseNotes()
    useUpdatesStore.setState({ dialogOpen: true, dialogAfterNotes: { error } })
  }
  const target = useUpdatesStore.getState().releaseNotesTarget
  const work = await updates.runningWork().catch(() => null)
  // The notes were closed while the work was read, so the restart is no longer wanted.
  if (!target || useUpdatesStore.getState().releaseNotesTarget !== target) return
  if (work && work.sessions.length + work.terminals.length > 0) return ask(null)
  try {
    await updates.restart()
    if (useUpdatesStore.getState().releaseNotesTarget === target) closeReleaseNotes()
  } catch (error) {
    ask(error)
  }
}

export async function checkForUpdates(): Promise<void> {
  const status = await window.kettu.updates.check()
  useUpdatesStore.setState({ status })
  clearReleaseNotesCache()
  releaseNotesRevalidatePending = true
  if (status.state.kind === 'idle') {
    clearTimeout(justCheckedTimer)
    useUpdatesStore.setState({ justChecked: true })
    justCheckedTimer = setTimeout(() => useUpdatesStore.setState({ justChecked: false }), 4000)
  }
}

/**
 * Main keeps `updatedFrom` until the process ends, so every new window would show the completion
 * notice again. The first window records the version and still shows it; a later window of that
 * version starts dismissed. A launch with no `updatedFrom` records nothing, so the next update
 * can still show.
 */
function updatedNoticeDismissed(status: UpdateStatus): boolean {
  if (!status.updatedFrom) return false
  if (readJson<unknown>(UPDATED_NOTICE_KEY, null) === status.current) return true
  writeJson(UPDATED_NOTICE_KEY, status.current)
  return false
}

export async function refreshBetaStatus(
  revalidate = false,
): Promise<BetaVerificationSnapshot | null> {
  try {
    const beta = await window.kettu.updates.betaStatus(revalidate)
    useUpdatesStore.setState({ beta })
    return beta
  } catch {
    return useUpdatesStore.getState().beta
  }
}

export async function submitBetaVote(input: BetaVoteRequest): Promise<BetaVerificationSnapshot> {
  const beta = await window.kettu.updates.betaVote(input)
  useUpdatesStore.setState({ beta })
  return beta
}

export async function dismissBetaPrompt(): Promise<void> {
  const beta = await window.kettu.updates.dismissBetaPrompt()
  useUpdatesStore.setState({ beta })
  if (isBetaVotingOpen(beta.status) && beta.status?.myVote === null) {
    setSettingsDot(true)
  }
}

export async function snoozeBetaPrompt(): Promise<void> {
  const beta = await window.kettu.updates.snoozeBetaPrompt()
  useUpdatesStore.setState({ beta })
  if (isBetaVotingOpen(beta.status) && beta.status?.myVote === null) {
    setSettingsDot(true)
  }
}

/** Returns whether this computer is currently running a Beta build. */
export function useIsLocalBetaBuild(): boolean {
  const beta = useUpdatesStore((s) => s.beta)
  const statusChannel = useUpdatesStore((s) => s.status?.channel)
  if (beta?.status) return beta.status.isActiveBeta
  return statusChannel === 'beta'
}

export async function initUpdates(): Promise<void> {
  window.kettu.updates.onChanged((status) => useUpdatesStore.setState({ status }))
  window.kettu.updates.onBetaChanged((beta) => useUpdatesStore.setState({ beta }))
  const status = await window.kettu.updates.getStatus()
  const updatedDismissed = updatedNoticeDismissed(status)
  useUpdatesStore.setState(updatedDismissed ? { status, updatedDismissed } : { status })
  void refreshBetaStatus(false)
}
