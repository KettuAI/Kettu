import type { WindowSideKind } from '@shared/window-content'
import { placeOf, shownSidePane, useViewStore } from '@renderer/stores/view'

export const WINDOW_KINDS_WITH_SIDE: ReadonlySet<string> = new Set(['session', 'new', 'bot'])

/** Tells main what the window shows, by kind only, at each switch, also to one of the same kind. */
export function reportWindowContent(): void {
  let last = ''
  const report = (): void => {
    const state = useViewStore.getState()
    const place = placeOf(state)
    const main = place.kind
    const side: WindowSideKind | null = WINDOW_KINDS_WITH_SIDE.has(main)
      ? (shownSidePane(state) ?? null)
      : null
    const key = `${JSON.stringify(place)}/${side}`
    if (key === last) return
    last = key
    window.kettu.app.reportContent?.(main, side)
  }
  useViewStore.subscribe(report)
  report()
}
