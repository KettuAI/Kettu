import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { SignedOutReason } from '@shared/account'
import { normalizeReleaseVersion } from '@shared/updates'
import {
  JsonFileWriter,
  quarantineFile,
  readJsonFile,
  type JsonFileFlushOptions,
} from './json-file'
import { createLogger } from './log'
import { holdUnread } from './unread-files'
import type { SignedSourceList } from './update-sources'

const log = createLogger('app-state')

const ROLLOUT_SEED_RE = /^[0-9a-f]{32}$/i

export interface VersionActiveMinutes {
  version: string
  minutes: number
}

export interface StableCheck {
  at: number
  latest: string // the version it found, or the running one when nothing was newer
}

export interface BetaPromptSnooze {
  version: string
  untilMinutes: number
}

export interface PersistedSignedOut {
  reason: SignedOutReason
  at: number
}

const SIGNED_OUT_REASONS: ReadonlySet<SignedOutReason> = new Set([
  'account-page',
  'admin',
  'disabled',
  'reused',
  'expired',
  'invalid',
])

export interface AppState {
  lastRunVersion: string | null // the version that ran last, to tell a launch after an update
  dismissedUpdate: string | null // the version whose update notice was dismissed
  skippedUpdate: string | null // the version the user skipped, until a newer one runs
  updateAfterMove: string | null // the version Update moved the app to /Applications for
  notifiedUpdate: string | null // the version the island or a notification announced, once
  updateSources: SignedSourceList | null // the latest source list, checked again when read
  askedClients: string[] // the account's clients already asked about turning remote access on for
  windowsPinnedAppId: string | null // last known Windows pinned taskbar shortcut AppUserModelID
  rolloutSeed: string | null // machine-local 128-bit hex seed for staged rollout bucketing
  stableCheck: StableCheck | null // the last finished check on Stable, which looks once a day
  versionActiveMinutes: VersionActiveMinutes | null // local active minutes accumulated on a version
  dismissedBetaPromptVersion: string | null // beta version whose prompt was dismissed locally
  betaPromptSnooze: BetaPromptSnooze | null // beta version whose prompt was snoozed until an active-minute target
  dismissedBrowserExtensionUpdate: string | null // offline browser extension version dismissed locally
  lastSignedOut: PersistedSignedOut | null // last passive account sign-out reason preserved across restarts
  localStateMoved: boolean // whether the window's local storage is at the app's scheme by now
}

interface AppStateFile extends AppState {
  version: 1
}

function signedList(value: unknown): SignedSourceList | null {
  if (typeof value !== 'object' || value === null) return null
  const { payload, signature } = value as Record<string, unknown>
  return typeof payload === 'string' && typeof signature === 'string'
    ? { payload, signature }
    : null
}

function parseRolloutSeed(value: unknown): string | null {
  return typeof value === 'string' && ROLLOUT_SEED_RE.test(value) ? value.toLowerCase() : null
}

function parseStableCheck(value: unknown): StableCheck | null {
  if (typeof value !== 'object' || value === null) return null
  const { at, latest } = value as Record<string, unknown>
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  if (typeof latest !== 'string' || latest.length === 0 || latest.length > 64) return null
  return { at, latest }
}

function parseVersionActiveMinutes(value: unknown): VersionActiveMinutes | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { version, minutes } = value as Record<string, unknown>
  if (typeof version !== 'string' || version.length === 0 || version.length > 64) return null
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return null
  return { version, minutes }
}

function sameVersionActiveMinutes(
  a: VersionActiveMinutes | null,
  b: VersionActiveMinutes | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.version === b.version && a.minutes === b.minutes
}

function parseBetaPromptSnooze(value: unknown): BetaPromptSnooze | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { version, untilMinutes } = value as Record<string, unknown>
  if (typeof version !== 'string' || version.length === 0 || version.length > 64) return null
  if (typeof untilMinutes !== 'number' || !Number.isFinite(untilMinutes) || untilMinutes <= 0) {
    return null
  }
  return { version, untilMinutes: Math.floor(untilMinutes) }
}

function sameBetaPromptSnooze(a: BetaPromptSnooze | null, b: BetaPromptSnooze | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.version === b.version && a.untilMinutes === b.untilMinutes
}

function parsePersistedSignedOut(value: unknown): PersistedSignedOut | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { reason, at } = value as Record<string, unknown>
  if (typeof reason !== 'string' || !SIGNED_OUT_REASONS.has(reason as SignedOutReason)) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  return { reason: reason as SignedOutReason, at: Math.floor(at) }
}

function samePersistedSignedOut(
  a: PersistedSignedOut | null,
  b: PersistedSignedOut | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.reason === b.reason && a.at === b.at
}

function parseAppState(raw: unknown): AppState | null {
  if (typeof raw !== 'object' || raw === null) return null
  // Older files lack newer fields; each defaults cleanly when absent.
  const {
    version,
    lastRunVersion,
    dismissedUpdate,
    skippedUpdate = null,
    updateAfterMove = null,
    updateSources = null,
    notifiedUpdate = null,
    askedClients = [],
    windowsPinnedAppId = null,
    rolloutSeed = null,
    stableCheck = null,
    versionActiveMinutes = null,
    dismissedBetaPromptVersion = null,
    betaPromptSnooze = null,
    dismissedBrowserExtensionUpdate = null,
    lastSignedOut = null,
    localStateMoved = false,
  } = raw as Record<string, unknown>
  const optionalString = (value: unknown): value is string | null =>
    value === null || (typeof value === 'string' && value.length <= 256)
  if (
    version !== 1 ||
    !optionalString(lastRunVersion) ||
    !optionalString(dismissedUpdate) ||
    !optionalString(updateAfterMove) ||
    !optionalString(notifiedUpdate) ||
    !optionalString(windowsPinnedAppId) ||
    !optionalString(dismissedBetaPromptVersion) ||
    !optionalString(dismissedBrowserExtensionUpdate)
  ) {
    return null
  }
  // A kept list that no longer reads is only dropped: the next check fetches it again.
  return {
    lastRunVersion,
    dismissedUpdate,
    skippedUpdate: normalizeReleaseVersion(skippedUpdate),
    updateAfterMove,
    updateSources: signedList(updateSources),
    notifiedUpdate,
    askedClients: clientIds(askedClients),
    windowsPinnedAppId,
    rolloutSeed: parseRolloutSeed(rolloutSeed),
    stableCheck: parseStableCheck(stableCheck),
    versionActiveMinutes: parseVersionActiveMinutes(versionActiveMinutes),
    dismissedBetaPromptVersion,
    betaPromptSnooze: parseBetaPromptSnooze(betaPromptSnooze),
    dismissedBrowserExtensionUpdate,
    lastSignedOut: parsePersistedSignedOut(lastSignedOut),
    localStateMoved: localStateMoved === true,
  }
}

/** The most clients kept as asked about, the newest kept. */
const MAX_ASKED = 200

function clientIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
    .slice(-MAX_ASKED)
}

function mergeAskedClients(disk: readonly string[], held: readonly string[] | undefined): string[] {
  if (!held) return disk.slice(-MAX_ASKED)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const id of [...disk, ...held]) {
    if (seen.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  return merged.slice(-MAX_ASKED)
}

class AppStateWriter extends JsonFileWriter {
  private onRelease: (() => void) | null = null

  setOnRelease(callback: () => void): void {
    this.onRelease = callback
  }

  override release(): void {
    super.release()
    const callback = this.onRelease
    this.onRelease = null
    callback?.()
  }
}

/** Owns app-state.json: small facts main remembers between launches. */
export class AppStateStore {
  private held = false
  private heldUpdates: Partial<AppState> = {}
  /** Whether a change made with `saveLater` is not on its way to the file yet. */
  private unsaved = false

  private constructor(
    private state: AppState,
    private readonly writer: AppStateWriter,
  ) {}

  static async load(userDataPath: string): Promise<AppStateStore> {
    const path = join(userDataPath, 'app-state.json')
    const empty: AppState = {
      lastRunVersion: null,
      dismissedUpdate: null,
      skippedUpdate: null,
      updateAfterMove: null,
      updateSources: null,
      notifiedUpdate: null,
      askedClients: [],
      windowsPinnedAppId: null,
      rolloutSeed: null,
      stableCheck: null,
      versionActiveMinutes: null,
      dismissedBetaPromptVersion: null,
      betaPromptSnooze: null,
      dismissedBrowserExtensionUpdate: null,
      lastSignedOut: null,
      localStateMoved: false,
    }
    const read = await readJsonFile(path)
    let state = empty
    if (read.kind === 'ok') state = parseAppState(read.value) ?? empty
    if (read.kind === 'unreadable' || (read.kind === 'ok' && state === empty)) {
      log.warn(`app-state.json is invalid${read.kind === 'unreadable' ? `: ${read.reason}` : ''}`)
      try {
        log.warn(`Moved the invalid file to ${await quarantineFile(path)}`)
      } catch (error) {
        log.error('Could not move the invalid app-state.json aside', error)
      }
    }
    const writer = new AppStateWriter(path, log)
    const store = new AppStateStore(state, writer)
    if (read.kind === 'failed') {
      store.held = true
      writer.setOnRelease(() => store.releaseHeld())
      holdUnread(path, read.reason, {
        writer,
        log,
        take: (value) => {
          store.mergeReloaded(value)
        },
      })
    }
    if (!state.rolloutSeed) {
      store.ensureRolloutSeed()
    }
    return store
  }

  get(): AppState {
    return this.state
  }

  /** Returns the machine-local rollout seed, generating and persisting one on first use. */
  ensureRolloutSeed(): string {
    if (this.state.rolloutSeed) return this.state.rolloutSeed
    const seed = randomBytes(16).toString('hex')
    this.update({ rolloutSeed: seed })
    return seed
  }

  /** With `saveLater` a change waits in memory for the next one without it, or for `flush`. */
  update(changes: Partial<AppState>, { saveLater = false } = {}): void {
    const next = { ...this.state, ...changes }
    const askedClients = next.askedClients.slice(-MAX_ASKED)
    if (this.held) {
      this.recordHeldUpdates(changes, askedClients)
    }
    if (
      next.lastRunVersion === this.state.lastRunVersion &&
      next.dismissedUpdate === this.state.dismissedUpdate &&
      next.skippedUpdate === this.state.skippedUpdate &&
      next.updateAfterMove === this.state.updateAfterMove &&
      next.updateSources === this.state.updateSources &&
      next.notifiedUpdate === this.state.notifiedUpdate &&
      next.askedClients === this.state.askedClients &&
      next.windowsPinnedAppId === this.state.windowsPinnedAppId &&
      next.rolloutSeed === this.state.rolloutSeed &&
      next.stableCheck === this.state.stableCheck &&
      sameVersionActiveMinutes(next.versionActiveMinutes, this.state.versionActiveMinutes) &&
      next.dismissedBetaPromptVersion === this.state.dismissedBetaPromptVersion &&
      sameBetaPromptSnooze(next.betaPromptSnooze, this.state.betaPromptSnooze) &&
      next.dismissedBrowserExtensionUpdate === this.state.dismissedBrowserExtensionUpdate &&
      samePersistedSignedOut(next.lastSignedOut, this.state.lastSignedOut) &&
      next.localStateMoved === this.state.localStateMoved
    ) {
      return
    }
    this.state = { ...next, askedClients }
    if (saveLater) this.unsaved = true
    else this.schedulePersist()
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    if (this.unsaved) this.schedulePersist()
    return this.writer.flush(options)
  }

  private schedulePersist(): void {
    this.unsaved = false
    const file: AppStateFile = { version: 1, ...this.state }
    this.writer.schedule(file)
  }

  private recordHeldUpdates(changes: Partial<AppState>, askedClients: string[]): void {
    for (const [key, value] of Object.entries(changes) as Array<
      [keyof AppState, AppState[keyof AppState] | undefined]
    >) {
      if (value === undefined) continue
      if (key === 'askedClients') {
        this.heldUpdates.askedClients = askedClients
      } else {
        ;(this.heldUpdates as Record<string, unknown>)[key] = value
      }
    }
  }

  private mergeReloaded(value: unknown): void {
    const disk = parseAppState(value)
    if (!disk) return
    this.state = {
      ...disk,
      ...this.heldUpdates,
      askedClients: mergeAskedClients(disk.askedClients, this.heldUpdates.askedClients),
    }
  }

  private releaseHeld(): void {
    const hasHeldUpdates = Object.keys(this.heldUpdates).length > 0
    this.held = false
    this.heldUpdates = {}
    if (hasHeldUpdates) {
      this.schedulePersist()
    }
  }
}
