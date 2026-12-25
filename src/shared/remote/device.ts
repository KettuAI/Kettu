// A paired device as the host knows it, and the identity the agent host and the terminal host give a
// device's port.

import type { PortChannel } from '../port-channel'
import { currentPrimitives } from './primitives'

/** A device's id: the first 16 bytes of its X25519 public key's SHA-256, in hex. */
export const DEVICE_ID = /^[0-9a-f]{32}$/

/** The longest name a device may have. */
export const DEVICE_NAME_CHARS = 64

/** The longest kind, platform or model string a device may carry. */
export const MAX_DEVICE_FIELD = 64

/** A device that may connect to the host. */
export interface PairedDevice {
  id: string
  /** Its X25519 public key, in base64. */
  publicKey: string
  name: string
  /** `ios`, `android`, `web` or `desktop`. */
  kind: string
  /**
   * Human-readable OS name with version when known, as "macOS 27.0.1", "iOS 26.1", "Android 15",
   * or "macOS" from a browser.
   */
  platform: string
  /** The device's model, as "iPhone 17 Pro"; empty when it named none. */
  model: string
  addedAt: number
  /** When a session last opened or ended; while one is open, when it opened. */
  lastConnectedAt: number | null
  /**
   * The Kettu account its last hello named, null when it named none; a device whose account is
   * set and differs from the host's own cannot connect until the host signs in to it again.
   */
  account: string | null
}

/** What pairing learns of a device; the host derives its id and the times. */
export type NewDevice = Pick<PairedDevice, 'publicKey' | 'name' | 'kind' | 'platform' | 'model'> &
  Partial<Pick<PairedDevice, 'account'>>

/** Whether a device belongs to another account than the host's: both set, and not the same. */
export function otherAccount(device: Pick<PairedDevice, 'account'>, host: string | null): boolean {
  return device.account !== null && host !== null && device.account !== host
}

/** Native mobile client kinds allowed to remotely approve same-account discovery requests. */
const MOBILE_APPROVAL_KINDS: ReadonlySet<string> = new Set(['ios', 'android', 'harmonyos'])

/** Native client kinds (mobile and desktop apps) allowed to remotely approve same-account discovery requests. */
const DISCOVERY_APPROVAL_KINDS: ReadonlySet<string> = new Set([
  'ios',
  'android',
  'harmonyos',
  'desktop',
])

/**
 * Whether a paired device is a native mobile client.
 */
export function isMobileApprovalDevice(device: Pick<PairedDevice, 'kind'> | undefined): boolean {
  return device !== undefined && MOBILE_APPROVAL_KINDS.has(device.kind)
}

/**
 * Whether a paired device is a native Kettu client (`ios`, `android`, `harmonyos`, or `desktop`)
 * allowed to receive and answer same-account discovery approval requests for this host. Web
 * browsers and headless daemons stay excluded.
 */
export function isDiscoveryApprovalDevice(device: Pick<PairedDevice, 'kind'> | undefined): boolean {
  return device !== undefined && DISCOVERY_APPROVAL_KINDS.has(device.kind)
}

/**
 * Whether a paired device is a native desktop app (`desktop`), allowed to open pairing codes for
 * a headless daemon host.
 */
export function isDesktopPairingDevice(device: Pick<PairedDevice, 'kind'> | undefined): boolean {
  return device !== undefined && device.kind === 'desktop'
}

/**
 * Whether a paired device is an authenticated web client (`web`), eligible to manage relays,
 * discoverability, and device pairing on a headless daemon when `webRemoteAdmin` is enabled.
 */
export function isWebAdminDevice(device: Pick<PairedDevice, 'kind'> | undefined): boolean {
  return device !== undefined && device.kind === 'web'
}

/** Main could not rename or remove a device, as when the device files could not be read. */
export type DeviceChangeFailure = 'not_renamed' | 'not_removed'

/** The device a port to the agent host serves. */
export interface PortDevice {
  id: string
  name: string
  /** `ios`, `android`, `harmonyos`, `web`, or `desktop`; absent from older hosts. */
  kind?: string
  /** The device is a desktop app, whose main runs the browser calls of the turns it sends. */
  browser?: true
  /** The device reads stored images by their hash (`IMAGE_REFS_FEATURE`). */
  imageRefs?: true
  /** The device reads stored image refs inside live `session.patches` (`PATCH_IMAGE_REFS_FEATURE`). */
  patchImageRefs?: true
  /** The device's pages hold long tool outputs and inputs as digests (`TOOL_DIGESTS_FEATURE`). */
  toolDigests?: true
  /** 设备支持增量命令输出补丁（`TOOL_OUTPUT_APPEND_FEATURE`）。 */
  toolOutputAppend?: true
  /** The device natively consumes structured diff hunks (`STRUCTURED_DIFF_FEATURE`). */
  structuredDiff?: true
  /** The device draws the pages of plugins (`PLUGIN_PAGES_FEATURE`). */
  pluginPages?: true
  /** The device draws plugins' own pages in a frame (`PLUGIN_FRAMES_FEATURE`). */
  pluginFrames?: true
  /** The device takes the agents plugins added (`PLUGIN_AGENTS_FEATURE`). */
  pluginAgents?: true
  /** The device opts into explicit `devices.watchList` / `devices.unwatchList` polling (`DEVICE_LIST_WATCH_FEATURE`). */
  deviceListWatch?: true
}

export async function deviceId(publicKey: Uint8Array): Promise<string> {
  const digest = await currentPrimitives().sha256(publicKey)
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function isDeviceName(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) return false
  return [...value].length <= DEVICE_NAME_CHARS && ![...value].some((char) => char < ' ')
}

/** A device's kind or platform: a short non-empty string. */
export function isDeviceField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_DEVICE_FIELD
}

/** A device's model: a short word, or empty when the device named none. */
export function isDeviceModel(value: unknown): value is string {
  return value === '' || (isDeviceField(value) && ![...value].some((char) => char < ' '))
}

// Longer text is refused outright rather than cut, so a device cannot make the host scan megabytes.
const MAX_NAME_INPUT = 1024

/**
 * A name a device or the owner typed, made one the host keeps: control characters dropped, the
 * ends trimmed and cut to `DEVICE_NAME_CHARS`; null when nothing is left.
 */
export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_NAME_INPUT) return null
  const chars = [...value].filter((char) => char >= ' ' && char !== '\u007f')
  const name = chars.join('').trim()
  const cut = [...name].slice(0, DEVICE_NAME_CHARS).join('').trim()
  return cut.length > 0 ? cut : null
}

/** The device a port names, or null when the value does not name one. */
export function parsePortDevice(value: unknown): PortDevice | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    id,
    name,
    kind,
    browser,
    imageRefs,
    patchImageRefs,
    toolDigests,
    toolOutputAppend,
    structuredDiff,
    pluginPages,
    pluginFrames,
    pluginAgents,
    deviceListWatch,
  } = value as Record<string, unknown>
  if (typeof id !== 'string' || !DEVICE_ID.test(id) || !isDeviceName(name)) return null
  return {
    id,
    name,
    ...(isDeviceField(kind) ? { kind } : {}),
    ...(browser === true ? { browser } : {}),
    ...(imageRefs === true ? { imageRefs } : {}),
    ...(patchImageRefs === true ? { patchImageRefs } : {}),
    ...(toolDigests === true ? { toolDigests } : {}),
    ...(toolOutputAppend === true ? { toolOutputAppend } : {}),
    ...(structuredDiff === true ? { structuredDiff } : {}),
    ...(pluginPages === true ? { pluginPages } : {}),
    ...(pluginFrames === true ? { pluginFrames } : {}),
    ...(pluginAgents === true ? { pluginAgents } : {}),
    ...(deviceListWatch === true ? { deviceListWatch } : {}),
  }
}

/**
 * Reads who a port on a host's socket serves from its first message: a paired device's port starts
 * with a message of type `connect` that names it, as main sends it in the desktop app; any other
 * first message is a window's first request, which the port still carries.
 */
export function identifyPort(
  port: PortChannel,
  connect: string,
  serve: (port: PortChannel, device: PortDevice | null) => void,
): void {
  let identified = false
  let listener: ((data: unknown) => void) | null = null
  const waiting: unknown[] = []
  const rest: PortChannel = {
    send: (message) => port.send(message),
    onMessage: (next) => {
      listener = next
      for (const message of waiting.splice(0)) next(message)
    },
    onClose: (next) => port.onClose(next),
    close: () => port.close(),
  }
  port.onMessage((data) => {
    if (identified) {
      if (listener) listener(data)
      else waiting.push(data)
      return
    }
    identified = true
    if ((data as { type?: unknown } | null)?.type !== connect) {
      waiting.push(data)
      return serve(rest, null)
    }
    // A device's port that does not name one validly is never served as a window's.
    const device = parsePortDevice((data as { device?: unknown }).device)
    if (device) serve(rest, device)
    else port.close()
  })
}
