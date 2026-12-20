import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  createFrameParamsController,
  createFrameParamsLoader,
  type FrameParamsPage,
} from '@shared/artifact-frame-params'
import type { PageParam } from '@shared/artifact-params'
import { host } from '@renderer/lib/host'

const EMPTY: ReadonlyMap<string, PageParam[]> = new Map()

/** Each version's files are fixed, so what one declares is read once across canvas editors. */
const loader = createFrameParamsLoader({
  readFile: (input) => host('artifacts.file', input),
})

/**
 * The parameters the frames declare, by frame id; a frame that declares none is left out.
 * Preloads a bounded prefix of the canvas while prioritizing and loading `priorityId` on demand
 * so frames beyond the preload cap still expose their `data-kettu-params` in Tweak.
 */
export function useFrameParams(
  artifactId: string,
  version: number | null,
  pages: readonly FrameParamsPage[],
  priorityId: string | null = null,
): ReadonlyMap<string, PageParam[]> {
  const [controller] = useState(() => createFrameParamsController({ loader }))
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  const pagesKey = useMemo(() => pages.map((p) => `${p.id}\0${p.file}`).join('\n'), [pages])

  useEffect(() => {
    controller.update({ artifactId, version, pages, priorityId })
    // `pagesKey` tracks every frame's id and file path; layout-only updates do not re-run loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, artifactId, version, pagesKey, priorityId])

  useEffect(() => () => controller.dispose(), [controller])

  // A new version keeps showing what the last one declared until its files are read, so the
  // Tweaks panel does not empty and lose its state after each save.
  return snapshot.artifactId === artifactId ? snapshot.params : EMPTY
}
