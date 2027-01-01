// A window's port to a host that still starts. The window asks for everything at once, so that no
// answer waits for it to find the time to ask. The host has read what answers `FIRST_REQUESTS` by
// then: the lists a launch chooses by, and the stored session it shows. Bots, tasks, plugins and MCP
// servers may not be there yet, so every other request is kept until the start is over.

import type { HostEvent, HostMethod } from '@shared/agent-host'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort, PortReady } from '@shared/port-rpc'

const FIRST_REQUESTS: readonly HostMethod[] = [
  'projects.list',
  'projects.noProject',
  'projects.groups',
  'sessions.list',
  'sessions.archivedStats',
  'sessions.open',
  // Both, so that they keep their order.
  'sessions.watch',
  'sessions.unwatch',
]
const FIRST = new Set<unknown>(FIRST_REQUESTS)

export class EarlyPort implements PortChannel<FromPort<HostEvent>> {
  /** What waits for the start, in the order it was asked; null once that is over. */
  private kept: unknown[] | null = []
  private listener: (data: unknown) => void = () => {}

  constructor(private readonly port: PortChannel<FromPort<HostEvent> | PortReady>) {}

  /** The host has started, which its window hears before the answers to what was kept. */
  started(): void {
    const kept = this.kept ?? []
    this.kept = null
    this.port.send({ type: 'ready' })
    for (const data of kept) this.listener(data)
  }

  send(message: FromPort<HostEvent>): void {
    this.port.send(message)
  }

  onMessage(listener: (data: unknown) => void): void {
    this.listener = listener
    this.port.onMessage((data) => {
      if (this.kept && !FIRST.has((data as { method?: unknown } | null)?.method)) {
        this.kept.push(data)
      } else {
        listener(data)
      }
    })
  }

  onClose(listener: () => void): void {
    this.port.onClose(listener)
  }

  close(): void {
    this.port.close()
  }
}
