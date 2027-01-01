import { useEffect } from 'react'
import { showOpenDiff, useFilesStore, watchFiles, type DiffTarget } from '@renderer/stores/files'

/**
 * Keeps a change up to date that no tab of a side panel has open: what the panels have is read again
 * after each change on disk, and this one only here.
 */
export function useFreshChange(projectPath: string, target: DiffTarget | null): void {
  const root = target?.repoPath ?? projectPath
  const changed = useFilesStore((s) => s.refreshTick[root] ?? 0)
  const fixed = target === null || (target.ref !== null && !target.toWorkingTree)
  useEffect(() => (fixed ? undefined : watchFiles(root)), [fixed, root])
  useEffect(() => {
    if (changed > 0 && target && !fixed) showOpenDiff(projectPath, target)
    // Read again after a change on disk; the view itself reads another target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changed])
}
