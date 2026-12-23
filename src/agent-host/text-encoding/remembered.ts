// Reading and choosing a file's encoding against the choices kept for it.

import type { DeviceFileContent, FileContent } from '@shared/files'
import type { TextEncoding } from '@shared/text-encoding'
import { NO_CHOICE, type EncodingChoice } from './decode'
import type { FileEncodingStore } from './store'

/** The project and the name in it a file's choice is kept under. */
export type EncodingPlace = [project: string, file: string]

type Read<T> = (choiceOf: (file: string) => Promise<EncodingChoice>) => Promise<T>

/** Reads a file by its kept choice, which is forgotten once a byte order mark says otherwise. */
export async function readRemembered<T extends FileContent | DeviceFileContent>(
  store: FileEncodingStore,
  placeOf: (file: string) => Promise<EncodingPlace>,
  read: Read<T>,
): Promise<T> {
  const kept: { place: EncodingPlace; encoding: TextEncoding }[] = []
  const content = await read(async (file) => {
    if (await store.isEmpty()) return NO_CHOICE
    const place = await placeOf(file)
    const choice = await store.get(...place)
    if (choice.file !== null) kept.push({ place, encoding: choice.file })
    return choice
  })
  // Only a mark leaves a choice unused without passing it over.
  if (
    content.kind === 'text' &&
    content.encoding?.chosen === null &&
    !content.encoding.passedOver
  ) {
    for (const { place, encoding } of kept) await store.forget(...place, encoding)
  }
  return content
}

/**
 * Whether choosing `encoding` insists on it: the file reads badly in it as it is now, or cannot be
 * read to tell. A choice that fits now may be passed over once the file has changed.
 */
export async function isInsisted(
  encoding: TextEncoding | null,
  read: Read<FileContent | DeviceFileContent>,
): Promise<boolean> {
  if (encoding === null) return false
  const content = await read(async () => ({ file: encoding, project: null })).catch(() => null)
  return content?.kind !== 'text' || content.encoding?.passedOver !== undefined
}
