// Where agents write each artifact now, as every host tells every window, so a card in a thread
// names the place without watching the artifact, which would count it as shown.

import { create } from 'zustand'
import type { ArtifactWritingPlace } from '@shared/artifacts'
import { artifactHost } from '@renderer/lib/host'

interface Heard {
  hostId: string | null
  writing: ArtifactWritingPlace
}

const useWritingStore = create<{ byId: Record<string, Heard> }>(() => ({ byId: {} }))

export function receiveWriting(
  hostId: string | null,
  id: string,
  writing: ArtifactWritingPlace | null,
): void {
  useWritingStore.setState(({ byId }) => {
    if (!writing && !byId[id]) return { byId }
    const next = { ...byId }
    if (writing) next[id] = { hostId, writing }
    else delete next[id]
    return { byId: next }
  })
}

/** Where agents write the artifact now, as its own host last said; null when none does. */
export function useWritingPlace(id: string): ArtifactWritingPlace | null {
  return useWritingStore((s) => {
    const heard = s.byId[id]
    return heard && heard.hostId === artifactHost(id) ? heard.writing : null
  })
}
