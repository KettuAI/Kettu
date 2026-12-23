// What changed between two versions, in the words every place that says it uses: the card's chip
// and the viewer's change pill read "4 frames changed", "2 files changed", "3 passages changed".

import type { ArtifactChanges } from '@shared/artifact-changes'
import { changeCount, type ChangeUnit } from '@shared/artifact-change-walk'
import { i18n } from '@renderer/lib/i18n'

export { changeCount, type ChangeUnit }

/** "4 frames changed". */
export function changesLabel(changes: ArtifactChanges): string {
  const { unit, count } = changeCount(changes)
  return i18n.t(`artifacts:changes.${unit}`, { count })
}

/** What changed, by name: the frames, the files, the slides, the sections or the nodes. */
export function changeNames(changes: ArtifactChanges): string[] {
  switch (changes.kind) {
    case 'frames':
      return changes.frames.map((f) => f.name)
    case 'files':
      return changes.paths
    case 'slides':
      return changes.slides.map(
        (s) => s.title ?? i18n.t('session:artifactEntry.changes.slide', { number: s.number }),
      )
    case 'sections':
      return changes.headings.map((h) => h ?? i18n.t('session:artifactEntry.changes.start'))
    case 'nodes':
      return changes.nodes.map((n) => n.name)
    case 'ranges':
      return changes.ranges.map((r) => `${r.sheet} ${r.range}`)
  }
}

/** "4 frames changed · Home, Search": the count, then the first names. */
export function changeLine(changes: ArtifactChanges): string {
  const shown = changeNames(changes).slice(0, 3).join(', ')
  return shown ? `${changesLabel(changes)} · ${shown}` : changesLabel(changes)
}
