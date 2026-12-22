import { useWindowBottomStore } from './window-bottom-slot'

const setSlot = (slot: HTMLElement | null): void => useWindowBottomStore.setState({ slot })

/** The row at the bottom of the window, there only while a theme puts something in it. */
export function WindowBottom() {
  const shown = useWindowBottomStore((s) => s.wanted > 0)
  return shown ? <div ref={setSlot} data-kettu-region="window-bottom" className="shrink-0" /> : null
}
