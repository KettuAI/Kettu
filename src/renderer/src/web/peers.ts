// Browser-native WebRTC backend for hosted and local web clients.
// Uses standard `RTCPeerConnection` with signed STUN servers only (ZERO TURN).

import {
  selectStunServers,
  type PeerSystem,
  type RtcConfig,
  type RtcPeerConnection,
} from '@shared/remote/p2p'

/** Returns a browser `PeerSystem` backed by native `RTCPeerConnection`, or null if unsupported. */
export function browserPeers(stun: () => readonly string[]): PeerSystem | null {
  if (typeof RTCPeerConnection !== 'function') return null
  return {
    stun: () => selectStunServers(stun()),
    create: (config: RtcConfig) =>
      new RTCPeerConnection(config as RTCConfiguration) as unknown as RtcPeerConnection,
  }
}
