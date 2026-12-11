// The local protocol conversion sidecar, built from native/bridge and installed on demand as an
// official native component the first time a provider needs conversion.

import type { Platform } from './platform'

export const PROTOCOL_BRIDGE_NAME = 'kettu-protocol-bridge'

export function protocolBridgeFile(platform: Platform): string {
  return platform === 'win32' ? `${PROTOCOL_BRIDGE_NAME}.exe` : PROTOCOL_BRIDGE_NAME
}

/** The release asset of one bridge build, named by the bridge's own version. */
export function protocolBridgeAssetName(version: string, platform: Platform, arch: string): string {
  return `${PROTOCOL_BRIDGE_NAME}-${version}-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
}

/** Why the bridge could not be installed, as the native component installer reports it. */
export type ProtocolBridgeFailureCode =
  'network' | 'integrity' | 'untrusted' | 'not_found' | 'invalid' | 'io' | 'unknown'

/** The install state of a host's bridge, as its windows show it while it downloads. */
export type ProtocolBridgeStatus =
  | { state: 'idle' }
  | { state: 'downloading'; percent: number }
  | { state: 'ready' }
  | { state: 'failed'; code: ProtocolBridgeFailureCode; message: string }

const FAILURE_CODES: readonly ProtocolBridgeFailureCode[] = [
  'network',
  'integrity',
  'untrusted',
  'not_found',
  'invalid',
  'io',
  'unknown',
]

export function isProtocolBridgeFailureCode(value: unknown): value is ProtocolBridgeFailureCode {
  return typeof value === 'string' && (FAILURE_CODES as readonly string[]).includes(value)
}
