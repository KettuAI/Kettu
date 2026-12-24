// The refusals for a paired computer nothing can be sent to now.

import type { HostBridgeRef } from '@shared/host-dispatch'
import { HOSTS_UNANSWERED, hostReachable, unreachableText } from '@shared/host-reach'
import { HostError } from './errors'

export function requireReachable(host: HostBridgeRef): void {
  if (hostReachable(host)) return
  throw new HostError('unavailable', unreachableText(host, `Host "${host.name}" is offline.`))
}

/** A named computer that may well be paired, while the paired ones cannot be asked for. */
export function hostsUnanswered(hostRef: string): HostError {
  return new HostError('unavailable', `Host "${hostRef}" cannot be looked up. ${HOSTS_UNANSWERED}`)
}
