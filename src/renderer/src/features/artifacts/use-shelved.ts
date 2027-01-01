// The artifacts of the window as the user keeps them, for the menus and lists beside the page.

import { useMemo } from 'react'
import { artifactHost } from '@renderer/lib/host'
import { useArtifactShelfStore } from '@renderer/stores/artifact-shelf'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useHostName, useShowsHost, useWindowHost } from '@renderer/stores/window-host'
import { shelve, type Shelved } from './shelf-model'

/** What `list` is kept in, on the hosts the window shows; one that is away only by itself. */
export function useShelved(given?: Parameters<typeof shelve>[0] | null): Shelved {
  const host = useWindowHost()
  const shows = useShowsHost()
  const byHost = useArtifactShelfStore((s) => s.byHost)
  const hostsRead = useArtifactsStore((s) => s.hostsRead)
  const all = useArtifactsStore((s) => s.list)
  const list = given === undefined ? all : given
  const only = host.kind === 'one' ? host.hostId : undefined
  return useMemo(() => {
    const hosts = only !== undefined ? [only] : [null, ...hostsRead].filter(shows)
    return shelve(list ?? [], byHost, hosts, artifactHost)
  }, [list, byHost, hostsRead, only, shows])
}

/** The host of an artifact that has to be updated before its artifacts can be kept; else null. */
export function useOlderHost(id: string): string | null {
  const older = useArtifactShelfStore((s) => s.older.includes(artifactHost(id) ?? ''))
  const hostName = useHostName()
  return older ? hostName(artifactHost(id)) : null
}

export function useIsPinned(id: string): boolean {
  return useArtifactShelfStore((s) => s.byHost[artifactHost(id) ?? '']?.pins[id] !== undefined)
}
