import { createContext, useContext } from 'react'
import { hasCaptionButtons } from '@renderer/lib/platform'
import { useViewStore } from '@renderer/stores/view'
import { useNarrowWindow } from './narrow'

/**
 * Whether the main area's top left corner holds the corner's controls: with the sidebar hidden, or
 * in a narrow window, whose sidebar is a drawer. A head there starts after them.
 */
export function useCornered(): boolean {
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const narrow = useNarrowWindow()
  return collapsed || narrow
}

/** Whether what it holds reaches the title row's right end; a sheet beside another does not. */
export const RowEndContext = createContext(true)

/** Whether a head here ends under the window's own buttons, which Windows and Linux draw there. */
export function useCaptioned(): boolean {
  const end = useContext(RowEndContext)
  return end && hasCaptionButtons
}
