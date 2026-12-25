import { isHostReturning } from '@renderer/features/shell/host-notice'
import { terminalHost } from '@renderer/lib/host'
import { useHostsStore } from '@renderer/stores/hosts'
import { useTerminalsStore } from '@renderer/stores/terminals'

/**
 * Whether the connection a terminal's typing goes through is away and coming back by itself:
 * this window's to its terminal host, or this computer's to the one the terminal is on.
 */
export function useTerminalReconnecting(id: string): boolean {
  const hostId = terminalHost(id)
  const here = useTerminalsStore((s) => isHostReturning(s.connection))
  const there = useHostsStore((s) => {
    const connection = s.status?.hosts?.find((host) => host.id === hostId)?.connection
    if (connection?.state === 'connecting') return true
    return (
      connection?.state === 'offline' &&
      !connection.wslPaused &&
      !connection.sshPaused &&
      !connection.disconnected
    )
  })
  return hostId === null ? here : there
}
