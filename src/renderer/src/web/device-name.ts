// What a browser calls itself to the host: its model and canonical OS platform for the hello,
// and a suggested name such as "Safari · iPhone" the owner sees when asked to add it.

export interface BrowserDevice {
  /** The browser, as the host's device list shows the model. */
  browser: string
  /** The short device or OS label for the suggested name, as "iPhone" or "Mac". */
  system: string
  /** The canonical OS name for hello's `client.platform`, as "iOS", "macOS", or "Web". */
  platform: string
}

/** Whether a desktop Mac user agent belongs to iPadOS (distinguished only by touch points). */
function isDesktopIPad(userAgent: string, maxTouchPoints = 0): boolean {
  return /\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1
}

/** Whether this browser runs on iPhone, iPad (including desktop-mode iPadOS) or iPod. */
export function isAppleMobile(userAgent: string, maxTouchPoints = 0): boolean {
  // iPadOS asks for desktop pages, so it tells itself apart only by its touch points.
  return /\b(iPhone|iPad|iPod)\b/.test(userAgent) || isDesktopIPad(userAgent, maxTouchPoints)
}

export function browserDevice(userAgent: string, maxTouchPoints = 0): BrowserDevice {
  const { system, platform } = systemInfoOf(userAgent, maxTouchPoints)
  return { browser: browserOf(userAgent), system, platform }
}

/** The name a browser suggests for itself. */
export function deviceName(device: BrowserDevice): string {
  return device.system ? `${device.browser} · ${device.system}` : device.browser
}

function browserOf(agent: string): string {
  // Each tests what the ones after it would also match.
  if (/\bEdgA?\//.test(agent)) return 'Edge'
  if (/\b(Firefox|FxiOS)\//.test(agent)) return 'Firefox'
  if (/\b(Chrome|CriOS)\//.test(agent)) return 'Chrome'
  if (/\bSafari\//.test(agent)) return 'Safari'
  return 'Browser'
}

function systemInfoOf(agent: string, maxTouchPoints = 0): { system: string; platform: string } {
  if (/\biPhone\b/.test(agent)) return { system: 'iPhone', platform: 'iOS' }
  if (/\biPad\b/.test(agent) || isDesktopIPad(agent, maxTouchPoints)) {
    return { system: 'iPad', platform: 'iPadOS' }
  }
  if (/\biPod\b/.test(agent)) return { system: 'iPod', platform: 'iOS' }
  if (/\bAndroid\b/.test(agent)) return { system: 'Android', platform: 'Android' }
  if (/\bMac OS X\b|\bMacintosh\b/.test(agent)) return { system: 'Mac', platform: 'macOS' }
  if (/\bWindows\b/.test(agent)) return { system: 'Windows', platform: 'Windows' }
  if (/\bCrOS\b/.test(agent)) return { system: 'ChromeOS', platform: 'ChromeOS' }
  if (/\bLinux\b/.test(agent)) return { system: 'Linux', platform: 'Linux' }
  return { system: '', platform: 'Web' }
}
