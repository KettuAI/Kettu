// Global renderer store for offline (unpacked) Kettu browser extension updates.
// Subscribes to main-process status broadcasts and Native Messaging popup triggers,
// and coordinates the 3-stage in-app guidance dialog across all entry points.

import { create } from 'zustand'
import {
  deriveBrowserExtensionUpdateOffer,
  getExtensionDialogCompletedVersion,
  type BrowserExtensionOutdatedInstance,
  type BrowserExtensionUpdateDialogState,
  type BrowserExtensionDownloadTarget,
  type BrowserExtensionUpdateStatus,
} from '@shared/browser-extension-updates'
import { isWeb } from '@renderer/lib/platform'

export const useBrowserExtensionUpdatesStore = create<BrowserExtensionUpdateDialogState>()(() => ({
  status: null,
  dialogOpen: false,
  dialogTarget: null,
  dialogInitialVersion: null,
  dialogInitialInstances: [],
  dialogCompletedVersion: null,
}))

let initialized = false

export function extensionDialogInstances(
  initialInstances: BrowserExtensionOutdatedInstance[],
  outdated: BrowserExtensionOutdatedInstance[],
): BrowserExtensionOutdatedInstance[] {
  const instancesById = new Map(initialInstances.map((inst) => [inst.instanceId, inst]))
  for (const inst of outdated) {
    instancesById.set(inst.instanceId, inst)
  }
  return [...instancesById.values()]
}

function resolveDialog(
  state: BrowserExtensionUpdateDialogState,
): BrowserExtensionUpdateDialogState {
  const { status, dialogTarget } = state
  if (!state.dialogOpen || state.dialogCompletedVersion !== null) return state
  const offer = deriveBrowserExtensionUpdateOffer(status)
  // The dialog can open before the first release check returns.
  if (offer && state.dialogInitialInstances.length === 0) {
    state = {
      ...state,
      dialogInitialInstances: offer.instances,
      dialogInitialVersion: offer.version,
    }
  }
  const instances = extensionDialogInstances(state.dialogInitialInstances, offer?.instances ?? [])
  const targets = new Set(instances.map((inst) => inst.target))
  let target = dialogTarget
  if (status?.download.state === 'downloading') {
    target = status.download.target ?? dialogTarget
  } else if (!dialogTarget || !targets.has(dialogTarget)) {
    target =
      offer && targets.has(offer.primaryTarget)
        ? offer.primaryTarget
        : (instances[0]?.target ?? dialogTarget)
  }
  // Keep late profiles in the snapshot even if they disconnect before upgrading.
  const initial = state.dialogInitialInstances
  const initialIds = new Set(initial.map((inst) => inst.instanceId))
  const added = instances.filter(
    (inst) => inst.target === target && !initialIds.has(inst.instanceId),
  )
  if (added.length > 0) {
    state = { ...state, dialogInitialInstances: [...initial, ...added] }
  }
  return {
    ...state,
    dialogTarget: target,
    dialogCompletedVersion: getExtensionDialogCompletedVersion(state, target),
  }
}

function applyExtensionUpdateStatus(next: BrowserExtensionUpdateStatus): void {
  useBrowserExtensionUpdatesStore.setState((state) => resolveDialog({ ...state, status: next }))
}

/** Loads the current extension update snapshot and binds main-process IPC listeners (once). */
export function initBrowserExtensionUpdates(): void {
  if (isWeb || initialized) return
  initialized = true
  window.kettu.browser.onExtensionUpdateChanged((next) => {
    applyExtensionUpdateStatus(next)
  })
  window.kettu.browser.onOpenExtensionUpdateDialog((payload) => {
    openBrowserExtensionUpdateDialog(payload?.target)
  })
  void window.kettu.browser
    .extensionUpdateStatus()
    .then((next) => {
      applyExtensionUpdateStatus(next)
    })
    .catch((error: unknown) => {
      console.warn('Could not read browser extension update status', error)
    })
}

/** Opens the in-app extension update guidance dialog from any touchpoint (card, Settings, Popup). */
export function openBrowserExtensionUpdateDialog(target?: BrowserExtensionDownloadTarget): void {
  if (isWeb) return
  const {
    status: current,
    dialogInitialInstances,
    dialogInitialVersion,
  } = useBrowserExtensionUpdatesStore.getState()
  const outdated = current?.outdatedInstances ?? []
  const resolvedTarget = target ?? outdated[0]?.target ?? 'chrome'
  // A download locks the target even if its profiles disconnect before the dialog reopens.
  const retained =
    current?.download.state === 'downloading'
      ? dialogInitialInstances.filter((inst) => inst.target === current.download.target)
      : []
  useBrowserExtensionUpdatesStore.setState(
    resolveDialog({
      status: current,
      dialogOpen: true,
      dialogTarget: resolvedTarget,
      dialogInitialVersion:
        (retained.length ? dialogInitialVersion : null) ?? current?.latest?.version ?? null,
      dialogInitialInstances: retained.length
        ? extensionDialogInstances(outdated, retained)
        : outdated,
      dialogCompletedVersion: null,
    }),
  )
  if (current && current.hasOfflineExtension && !current.latest && !current.checking) {
    void checkBrowserExtensionUpdates()
  }
}

/** Closes the extension update guidance dialog. */
export function closeBrowserExtensionUpdateDialog(): void {
  useBrowserExtensionUpdatesStore.setState({
    dialogOpen: false,
    dialogCompletedVersion: null,
  })
}

/** Switches which browser package (`chrome` / `edge`) the open dialog downloads and guides for. */
export function setBrowserExtensionDialogTarget(target: BrowserExtensionDownloadTarget): void {
  useBrowserExtensionUpdatesStore.setState((state) => {
    if (state.status?.download.state === 'downloading' || state.dialogTarget === target)
      return state
    return resolveDialog({ ...state, dialogTarget: target, dialogCompletedVersion: null })
  })
}

/** Triggers a manual check for the latest browser extension release. */
export async function checkBrowserExtensionUpdates(): Promise<BrowserExtensionUpdateStatus | null> {
  if (isWeb) return null
  const next = await window.kettu.browser.checkExtensionUpdates()
  applyExtensionUpdateStatus(next)
  return next
}

/** Downloads and SHA-256 verifies the matching browser extension `.zip` into Downloads. */
export async function downloadBrowserExtensionUpdate(
  target?: BrowserExtensionDownloadTarget,
): Promise<BrowserExtensionUpdateStatus | null> {
  if (isWeb) return null
  const next = await window.kettu.browser.downloadExtensionUpdate(target)
  applyExtensionUpdateStatus(next)
  return next
}

/** Reveals the last verified downloaded extension `.zip` in Finder / Explorer. */
export async function revealBrowserExtensionDownload(): Promise<boolean> {
  if (isWeb) return false
  return window.kettu.browser.revealExtensionDownload()
}

/** Persists or clears the dismissed extension release version (`null` restores it). */
export async function dismissBrowserExtensionUpdate(
  version: string | null,
): Promise<BrowserExtensionUpdateStatus | null> {
  if (isWeb) return null
  const next = await window.kettu.browser.dismissExtensionUpdate(version)
  applyExtensionUpdateStatus(next)
  return next
}
