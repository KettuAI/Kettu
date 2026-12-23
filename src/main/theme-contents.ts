// Whether the files of a theme a plugin brings changed. Every version of a plugin gets a folder of
// its own, so where the files are and when they were written says nothing; what is in them does.

import { createHash } from 'node:crypto'
import type { ThemePayload } from './themes'

export interface ThemeContents {
  digest: string
  /** How often the contents changed since Kettu first read them. */
  edits: number
}

function digestOf(payload: ThemePayload): string {
  const hash = createHash('sha256').update(payload.kind)
  if (payload.kind === 'file') return hash.update(payload.text).digest('hex')
  for (const { path, data } of payload.files) {
    hash.update(`\0${path}\0${data.byteLength}\0`).update(data)
  }
  return hash.digest('hex')
}

/** The contents as just read, one edit on from `known` when they are others. */
export function readContents(
  payload: ThemePayload,
  known: ThemeContents | undefined,
): ThemeContents {
  const digest = digestOf(payload)
  if (!known) return { digest, edits: 0 }
  return known.digest === digest ? known : { digest, edits: known.edits + 1 }
}
