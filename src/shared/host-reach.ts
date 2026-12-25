// Whether a paired computer can be reached, and how that reads while it cannot be asked: the
// process that holds the connections may not answer, which says nothing about the computer itself.

/** Whether a computer is connected, as last known. */
export interface HostReach {
  online: boolean
  /** True when the host is intentionally in standby and wakes transparently on demand. */
  onDemand?: true
  /** The last question about it got no answer, so `online` and the rest are from before. */
  stale?: true
  /** It got none because macOS paused the app there, which holds the connections. */
  paused?: true
}

/** Whether work can go to the computer now (online, or standby that wakes on demand). */
export function hostReachable(host: HostReach): boolean {
  return (host.online || host.onDemand === true) && host.stale !== true
}

/** A computer's state in a tool's list. */
export function hostStateText(host: HostReach): string {
  const known = host.online ? 'online' : host.onDemand ? 'standby (wakes on demand)' : 'offline'
  return host.stale ? `cannot be checked right now, ${known} when last seen` : known
}

/** Why paired computers are missing from an answer or cannot be told apart from unknown ones. */
export const HOSTS_UNANSWERED =
  'Kettu cannot ask about paired computers right now, because the app on this computer is not answering. Try again in a moment.'

/** Why the app does not answer once macOS suspended its main process, and what helps. */
export const APP_PAUSED =
  'macOS paused Kettu on this computer because memory ran out. Once memory is free again, resume Kettu there, or restart it if it stays paused.'

/** `HOSTS_UNANSWERED`, or that macOS paused the app when that is why. */
export function hostsUnansweredText(paused: boolean): string {
  return paused
    ? `Kettu cannot ask about paired computers right now. ${APP_PAUSED}`
    : HOSTS_UNANSWERED
}

/** What a call the app did not answer in time fails with. */
export function unansweredCall(message: string, paused: boolean): string {
  return paused ? `${message} ${APP_PAUSED}` : message
}

/** What a list says of a computer's connection. */
export function reachFields(host: HostReach): HostReach {
  return {
    online: host.online,
    ...(host.onDemand && !host.online ? { onDemand: true } : {}),
    ...(host.stale ? { stale: true } : {}),
    ...(host.paused ? { paused: true } : {}),
  }
}

/** Why nothing can go to a computer `hostReachable` refuses; `offline` is what one offline reads. */
export function unreachableText(host: HostReach & { name: string }, offline: string): string {
  if (!host.stale) return offline
  return `Whether "${host.name}" is online cannot be checked right now; it was ${host.online ? 'online' : 'offline'} when last seen. ${hostsUnansweredText(host.paused === true)}`
}

/** What was known of a computer, kept while it cannot be asked. Its load is long outdated. */
export function staleHost<T extends HostReach & { load: unknown }>(host: T, paused: boolean): T {
  const kept: T = { ...host, stale: true, load: null }
  if (paused) kept.paused = true
  else delete kept.paused
  return kept
}

/** A computer that just came online or went offline, which is news enough to trust again. */
export function seenHost<T extends HostReach>(host: T, online: boolean): T {
  const seen = { ...host, online }
  if (online) delete seen.onDemand
  delete seen.stale
  delete seen.paused
  return seen
}
