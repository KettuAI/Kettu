import type { ComponentData } from '@shared/theme-components/catalog'
import { known } from '@renderer/features/theme-components/data'

export type ArtifactData = ComponentData<'artifacts.card'>

const NOTHING = {
  did: '',
  facts: [],
  state: 'live',
  replies: 0,
  unseen: false,
  writing: false,
  open: false,
  choosing: false,
  chosen: false,
  off: false,
  buttons: [],
} satisfies Partial<ArtifactData>

/** What a template is told about an artifact; each place adds what it shows there. */
export const artifactData = (
  facts: Pick<ArtifactData, 'place' | 'title'> & {
    [K in keyof ArtifactData]?: ArtifactData[K] | null
  },
): ArtifactData => ({
  ...NOTHING,
  place: facts.place,
  title: facts.title,
  ...(known(facts) as Partial<ArtifactData>),
})
