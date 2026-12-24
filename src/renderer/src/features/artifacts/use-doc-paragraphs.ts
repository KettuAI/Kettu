// A document version's paragraphs and embedded diagram references as the window reads them from
// the host once per version.

import { useEffect, useState } from 'react'
import { documentParagraphs, type DocumentParagraph } from '@shared/artifact-changes'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { uniqueMarkdownDiagramRefs, type DiagramRef } from '@shared/diagram-embed'
import { host } from '@renderer/lib/host'

const KEPT = 20
interface ReadDocMeta {
  paragraphs: DocumentParagraph[]
  diagrams: DiagramRef[]
}
const read = new Map<string, Promise<ReadDocMeta | null>>()

function readMeta(id: string, version: number): Promise<ReadDocMeta | null> {
  const key = `${id}:${version}`
  let found = read.get(key)
  if (!found) {
    found = host('artifacts.file', { id, version, path: CONTENT_ENTRIES.document }).then(
      ({ bytes }) => {
        const text = new TextDecoder().decode(bytes)
        return {
          paragraphs: documentParagraphs(text),
          diagrams: uniqueMarkdownDiagramRefs(text),
        }
      },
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
 * The paragraphs and embedded diagram references of `version`, with the version they are of:
 * undefined while they are read, null when they cannot be.
 */
export function useDocParagraphs(
  id: string,
  version: number,
): { version: number; paragraphs: DocumentParagraph[] | null; diagrams: DiagramRef[] } | undefined {
  const [state, setState] = useState<
    | {
        key: string
        version: number
        paragraphs: DocumentParagraph[] | null
        diagrams: DiagramRef[]
      }
    | undefined
  >(undefined)
  const key = `${id}:${version}`
  useEffect(() => {
    let live = true
    void readMeta(id, version).then((meta) => {
      if (live) {
        setState({
          key,
          version,
          paragraphs: meta?.paragraphs ?? null,
          diagrams: meta?.diagrams ?? [],
        })
      }
    })
    return () => {
      live = false
    }
  }, [id, version, key])
  return state?.key === key ? state : undefined
}
