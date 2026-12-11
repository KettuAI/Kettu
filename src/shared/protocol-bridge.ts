// The local protocol conversion sidecar shipped with the desktop app and daemon among their
// helpers, built from native/bridge.

import type { Platform } from './platform'

export const PROTOCOL_BRIDGE_NAME = 'kettu-protocol-bridge'

export function protocolBridgeFile(platform: Platform): string {
  return platform === 'win32' ? `${PROTOCOL_BRIDGE_NAME}.exe` : PROTOCOL_BRIDGE_NAME
}
