import { create } from 'zustand'
import type { ZoomLevel } from '@shared/settings'

const SHOWN_MS = 1200
// Screen readers hear only the zoom that repeated presses settle on.
const SPOKEN_AFTER_MS = 500

interface ZoomHintStore {
  /** The zoom to show, in percent as Settings shows it; null while nothing is shown. */
  percent: number | null
  /** The percent screen readers are told. */
  spoken: number | null
}

export const useZoomHintStore = create<ZoomHintStore>()(() => ({ percent: null, spoken: null }))

let hideTimer: ReturnType<typeof setTimeout> | undefined
let speakTimer: ReturnType<typeof setTimeout> | undefined

/** Shows the zoom a key or the View menu chose; another one replaces it and starts its time again. */
export function showZoomHint(zoom: ZoomLevel): void {
  clearTimeout(hideTimer)
  clearTimeout(speakTimer)
  const percent = Math.round(zoom * 100)
  useZoomHintStore.setState({ percent })
  speakTimer = setTimeout(() => useZoomHintStore.setState({ spoken: percent }), SPOKEN_AFTER_MS)
  hideTimer = setTimeout(() => useZoomHintStore.setState({ percent: null, spoken: null }), SHOWN_MS)
}
