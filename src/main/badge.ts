import { app, BrowserWindow, nativeImage, type NativeImage } from 'electron'
import { badgeLabel, encodePng, renderBadge } from './badge-image'
import { createLogger } from './log'

const log = createLogger('badge')

let count = 0
let enabled = true
let overlayFailed = false
const overlays = new Map<string, Promise<NativeImage>>()

// Windows shows overlay icons at 16 px per scale step; 1x and 2x cover the common scales.
async function overlayImage(label: string): Promise<NativeImage> {
  const image = nativeImage.createFromBuffer(await encodePng(renderBadge(label, 16), 16, 16), {
    scaleFactor: 1,
  })
  image.addRepresentation({
    scaleFactor: 2,
    buffer: await encodePng(renderBadge(label, 32), 32, 32),
  })
  return image
}

function cachedOverlay(label: string): Promise<NativeImage> {
  let pending = overlays.get(label)
  if (!pending) {
    // Evict rejected entries so a transient encoding failure does not poison the label.
    const created = overlayImage(label).catch((error: unknown) => {
      if (overlays.get(label) === created) overlays.delete(label)
      throw error
    })
    overlays.set(label, created)
    pending = created
  }
  return pending
}

function description(shown: number): string {
  return shown === 1 ? '1 request waiting for approval' : `${shown} requests waiting for approval`
}

async function applyOverlay(window: BrowserWindow, label: string | null): Promise<void> {
  if (!label) {
    if (!window.isDestroyed()) window.setOverlayIcon(null, '')
    return
  }
  let resolved: NativeImage
  try {
    resolved = await cachedOverlay(label)
  } catch (error) {
    if (badgeLabel(shownCount()) === label) {
      overlayFailed = true
      if (!window.isDestroyed()) window.setOverlayIcon(null, '')
    }
    throw error
  }
  if (!window.isDestroyed() && badgeLabel(shownCount()) === label) {
    window.setOverlayIcon(resolved, description(shownCount()))
  }
}

function shownCount(): number {
  return enabled ? count : 0
}

/** Shows the pending-approval count on the Dock icon, the taskbar button, or the launcher. */
function apply(windows?: BrowserWindow[]): void {
  const targets = windows ?? BrowserWindow.getAllWindows()
  if (!windows) overlayFailed = false
  const shown = shownCount()
  if (process.platform === 'win32') {
    const label = badgeLabel(shown)
    for (const window of targets) {
      applyOverlay(window, label).catch((error: unknown) => log.error('Overlay failed', error))
    }
    return
  }
  // On Linux this works only where the desktop supports launcher counts, such as Unity.
  app.setBadgeCount(shown)
}

export function setBadgeCount(next: number): void {
  const clean = Number.isInteger(next) && next > 0 ? next : 0
  if (clean === count && !overlayFailed) return
  count = clean
  apply()
}

export function setBadgeEnabled(next: boolean): void {
  if (next === enabled) return
  enabled = next
  apply()
}

/** A new window has its own taskbar button on Windows, which needs the overlay too. */
export function applyBadgeTo(window: BrowserWindow): void {
  if (process.platform === 'win32' && shownCount() > 0) apply([window])
}
