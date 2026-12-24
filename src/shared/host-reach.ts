// Whether a paired computer can be reached, and how that reads while it cannot be asked: the
// process that holds the connections may not answer, which says nothing about the computer itself.

/** Whether a computer is connected, as last known. */
export interface HostReach {
  online: boolean
  /** The last question about it got no answer, so `online` and the rest are from before. */
  stale?: true
}

/** Whether work can go to the computer now. */
export function hostReachable(host: HostReach): boolean {
  return host.online && host.stale !== true
}

/** A computer's state in a tool's list. */
export function hostStateText(host: HostReach): string {
  const known = host.online ? 'online' : 'offline'
  return host.stale ? `cannot be checked right now, ${known} when last seen` : known
}

/** Why paired computers are missing from an answer or cannot be told apart from unknown ones. */
export const HOSTS_UNANSWERED =
  'Kettu cannot ask about paired computers right now, because the app on this computer is not answering. Try again in a moment.'

/** What a list says of a computer's connection. */
export function reachFields(host: HostReach): HostReach {
  return { online: host.online, ...(host.stale ? { stale: true } : {}) }
}

/** Why nothing can go to a computer `hostReachable` refuses; `offline` is what one offline reads. */
export function unreachableText(host: HostReach & { name: string }, offline: string): string {
  if (!host.stale) return offline
  return `Whether "${host.name}" is online cannot be checked right now; it was ${host.online ? 'online' : 'offline'} when last seen. ${HOSTS_UNANSWERED}`
}

/** What was known of a computer, kept while it cannot be asked. Its load is long outdated. */
export function staleHost<T extends HostReach & { load: unknown }>(host: T): T {
  return { ...host, stale: true, load: null }
}

/** A computer that just came online or went offline, which is news enough to trust again. */
export function seenHost<T extends HostReach>(host: T, online: boolean): T {
  const seen = { ...host, online }
  delete seen.stale
  return seen
}
