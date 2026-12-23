import { useMemo } from 'react'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { useWindowHosts } from '@renderer/stores/window-host'

/** The hosts whose plugins show in the window: the one it is narrowed to, or each it reaches. */
export function useSlotHosts(): readonly (string | null)[] {
  return useReachedHosts(useWindowHosts())
}

/** The one host given, or those of several that can be asked. */
export function useReachedHosts(hosts: readonly (string | null)[]): readonly (string | null)[] {
  const others = useOtherHosts()
  return useMemo(() => {
    if (hosts.length === 1) return hosts
    const away = new Set(others.filter((host) => isAway(host.connection)).map((host) => host.id))
    return hosts.filter((hostId) => hostId === null || !away.has(hostId))
  }, [hosts, others])
}
