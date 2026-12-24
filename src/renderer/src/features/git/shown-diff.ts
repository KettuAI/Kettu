import { diffId, type DiffTarget } from '@renderer/stores/files'
import { shownPanel, useViewStore } from '@renderer/stores/view'

/** Whether the side panel's document tab, shown or last shown, is this file's diff. */
export function useIsShownDiff(
  target: Pick<DiffTarget, 'path' | 'ref' | 'baseRef' | 'repoPath'>,
): boolean {
  const key = `diff:${diffId(target)}`
  return useViewStore((s) => {
    const panel = shownPanel(s)
    return panel !== null && s.sideDoc[panel] === key
  })
}
