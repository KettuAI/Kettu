import { useMemo } from 'react'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { useWindowHosts } from '@renderer/stores/window-host'

/** The hosts whose plugins show in the window: the one it is narrowed to, or each it reaches. */
export function useSlotHosts(): (string | null)[] {
  const others = useOtherHosts()
  const hosts = useWindowHosts()
  return useMemo(() => {
    if (hosts.length === 1) return hosts
    const away = new Set(others.filter((host) => isAway(host.connection)).map((host) => host.id))
    return hosts.filter((hostId) => hostId === null || !away.has(hostId))
  }, [hosts, others])
}
