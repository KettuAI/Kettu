import { create } from 'zustand'

/** A composer's `+` menu asked the panel's artifact list to pick artifacts for its draft. */
export interface ArtifactPick {
  panel: string
  /** The composer's draft the picked artifacts are attached to. */
  draft: string
  /** The host the message goes to; only its artifacts can be attached. */
  hostId: string | null
}

export const useArtifactPickStore = create<{ pick: ArtifactPick | null }>()(() => ({
  pick: null,
}))

export function startArtifactPick(pick: ArtifactPick): void {
  useArtifactPickStore.setState({ pick })
}

export function endArtifactPick(): void {
  useArtifactPickStore.setState({ pick: null })
}
