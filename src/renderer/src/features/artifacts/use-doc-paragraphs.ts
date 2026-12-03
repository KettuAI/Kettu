// A document version's paragraphs as the window finds and names them: where each lies in the
// Markdown, its section and its number there. Read from the host once per version, since a version
// never changes; the document itself is drawn only in the page.

import { useEffect, useState } from 'react'
import { documentParagraphs, type DocumentParagraph } from '@shared/artifact-changes'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { host } from '@renderer/lib/host'

const KEPT = 20
const read = new Map<string, Promise<DocumentParagraph[] | null>>()

function readParagraphs(id: string, version: number): Promise<DocumentParagraph[] | null> {
  const key = `${id}:${version}`
  let found = read.get(key)
  if (!found) {
    found = host('artifacts.file', { id, version, path: CONTENT_ENTRIES.document }).then(
      ({ bytes }) => documentParagraphs(new TextDecoder().decode(bytes)),
      () => {
        read.delete(key)
        return null
      },
    )
    read.set(key, found)
    if (read.size > KEPT) read.delete(read.keys().next().value!)
  }
  return found
}

/**
 * The paragraphs of `version`, with the version they are of: undefined while they are read, null
 * when they cannot be.
 */
export function useDocParagraphs(
  id: string,
  version: number,
): { version: number; paragraphs: DocumentParagraph[] | null } | undefined {
  const [state, setState] = useState<
    { key: string; version: number; paragraphs: DocumentParagraph[] | null } | undefined
  >(undefined)
  const key = `${id}:${version}`
  useEffect(() => {
    let live = true
    void readParagraphs(id, version).then((paragraphs) => {
      if (live) setState({ key, version, paragraphs })
    })
    return () => {
      live = false
    }
  }, [id, version, key])
  return state?.key === key ? state : undefined
}
