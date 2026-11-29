// Browser environment helpers needed before `window.kettu` is initialized. Keep this module free
// of `@renderer/*` imports so `web/main.tsx` can evaluate it safely on startup.

import type { Platform } from '@shared/platform'
import type { DirectAddress } from '@shared/remote/protocol'

/** The device's own system, which picks the shortcuts' modifier. */
export function devicePlatform(agent: Pick<Navigator, 'userAgent'>): Platform {
  if (/Macintosh|Mac OS X|iPhone|iPad|iPod/.test(agent.userAgent)) return 'darwin'
  if (/Windows/.test(agent.userAgent)) return 'win32'
  return 'linux'
}

/** The page's address as a direct one, with the port its scheme implies when it names none. */
export function pageAddress(
  location: Pick<Location, 'hostname' | 'port' | 'protocol'>,
): DirectAddress {
  return {
    host: location.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: Number(location.port) || (location.protocol === 'https:' ? 443 : 80),
  }
}
