// The writes Kettu makes to a typed artifact itself: the user's edits in its viewer, and the move
// of its content to a newer format when it is opened.

import { isImagePath } from '@shared/artifact-document'
import { INLINE_FILE_BYTES, VERSION_BYTES } from '@shared/artifact-files'
import { compareDecks, compareDocuments } from '@shared/artifact-changes'
import type { ArtifactPiece } from '@shared/artifacts'
import { parseDeck } from '@shared/artifact-slides'
import { compareDiagrams } from '@shared/diagram/changes'
import { CONTENT_ENTRIES, type ArtifactTypeName } from '@shared/artifact-types'
import type { LogFn } from '../../storage'
import { t } from '../../i18n'
import type { FileChange } from '../model'
import { ArtifactError, type ArtifactStore } from '../store'
import type { ArtifactTypes } from './registry'

/** Why a viewer's write was refused, with the runtime's code for it. */
export class ContentWriteError extends Error {
  constructor(
    readonly code: 'invalid' | 'too_large' | 'unsupported',
    message: string,
  ) {
    super(message)
    this.name = 'ContentWriteError'
  }
}

function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The most pictures one of the user's writes adds. */
export const CONTENT_WRITE_FILES = 8

/**
 * The user's new content text, as a new version from `baseVersion`, which must be the latest; the
 * pictures stay as they are, and `files` adds new ones under images/, as a picture the user put on
 * a slide. Checked against the version's format, which it keeps.
 */
export async function writeContent(
  store: ArtifactStore,
  types: ArtifactTypes,
  input: {
    id: string
    baseVersion: number
    text: string
    /** The user's window that saves. */
    client?: string
    files?: readonly { path: string; data: Uint8Array }[]
  },
): Promise<{ version: number }> {
  const base = await store.get(input.id)
  const type = base.type
  if (!type) throw new ContentWriteError('unsupported', `${input.id} is not made from a type`)
  if (base.artifact.deletedAt !== null) {
    throw new ArtifactError('deleted', `${input.id} is in Recently deleted`, {
      version: base.artifact.head,
      deleted: true,
    })
  }
  const entry = CONTENT_ENTRIES[type.name]
  const bytes = Buffer.from(input.text, 'utf8')
  if (bytes.length > INLINE_FILE_BYTES) {
    throw new ContentWriteError('too_large', `${entry} may be at most 5 MiB`)
  }
  const added = input.files ?? []
  if (added.length > CONTENT_WRITE_FILES) {
    throw new ContentWriteError('invalid', `A write adds at most ${CONTENT_WRITE_FILES} pictures`)
  }
  const existing = new Set(base.files.map((file) => file.path))
  const seen = new Set<string>()
  for (const file of added) {
    // Only new pictures: a write never replaces a file a version already holds.
    if (!isImagePath(file.path) || existing.has(file.path) || seen.has(file.path)) {
      throw new ContentWriteError('invalid', `${file.path} is not a new picture under images/`)
    }
    if (file.data.length > INLINE_FILE_BYTES) {
      throw new ContentWriteError('too_large', `${file.path} may be at most 5 MiB`)
    }
    seen.add(file.path)
  }
  const total =
    base.files.reduce((sum, file) => sum + (file.path === entry ? 0 : file.size), 0) +
    bytes.length +
    added.reduce((sum, file) => sum + file.data.length, 0)
  if (total > VERSION_BYTES)
    throw new ContentWriteError('too_large', 'The version would be too large')
  types.check(type, {
    paths: new Set([...existing, entry, ...seen]),
    entry: input.text,
    changed: new Map<string, Uint8Array>([
      [entry, bytes],
      ...added.map((file) => [file.path, file.data] as const),
    ]),
  })
  if (store.held(input.id).length > 0) {
    const file = base.files.find((f) => f.path === entry)
    const before = file ? (await store.bytes(base, file)).toString('utf8') : ''
    store.refuseHeld(input.id, base.artifact.head, touches(type.name, before, input.text))
  }
  return store.write({
    id: input.id,
    baseVersion: input.baseVersion,
    changes: [
      { path: entry, data: bytes },
      ...added.map((file) => ({ path: file.path, data: file.data })),
    ],
    pages: 1,
    author: null,
    note: null,
    type,
    client: input.client,
  })
}

/** Whether an edit from `before` to `after` changes a held section, slide, node or workbook. */
function touches(
  type: ArtifactTypeName,
  before: string,
  after: string,
): (piece: ArtifactPiece) => boolean {
  if (type === 'document') {
    const slugs = new Set(compareDocuments(before, after).sections.map((s) => s.slug ?? ''))
    return (piece) => piece.kind === 'section' && slugs.has(piece.slug)
  }
  // An agent's write holds a workbook whole.
  if (type === 'sheet') return () => true
  if (type === 'diagram') {
    const nodes = compareDiagrams(before, after)
    return (piece) =>
      piece.kind === 'node' &&
      (!nodes || nodes.some((node) => node.page === piece.page && node.id === piece.id))
  }
  const changed = compareDecks(before, after)
  if (!changed) return (piece) => piece.kind === 'slide'
  const numbers = new Set(changed.map((s) => s.number))
  const old = parseDeck(before)
  const now = parseDeck(after)
  // Slides removed from the end are changed too, though the later version has no number for them.
  if ('deck' in old && 'deck' in now) {
    for (let n = now.deck.slides.length + 1; n <= old.deck.slides.length; n++) numbers.add(n)
  }
  return (piece) => piece.kind === 'slide' && numbers.has(piece.number)
}

/**
 * Moves the latest version's content to its type's current format as a new version, when it is
 * in an older one; the new version is the user's. Returns it, or null when there was nothing to
 * move or it could not be moved, which leaves the old version shown by its own format's viewer.
 */
export async function upgradeContent(
  store: ArtifactStore,
  types: ArtifactTypes,
  id: string,
  log: LogFn,
): Promise<number | null> {
  const found = await store.get(id)
  const type = found.type
  if (!type || found.artifact.deletedAt !== null) return null
  const current = types.current(type.name)
  if (type.format >= current) return null
  try {
    const before = new Map<string, Uint8Array>()
    for (const file of found.files) before.set(file.path, await store.bytes(found, file))
    const moved = types.migrate(type, before)
    const changes: FileChange[] = []
    for (const [path, bytes] of moved.files) {
      const was = before.get(path)
      if (!was || Buffer.compare(Buffer.from(was), Buffer.from(bytes)) !== 0) {
        changes.push({ path, data: bytes })
      }
    }
    for (const path of before.keys()) if (!moved.files.has(path)) changes.push({ path, data: null })
    const entry = moved.files.get(CONTENT_ENTRIES[type.name])
    types.check(
      { name: type.name, format: moved.format },
      {
        paths: new Set(moved.files.keys()),
        entry: entry ? utf8(entry) : null,
        changed: new Map(changes.flatMap((c) => (c.data ? [[c.path, c.data] as const] : []))),
      },
    )
    const { version } = await store.write({
      id,
      baseVersion: found.artifact.head,
      changes,
      pages: 1,
      author: null,
      note: t('artifacts.formatUpgraded', { format: moved.format }),
      type: { name: type.name, format: moved.format },
    })
    log('info', `Moved ${id} to ${type.name} format ${moved.format} as version ${version}`)
    return version
  } catch (error) {
    // Another write may have come first; the next open tries again.
    log('warn', `${id} stays in ${type.name} format ${type.format}: ${(error as Error).message}`)
    return null
  }
}
