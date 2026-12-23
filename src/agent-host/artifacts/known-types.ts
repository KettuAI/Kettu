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

/**
 * The types a caller knows: undefined for a window of this same app, which knows them all, and
 * null for a device that did not say.
 */
export type KnownTypes = readonly string[] | null | undefined

function knows(known: KnownTypes, type: string): boolean {
  return known === undefined || (known ?? FIRST_TYPES).includes(type)
}

/** The type as the caller is given it, null when it has no viewer for it. */
export function typeFor<T extends ArtifactTypeName | ArtifactTypeInfo>(
  type: T | null | undefined,
  known: KnownTypes,
): T | null {
  if (!type) return null
  return knows(known, typeof type === 'string' ? type : type.name) ? type : null
}

/** The changes as the caller can count and walk them. */
export function changesFor(
  changes: ArtifactChanges | null,
  known: KnownTypes,
): ArtifactChanges | null {
  return changes?.kind === 'nodes' && !knows(known, 'diagram')
    ? { kind: 'files', paths: [CONTENT_ENTRIES.diagram] }
    : changes
}
