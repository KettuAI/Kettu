import { create } from 'zustand'
import { STATUS_ROWS_SHOWN, type StatusSection } from './status-model'

// How many rows of a long section the status list mounts, for this run of the window only.

interface StatusRowsState {
  shown: Partial<Record<StatusSection, number>>
}

const useStatusRowsStore = create<StatusRowsState>(() => ({ shown: {} }))

/** How many of `section`'s rows the list mounts. */
export function useStatusRowLimit(section: StatusSection): number {
  return useStatusRowsStore((s) => s.shown[section] ?? STATUS_ROWS_SHOWN)
}

export function statusRowLimit(section: StatusSection): number {
  return useStatusRowsStore.getState().shown[section] ?? STATUS_ROWS_SHOWN
}

/** "Show N more": the next batch, so a long section never mounts hundreds of rows at once. */
export function showMoreStatusRows(section: StatusSection): void {
  useStatusRowsStore.setState((s) => ({
    shown: { ...s.shown, [section]: (s.shown[section] ?? STATUS_ROWS_SHOWN) + STATUS_ROWS_SHOWN },
  }))
}

/** "Show less": back to the first batch. */
export function showFewerStatusRows(section: StatusSection): void {
  useStatusRowsStore.setState((s) => {
    const shown = { ...s.shown }
    delete shown[section]
    return { shown }
  })
}
