// A workbook's version as the window lays it out: its sheets' names, read from the host and
// parsed by the format's own checks. Kept by version, since a version never changes; the cells
// themselves are drawn only in the page.

import { useEffect, useState } from 'react'
import type { CommentAnchor } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { parseWorkbook } from '@shared/artifact-sheet'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { host } from '@renderer/lib/host'

export interface WorkbookOutline {
  version: number
  sheets: string[]
  /** Which of them, from 0, are hidden. */
  hidden: number[]
}

const KEPT = 40
const read = new Map<string, Promise<WorkbookOutline | null>>()

function readWorkbook(id: string, version: number): Promise<WorkbookOutline | null> {
  const key = `${id}:${version}`
  let found = read.get(key)
  if (!found) {
    found = host('artifacts.file', { id, version, path: CONTENT_ENTRIES.sheet }).then(
      ({ bytes }) => {
        const parsed = parseWorkbook(new TextDecoder().decode(bytes))
        if (!('book' in parsed)) return null
        const { sheets } = parsed.book
        return {
          version,
          sheets: sheets.map((sheet) => sheet.name),
          hidden: sheets.flatMap((sheet, i) => (sheet.hidden ? [i] : [])),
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
 * The workbook of `version`, read once it is asked for: the last one read stays while the next
 * loads, so a new version changes nothing on screen until it is in; null when it cannot be read.
 */
export function useWorkbook(
  id: string,
  version: number | null,
): WorkbookOutline | null | undefined {
  const [book, setBook] = useState<WorkbookOutline | null | undefined>(undefined)
  useEffect(() => {
    if (version === null) return
    let live = true
    void readWorkbook(id, version).then((outline) => {
      if (live) setBook((was) => outline ?? was ?? null)
    })
    return () => {
      live = false
    }
  }, [id, version])
  return book
}

/** A range's anchor: its sheet by place and name, and the range as its text. */
export function rangeAnchor(
  version: number,
  sheet: number,
  name: string | null,
  range: string,
): CommentAnchor {
  return {
    version,
    path: ARTIFACT_ENTRY,
    page: { number: sheet + 1, name },
    offset: null,
    tag: 'cells',
    text: range,
    missing: false,
  }
}
