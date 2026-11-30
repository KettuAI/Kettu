import { create } from 'zustand'
import type { AgentId } from '@shared/thread'
import { normalizeReleaseVersion, type ReleaseNotes, type UpdateStatus } from '@shared/updates'
import { readJson, writeJson } from '@renderer/lib/storage'

/** A harness update asked for in the batch the update card follows, with how it ended so far. */
export interface HarnessBatchEntry {
  agentId: AgentId
  name: string
  from: string | null
  to: string
  ended: 'updated' | 'failed' | null
}

/** Where the in-app release notes modal was opened from, controlling header badges and footer CTAs. */
export type ReleaseNotesContext = 'updated' | 'pending' | 'about'

export interface ReleaseNotesTarget {
  version: string
  /** Previous version shown as a span (`0.1.34 → 0.1.35`) when applicable. */
  fromVersion?: string | null
  context: ReleaseNotesContext
  /** Renders an explicit backdrop layer when opened above Settings or another dialog. */
  overDialog?: boolean
}

interface UpdatesStore {
  status: UpdateStatus | null
  /** Set for 4 s after a check the user started found nothing. */
  justChecked: boolean
  /** Closed here, or initialized already by an earlier window of this version. */
  updatedDismissed: boolean
  /** The dialog that restarts into a downloaded update, which only Restart opens. */
  dialogOpen: boolean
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
  /** The update card was closed on updates still to do, so Settings shows a dot until opened. */
  settingsDot: boolean
  /** Counts the asks from outside the window, such as the notch island, to show the update list. */
  listAsked: number
}

const SETTINGS_DOT_KEY = 'updates.settingsDot'
const UPDATED_NOTICE_KEY = 'updates.updatedNotice'

export const useUpdatesStore = create<UpdatesStore>()(() => ({
  status: null,
  justChecked: false,
  updatedDismissed: false,
  dialogOpen: false,
  releaseNotesTarget: null,
  harnessWaiting: [],
  harnessQueued: [],
  harnessInstalling: null,
  harnessBatch: [],
  settingsDot: readJson<unknown>(SETTINGS_DOT_KEY, false) === true,
  listAsked: 0,
}))

/** Shows the update card's list of every update, where the card has one. */
export function askUpdateList(): void {
  useUpdatesStore.setState((s) => ({ listAsked: s.listAsked + 1 }))
}

/** Shows what the downloaded update brings, with Restart now and Later. */
export function openUpdateDialog(open = true): void {
  useUpdatesStore.setState({ dialogOpen: open })
}

/** Opens the in-app release notes modal for a specific version without launching a browser. */
export function openReleaseNotes(target: ReleaseNotesTarget): void {
  useUpdatesStore.setState({ releaseNotesTarget: target })
}

/** Closes the in-app release notes modal while preserving underlying context. */
export function closeReleaseNotes(): void {
  useUpdatesStore.setState({ releaseNotesTarget: null })
}

// Renderer-side memory cache so revisiting a release renders synchronously without flicker.
const releaseNotesCache = new Map<string, ReleaseNotes>()
let releaseNotesRevalidatePending = false
const revalidatedReleaseNotes = new Set<string>()

export function releaseNotesCacheKey(version: string): string {
  return normalizeReleaseVersion(version) ?? version.replace(/^v/i, '')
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

export function clearReleaseNotesCache(): void {
  releaseNotesCache.clear()
  releaseNotesRevalidatePending = false
  revalidatedReleaseNotes.clear()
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

export async function initUpdates(): Promise<void> {
  window.kettu.updates.onChanged((status) => useUpdatesStore.setState({ status }))
  const status = await window.kettu.updates.getStatus()
  const updatedDismissed = updatedNoticeDismissed(status)
  useUpdatesStore.setState(updatedDismissed ? { status, updatedDismissed } : { status })
}
