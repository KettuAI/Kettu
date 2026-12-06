// What the Files pane's right explorer rail keeps per side panel while another pane takes its
// place.

import { BoundedMap } from '@renderer/lib/bounded-map'

export type RailScope = 'all' | 'turn'
export type SearchMode = 'file' | 'content'

export interface Column {
  scope: RailScope
  searchMode: SearchMode
  query: string
  searching: boolean
  /** Explicit user preference for the right file list rail; null defaults to open only when empty. */
  railOpen: boolean | null
  expanded: ReadonlySet<string>
  /** The open file the tree last opened its folders for. */
  revealed: string | undefined
  /** The tree's chosen rows, and the one a Shift click reaches from. */
  selected: ReadonlySet<string>
  anchor: string | null
  scroll: number
}

const columns = new BoundedMap<string, Column>(100)
export const NO_PATHS: ReadonlySet<string> = new Set()

export function columnOf(key: string): Column {
  return (
    columns.get(key) ?? {
      scope: 'all',
      searchMode: 'file',
      query: '',
      searching: false,
      railOpen: null,
      expanded: NO_PATHS,
      revealed: undefined,
      selected: NO_PATHS,
      anchor: null,
      scroll: 0,
    }
  )
}

export function saveColumn(key: string, change: Partial<Column>): void {
  columns.set(key, { ...columnOf(key), ...change })
}
