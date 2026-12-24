import type { ChangedFile } from '@shared/git'

/** The order every list of uncommitted changes has: conflicts first, the rest as git lists them. */
export function conflictsFirst(files: readonly ChangedFile[]): ChangedFile[] {
  return files.toSorted((a, b) => +(b.status === 'conflicted') - +(a.status === 'conflicted'))
}
