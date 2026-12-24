// Which computer a page that shows several opens with: its settings and what belongs to no computer
// come from that one. It is the one chosen last, unless that one was away as the page opened and
// another answered: then this tab goes on with the other, and the choice stays for the next tab.

import { noteHomeMoved } from '../home-moved'
import { currentHost, type AccountHosts, type HostedHost } from './hosts'

const KEY = 'kettu.home'

interface TabHome {
  /** The relay id of the host this tab opens with. */
  home: string | null
  /** The hosts that did not answer as homes since one last did, so no two take turns. */
  away: string[]
}

function read(): TabHome {
  try {
    const { home, away } = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Partial<TabHome>
    return {
      home: typeof home === 'string' ? home : null,
      away: Array.isArray(away) ? away.filter((id) => typeof id === 'string') : [],
    }
  } catch {
    return { home: null, away: [] }
  }
}

function write(next: TabHome): boolean {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next))
    return true
  } catch {
    return false
  }
}

export function homeHost(hosts: AccountHosts): HostedHost | null {
  const { home } = read()
  return hosts.hosts.find((host) => host.relay.id === home) ?? currentHost(hosts)
}

/** The home answered: from now on every other host may stand in for it again. */
export function homeReached(): void {
  const kept = read()
  if (kept.away.length > 0) write({ ...kept, away: [] })
}

/** The user chose a home, which this tab's own stands back for. */
export function homeChosen(): void {
  noteHomeMoved()
  write({ home: null, away: [] })
}

/**
 * `from` did not answer: keeps the first of the `connected` hosts not tried yet as this tab's home,
 * for the page to load again with. False when there is none, or nothing can be kept.
 */
export function leaveHome(from: HostedHost, connected: readonly HostedHost[]): boolean {
  const away = [...new Set([...read().away, from.relay.id])]
  const next = connected.find((host) => !away.includes(host.relay.id))
  if (!next || !write({ home: next.relay.id, away })) return false
  noteHomeMoved()
  return true
}
