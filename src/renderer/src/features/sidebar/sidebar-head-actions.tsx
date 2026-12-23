import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { ToolbarItemButton, ToolbarMoreButton } from '@renderer/features/shell/toolbar-buttons'
import { useToolbarStore } from '@renderer/features/shell/toolbar-model'
import { useToolbarItems } from '@renderer/features/shell/window-actions'

/**
 * Right-group toolbar actions at the sidebar's right edge, preceded by the More button whenever
 * narrower widths fold optional buttons off the single toolbar row. They are in the window's
 * corner and close up to its left group while the sidebar is collapsed; a narrow window has them in
 * its drawer.
 */
export function SidebarHeadActions({ place }: { place: 'corner' | 'drawer' }) {
  const here = useNarrowWindow() === (place === 'drawer')
  return <div className="kettu-side-head-actions">{here && <Actions />}</div>
}

function Actions() {
  const folded = useToolbarStore((s) => s.folded)
  const { right } = useToolbarItems()
  const foldedSet = new Set(folded)
  const visibleRight = right.filter((item) => !foldedSet.has(item))

  return (
    <>
      <ToolbarMoreButton folded={folded} />
      {visibleRight.map((item) => (
        <ToolbarItemButton key={item} item={item} side="right" />
      ))}
    </>
  )
}
