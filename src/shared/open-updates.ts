// Pure routing and fallback planning for the `open-updates` app command (triggered by the macOS
// Dynamic Island update bar and OS update notifications) so clicking "View" never silently no-ops.

import type { AgentStatus, AgentTask } from './agent-host'
import { listsUpdate, updateOffer } from './agent-update-offer'
import {
  deriveBrowserExtensionUpdateOffer,
  type BrowserExtensionUpdateStatus,
} from './browser-extension-updates'
import { FLEET_UPDATE_ROW, fleetHarnessRowId } from './fleet-harness-updates'
import type { AgentId, HarnessId } from './thread'
import { isUpdateSilenced, type UpdateStatus } from './updates'

export type LocalAgentTaskErrors = Partial<
  Record<AgentId, { kind: AgentTask['kind']; message: string }>
>

export interface CollectLocalPendingUpdatesInput {
  status: UpdateStatus | null
  statuses: readonly AgentStatus[]
  taskErrors?: LocalAgentTaskErrors
  waiting?: readonly AgentId[]
  queued?: readonly AgentId[]
  installing?: AgentId | null
  browserExtension?: BrowserExtensionUpdateStatus | null
}

/** Snapshot of actionable local updates used to pick a Settings fallback when no list card is mounted. */
export interface LocalPendingUpdates {
  /** Actionable Kettu update (available/ready/downloading/moving) neither dismissed nor skipped. */
  activeAppUpdate: boolean
  /** Any actionable Kettu update, even if previously dismissed in the sidebar. */
  hasAppUpdate: boolean
  /** Local harnesses with an active (undismissed/running/failed/waiting/queued) update. */
  activeHarnessIds: HarnessId[]
  /** Local harnesses whose update offer was previously skipped. */
  skippedHarnessIds: HarnessId[]
  /** Undismissed offline browser extension update on offer. */
  activeBrowserExtensionUpdate: boolean
  /** Any offline browser extension update on offer, even if skipped. */
  hasBrowserExtensionUpdate: boolean
}

function isActionableAppState(status: UpdateStatus | null): {
  actionable: boolean
  active: boolean
} {
  if (!status) return { actionable: false, active: false }
  const { state } = status
  if (state.kind === 'moving') {
    return { actionable: true, active: true }
  }
  if (state.kind === 'downloading' || state.kind === 'available' || state.kind === 'ready') {
    return {
      actionable: true,
      active: !isUpdateSilenced(status, state.version),
    }
  }
  return { actionable: false, active: false }
}

/**
 * Extracts pending local Kettu, harness, and browser-extension update signals from renderer store
 * snapshots. Ignores post-update `updatedFrom` notices, non-default agents, and unregistered agents.
 */
export function collectLocalPendingUpdates(
  input: CollectLocalPendingUpdatesInput,
): LocalPendingUpdates {
  const app = isActionableAppState(input.status)
  const waitingSet = new Set(input.waiting ?? [])
  const queuedSet = new Set(input.queued ?? [])
  const taskErrors = input.taskErrors ?? {}

  const activeHarnessIds: HarnessId[] = []
  const skippedHarnessIds: HarnessId[] = []
  const seenActive = new Set<HarnessId>()
  const seenSkipped = new Set<HarnessId>()

  for (const status of input.statuses) {
    if (!status.isDefault || status.registered === false) continue
    const harnessId = status.harnessId
    const isRunning =
      (status.task?.kind === 'update' && status.task.state === 'running') ||
      input.installing === status.id
    const isFailed =
      (status.task?.kind === 'update' && status.task.state === 'failed') ||
      (!status.task && taskErrors[status.id]?.kind === 'update')
    const isQueuedOrWaiting = waitingSet.has(status.id) || queuedSet.has(status.id)
    if (!listsUpdate(status, isRunning || isQueuedOrWaiting)) continue
    const hasOffer = updateOffer(status) !== null || Boolean(status.cli?.newerVersion)

    if (isRunning || isFailed || isQueuedOrWaiting || (hasOffer && !status.updateSkipped)) {
      if (!seenActive.has(harnessId)) {
        seenActive.add(harnessId)
        activeHarnessIds.push(harnessId)
      }
      continue
    }

    if (
      hasOffer &&
      status.updateSkipped &&
      !seenActive.has(harnessId) &&
      !seenSkipped.has(harnessId)
    ) {
      seenSkipped.add(harnessId)
      skippedHarnessIds.push(harnessId)
    }
  }

  const extOffer = deriveBrowserExtensionUpdateOffer(input.browserExtension)

  return {
    activeAppUpdate: app.active,
    hasAppUpdate: app.actionable,
    activeHarnessIds,
    skippedHarnessIds,
    activeBrowserExtensionUpdate: extOffer !== null && !extOffer.skipped,
    hasBrowserExtensionUpdate: extOffer !== null,
  }
}

export type OpenUpdatesSidebarReveal = 'none' | 'expand-sidebar' | 'open-drawer'

export interface OpenUpdatesPlanInput {
  /** Whether a sidebar update card with a details/list Popover is currently mounted. */
  hasMountedListCard: boolean
  /** Whether the window is currently below the narrow-window drawer breakpoint (< 760px). */
  narrowWindow: boolean
  /** Whether the wide-window sidebar is currently collapsed. */
  sidebarCollapsed: boolean
  /** Whether the collapsed wide-window sidebar is currently hover-peeking or fading out. */
  sidebarPeek: 'open' | 'closing' | null
  /** Whether the narrow-window sidebar drawer is currently open. */
  sidebarDrawer: boolean
  /** Whether the full-window Settings overlay is currently open over the workbench. */
  settingsOpen: boolean
  /** Whether top-level Search or Shortcuts modal dialogs are currently open. */
  modalOpen: boolean
  /**
   * Whether paired remote computers exist on desktop so `Settings › Updates` renders the full
   * multi-computer view (Kettu clients + all online Agent harnesses + browser extension).
   */
  hasRemoteHosts: boolean
  /** Local pending update snapshot for single-computer Settings routing. */
  local: LocalPendingUpdates
}

export type OpenUpdatesPlan =
  | {
      kind: 'open-list'
      /** Sidebar expansion or narrow drawer reveal required so the card and Popover are visible. */
      sidebarReveal: OpenUpdatesSidebarReveal
      /** True when Settings covers the workbench and must close to expose the sidebar Popover. */
      closeSettings: boolean
      /** True when Search or Shortcuts modals must close before showing the sidebar Popover. */
      closeModals: boolean
    }
  | {
      kind: 'open-settings'
      section: 'updates' | 'harnesses'
      /** Specific harness page when a single local harness update is targeted; null for section/list. */
      item: HarnessId | null
      /** Optional row id to pulse-focus on `Settings › Updates`. */
      row: string | null
      /** Always local/global scope (`null`) for Updates and local Harnesses fallbacks. */
      hostId: null
      /** True when Search or Shortcuts modals must close so Settings is visible. */
      closeModals: boolean
    }

/**
 * Resolves how the renderer handles `command.open-updates`:
 * 1. If a sidebar update card with a list Popover is mounted, ensures the workbench and sidebar
 *    (or narrow-window drawer) are visible before opening its Popover.
 * 2. Otherwise falls back to the matching Settings page (`Settings › Updates` for fleet, app, or
 *    browser extension updates; `Settings › Harnesses` for single-computer harness-only updates) so
 *    clicking the update action never silently no-ops.
 */
export function resolveOpenUpdatesPlan(input: OpenUpdatesPlanInput): OpenUpdatesPlan {
  if (input.hasMountedListCard) {
    const sidebarReveal: OpenUpdatesSidebarReveal = input.narrowWindow
      ? input.sidebarDrawer
        ? 'none'
        : 'open-drawer'
      : input.sidebarCollapsed || input.sidebarPeek !== null
        ? 'expand-sidebar'
        : 'none'
    return {
      kind: 'open-list',
      sidebarReveal,
      closeSettings: input.settingsOpen,
      closeModals: input.modalOpen,
    }
  }

  // Multi-computer desktop view: Settings › Updates unifies Needs attention, Kettu across all
  // computers, Agent harnesses across all online computers, and browser extension updates.
  if (input.hasRemoteHosts) {
    return {
      kind: 'open-settings',
      section: 'updates',
      item: null,
      row: FLEET_UPDATE_ROW,
      hostId: null,
      closeModals: input.modalOpen,
    }
  }

  // Single-computer view: Kettu and browser extension updates live on Settings › Updates, while
  // local Agent harnesses live on Settings › Harnesses.
  if (input.local.activeAppUpdate) {
    return {
      kind: 'open-settings',
      section: 'updates',
      item: null,
      row: FLEET_UPDATE_ROW,
      hostId: null,
      closeModals: input.modalOpen,
    }
  }

  if (input.local.activeHarnessIds.length > 0) {
    return {
      kind: 'open-settings',
      section: 'updates',
      item: null,
      row:
        input.local.activeHarnessIds.length === 1
          ? fleetHarnessRowId(null, input.local.activeHarnessIds[0]!)
          : FLEET_UPDATE_ROW,
      hostId: null,
      closeModals: input.modalOpen,
    }
  }

  if (input.local.activeBrowserExtensionUpdate) {
    return {
      kind: 'open-settings',
      section: 'updates',
      item: null,
      row: FLEET_UPDATE_ROW,
      hostId: null,
      closeModals: input.modalOpen,
    }
  }

  if (!input.local.hasAppUpdate && input.local.skippedHarnessIds.length > 0) {
    return {
      kind: 'open-settings',
      section: 'updates',
      item: null,
      row:
        input.local.skippedHarnessIds.length === 1
          ? fleetHarnessRowId(null, input.local.skippedHarnessIds[0]!)
          : FLEET_UPDATE_ROW,
      hostId: null,
      closeModals: input.modalOpen,
    }
  }

  // Guaranteed fallback so `open-updates` never silently no-ops even if renderer stores lag behind.
  return {
    kind: 'open-settings',
    section: 'updates',
    item: null,
    row: FLEET_UPDATE_ROW,
    hostId: null,
    closeModals: input.modalOpen,
  }
}

export interface UpdateListRegistry {
  /** Registers a mounted list-card popover opener and returns an idempotent cleanup callback. */
  register(open: () => void): () => void
  /** Whether at least one list-card popover opener is currently registered. */
  hasMounted(): boolean
  /** Invokes every registered opener; returns true iff at least one mounted card handled it. */
  openAll(): boolean
}

/** Tracks mounted sidebar update list cards (`FleetSidebarCard`, `SeveralCard`, `BatchCard`, `InstallingCard`). */
export function createUpdateListRegistry(): UpdateListRegistry {
  const openers = new Set<() => void>()
  return {
    register(open) {
      openers.add(open)
      let active = true
      return () => {
        if (!active) return
        active = false
        openers.delete(open)
      }
    },
    hasMounted() {
      return openers.size > 0
    },
    openAll() {
      if (openers.size === 0) return false
      for (const open of [...openers]) open()
      return true
    },
  }
}
