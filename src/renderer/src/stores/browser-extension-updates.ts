// Global renderer store for offline (unpacked) Kettu browser extension updates.
// Subscribes to main-process status broadcasts and Native Messaging popup triggers,
// and coordinates the 3-stage in-app guidance dialog across all entry points.

import { create } from 'zustand'
import {
  compareExtensionVersions,
  type BrowserExtensionDownloadTarget,
  type BrowserExtensionOutdatedInstance,
  type BrowserExtensionUpdateStatus,
} from '@shared/browser-extension-updates'
import { isWeb } from '@renderer/lib/platform'

interface BrowserExtensionUpdatesStore {
  status: BrowserExtensionUpdateStatus | null
  dialogOpen: boolean
  dialogTarget: BrowserExtensionDownloadTarget | null
  /** Minimum release version for completion, even if the latest release changes. */
  dialogInitialVersion: string | null
  /** Outdated instances captured when the dialog opened, retained for the auto-completed summary. */
  dialogInitialInstances: BrowserExtensionOutdatedInstance[]
  /** Flips true automatically once the selected target's original instances reconnect on the new version. */
  dialogCompleted: boolean
}

export const useBrowserExtensionUpdatesStore = create<BrowserExtensionUpdatesStore>()(() => ({
  status: null,
  dialogOpen: false,
  dialogTarget: null,
  dialogInitialVersion: null,
  dialogInitialInstances: [],
  dialogCompleted: false,
}))

let initialized = false

function isDialogComplete(state: BrowserExtensionUpdatesStore): boolean {
  if (state.dialogCompleted) return true
  const { status, dialogInitialVersion } = state
  if (!state.dialogOpen || dialogInitialVersion === null || !status?.latest) return false
  const selected = state.dialogInitialInstances.filter((inst) => inst.target === state.dialogTarget)
  return (
    compareExtensionVersions(status.latest.version, dialogInitialVersion) >= 0 &&
    selected.length > 0 &&
    selected.every(({ instanceId, target }) =>
      status.currentInstances.some(
        (inst) => inst.instanceId === instanceId && inst.target === target,
      ),
    )
  )
}

function applyExtensionUpdateStatus(next: BrowserExtensionUpdateStatus): void {
  useBrowserExtensionUpdatesStore.setState((state) => ({
    status: next,
    dialogCompleted: isDialogComplete({ ...state, status: next }),
  }))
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
  const current = useBrowserExtensionUpdatesStore.getState().status
  const resolvedTarget = target ?? current?.outdatedInstances[0]?.target ?? 'chrome'
  useBrowserExtensionUpdatesStore.setState({
    dialogOpen: true,
    dialogTarget: resolvedTarget,
    dialogInitialVersion: current?.latest?.version ?? null,
    dialogInitialInstances: current?.outdatedInstances ?? [],
    dialogCompleted: false,
  })
  if (current && current.hasOfflineExtension && !current.latest && !current.checking) {
    void checkBrowserExtensionUpdates()
  }
}

/** Closes the extension update guidance dialog. */
export function closeBrowserExtensionUpdateDialog(): void {
  useBrowserExtensionUpdatesStore.setState({
    dialogOpen: false,
    dialogCompleted: false,
  })
}

/** Switches which browser package (`chrome` / `edge`) the open dialog downloads and guides for. */
export function setBrowserExtensionDialogTarget(target: BrowserExtensionDownloadTarget): void {
  useBrowserExtensionUpdatesStore.setState((state) => ({
    dialogTarget: target,
    dialogCompleted: isDialogComplete({ ...state, dialogTarget: target }),
  }))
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
