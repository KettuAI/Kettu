// What a paired device is told of an artifact whose type came after its app. Such an app would look
// up a viewer it has not and fail, so it is given a plain page, which opens the type's own viewer
// page from this host, and changes as plain files.

import type { ArtifactChanges } from '@shared/artifact-changes'
import {
  CONTENT_ENTRIES,
  type ArtifactTypeInfo,
  type ArtifactTypeName,
} from '@shared/artifact-types'

/** The types every app that names none knows. */
const FIRST_TYPES: readonly string[] = ['document', 'slides', 'sheet']

/** Whether the caller has a viewer for `type`: a window of this same app, which is no device, has. */
function knows(device: unknown, known: readonly string[] | undefined, type: string): boolean {
  return !device || (known ?? FIRST_TYPES).includes(type)
}

/** What has a type as the caller is given it: with none when the caller has no viewer for it. */
export function forCaller<T extends { type?: ArtifactTypeName | ArtifactTypeInfo | null }>(
  typed: T,
  device: unknown,
  known: readonly string[] | undefined,
): T {
  const { type } = typed
  if (!type || knows(device, known, typeof type === 'string' ? type : type.name)) return typed
  return { ...typed, type: null }
}

/** The changes as the caller can count and walk them. */
export function changesFor(
  changes: ArtifactChanges | null,
  device: unknown,
  known: readonly string[] | undefined,
): ArtifactChanges | null {
  return changes?.kind === 'nodes' && !knows(device, known, 'diagram')
    ? { kind: 'files', paths: [CONTENT_ENTRIES.diagram] }
    : changes
}
