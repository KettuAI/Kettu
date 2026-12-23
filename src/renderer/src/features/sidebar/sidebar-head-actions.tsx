import { ToolbarItemButton, ToolbarMoreButton } from '@renderer/features/shell/toolbar-buttons'
import { useToolbarStore } from '@renderer/features/shell/toolbar-model'
import { useToolbarItems } from '@renderer/features/shell/window-actions'

/**
 * Right-group toolbar actions at the sidebar's right edge, preceded by the More button whenever
 * narrower widths fold optional buttons off the single toolbar row.
 */
export function SidebarHeadActions() {
  const folded = useToolbarStore((s) => s.folded)

  const { right } = useToolbarItems()
  const foldedSet = new Set(folded)
  const visibleRight = right.filter((item) => !foldedSet.has(item))

  return (
    <div className="kettu-side-head-actions">
      <ToolbarMoreButton folded={folded} />
      {visibleRight.map((item) => (
        <ToolbarItemButton key={item} item={item} side="right" />
      ))}
    </div>
  )
}
