import { useEffect, useState } from 'react'
import type { DiffImages, FileDiff } from '@shared/git'
import { host } from '@renderer/lib/host'
import type { DiffTarget } from '@renderer/stores/files'

/**
 * Both sides of a changed picture while `result` is the change shown: 'loading' until they are
 * read, null where they cannot be shown, as on a computer whose Kettu cannot read them yet.
 */
export function useDiffImages(
  projectPath: string,
  { path, oldPath, ref, baseRef, repoPath, toWorkingTree }: DiffTarget,
  result: FileDiff | null,
  enabled: boolean,
): DiffImages | 'loading' | null {
  const [read, setRead] = useState<{ of: FileDiff; images: DiffImages | null } | null>(null)
  useEffect(() => {
    if (!enabled || !result) return
    let current = true
    host('git.diffImages', {
      projectPath: repoPath ?? projectPath,
      path,
      oldPath,
      ref,
      ...(baseRef ? { baseRef } : {}),
      ...(toWorkingTree ? { toWorkingTree: true } : {}),
    }).then(
      (images) => current && setRead({ of: result, images }),
      () => current && setRead({ of: result, images: null }),
    )
    return () => {
      current = false
    }
  }, [enabled, result, projectPath, repoPath, path, oldPath, ref, baseRef, toWorkingTree])
  if (!enabled) return null
  // The pictures read before stay until the file's new ones are here.
  return read ? read.images : 'loading'
}
