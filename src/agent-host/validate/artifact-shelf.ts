import { ARTIFACT_ID } from '@shared/artifacts'
import {
  ARTIFACT_FOLDER_NAME_CHARS,
  artifactFolderName,
  isArtifactFolderId,
  MAX_ARTIFACT_FOLDERS,
  MAX_SHELF_CHANGES,
  type ArtifactShelfPatch,
} from '@shared/artifact-shelf'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { fields } from './fields'

function changes<T>(
  value: unknown,
  name: string,
  max: number,
  isKey: (key: string) => boolean,
  read: (value: unknown) => T,
): Record<string, T | null> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidParams(`patch.${name} must be an object`)
  }
  const entries = Object.entries(value)
  if (entries.length > max) throw invalidParams(`patch.${name} has more than ${max} changes`)
  return Object.fromEntries(
    entries.map(([key, entry]) => {
      if (!isKey(key)) throw invalidParams(`patch.${name} names something that is not one`)
      return [key, entry === null ? null : read(entry)]
    }),
  )
}

function rank(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidParams('A place must be a finite number')
  }
  return value
}

function folder(value: unknown): { name: string; rank: number } {
  const o = fields(value)
  const name = artifactFolderName(o.name)
  if (name === null) {
    throw invalidParams(t('validate.artifactFolderName', { max: ARTIFACT_FOLDER_NAME_CHARS }))
  }
  return { name, rank: rank(o.rank) }
}

function folderId(value: unknown): string {
  if (!isArtifactFolderId(value)) throw invalidParams('A folder needs a valid id')
  return value
}

const isArtifact = (key: string): boolean => ARTIFACT_ID.test(key)

/** Checks what a client wants to change about how the user keeps their artifacts. */
export function shelfPatch(value: unknown): ArtifactShelfPatch {
  const o = fields(value)
  return {
    ...(o.folders === undefined
      ? {}
      : {
          folders: changes(o.folders, 'folders', MAX_ARTIFACT_FOLDERS, isArtifactFolderId, folder),
        }),
    ...(o.members === undefined
      ? {}
      : { members: changes(o.members, 'members', MAX_SHELF_CHANGES, isArtifact, folderId) }),
    ...(o.pins === undefined
      ? {}
      : { pins: changes(o.pins, 'pins', MAX_SHELF_CHANGES, isArtifact, rank) }),
    ...(o.ranks === undefined
      ? {}
      : { ranks: changes(o.ranks, 'ranks', MAX_SHELF_CHANGES, isArtifact, rank) }),
  }
}
