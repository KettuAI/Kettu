// A document version's paragraphs and embedded diagram references as the window reads them from
// the host once per version.

import { useEffect, useState } from 'react'
import { documentParagraphs, type DocumentParagraph } from '@shared/artifact-changes'
import { anchorBlocks, blockTag, blockWords } from '@shared/artifact-document-anchors'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { uniqueMarkdownDiagramRefs, type DiagramRef } from '@shared/diagram-embed'
import { host } from '@renderer/lib/host'

export interface DocumentAnchorBlock {
  from: number
  tag: string
  text: string
}

interface ParsedDocument {
  paragraphs: DocumentParagraph[]
  blocks: DocumentAnchorBlock[]
  diagrams: DiagramRef[]
}

const KEPT = 20
const read = new Map<string, Promise<ParsedDocument | null>>()

function readParagraphs(id: string, version: number): Promise<ParsedDocument | null> {
  const key = `${id}:${version}`
  let found = read.get(key)
  if (!found) {
    found = host('artifacts.file', { id, version, path: CONTENT_ENTRIES.document }).then(
      ({ bytes }) => {
        const markdown = new TextDecoder().decode(bytes)
        return {
          paragraphs: documentParagraphs(markdown),
          blocks: anchorBlocks(markdown).map((block) => {
            const source = markdown.slice(block.from, block.to)
            return { from: block.from, tag: blockTag(block.kind, source), text: blockWords(source) }
          }),
          diagrams: uniqueMarkdownDiagramRefs(markdown),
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
 * The paragraphs, real anchor blocks and embedded diagram references of `version`, with the version
 * they are of: undefined while they are read, null (no diagrams) when they cannot be.
 */
export function useDocParagraphs(
  id: string,
  version: number,
):
  | {
      version: number
      paragraphs: DocumentParagraph[] | null
      blocks: DocumentAnchorBlock[] | null
      diagrams: DiagramRef[]
    }
  | undefined {
  const [state, setState] = useState<
    | {
        key: string
        version: number
        paragraphs: DocumentParagraph[] | null
        blocks: DocumentAnchorBlock[] | null
        diagrams: DiagramRef[]
      }
    | undefined
  >(undefined)
  const key = `${id}:${version}`
  useEffect(() => {
    let live = true
    void readParagraphs(id, version).then((parsed) => {
      if (live) {
        setState({
          key,
          version,
          paragraphs: parsed?.paragraphs ?? null,
          blocks: parsed?.blocks ?? null,
          diagrams: parsed?.diagrams ?? [],
        })
      }
    })
    return () => {
      live = false
    }
  }, [id, version, key])
  return state?.key === key ? state : undefined
}
