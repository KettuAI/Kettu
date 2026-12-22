import { useState } from 'react'

interface State {
  list: string
  key: string | null
  /** The arrows or the pointer put it there, rather than the list opening on it. */
  moved: boolean
  /** Rows still being looked for may come before it. */
  provisional: boolean
  /** The highlighted row left the list, and no Enter came since. */
  lost: boolean
}

interface Rows {
  /** Names the list; another query, folder or scope is another list, which starts afresh. */
  list: string
  /** What each row is, whatever its place; null for a row that cannot be highlighted. */
  keys: readonly (string | null)[]
  /** The row a list starts on, by default its first. */
  start?: number
  /**
   * Whether the row at an index may have to give way to better ones still being looked for. Until
   * the user moves the highlight, it then stays on the row the list starts on.
   */
  provisional?: (index: number) => boolean
}

function follow(state: State, { list, keys, start, provisional }: Rows): State {
  const first = keys.find((key) => key !== null) ?? null
  const opening = (start === undefined ? null : keys[start]) ?? first
  let { key, moved, lost } = state
  if (state.list !== list) {
    key = opening
    moved = false
    lost = false
  } else if (key === null || (!moved && state.provisional)) {
    key = opening
  } else if (!keys.includes(key)) {
    key = first
    moved = false
    lost = true
  }
  const waits = key !== null && !moved && (provisional?.(keys.indexOf(key)) ?? false)
  return state.list === list &&
    state.key === key &&
    state.moved === moved &&
    state.provisional === waits &&
    state.lost === lost
    ? state
    : { list, key, moved, provisional: waits, lost }
}

/**
 * The highlighted row of a list that can change while it shows. The highlight stays on its row when
 * the rows are sorted again, so Enter chooses the row the user sees highlighted. When that row
 * leaves, the first one is highlighted and `takeLost` tells the next Enter to choose nothing, since
 * it may have been meant for the row that left.
 */
export function useLiveHighlight(rows: Rows) {
  const [stored, setState] = useState<State>({
    list: '',
    key: null,
    moved: false,
    provisional: false,
    lost: false,
  })
  const state = follow(stored, rows)
  if (state !== stored) setState(state)
  return {
    /** The highlighted row's index, -1 without one. */
    active: state.key === null ? -1 : rows.keys.indexOf(state.key),
    highlight: (index: number): void => {
      const key = rows.keys[index] ?? null
      if (key === null || (key === state.key && state.moved && !state.lost)) return
      setState({ ...state, key, moved: true, provisional: false, lost: false })
    },
    /** For a key that chooses: true when it must choose nothing, once for a row that left. */
    takeLost: (): boolean => {
      if (state.lost) setState({ ...state, lost: false })
      return state.lost
    },
  }
}
