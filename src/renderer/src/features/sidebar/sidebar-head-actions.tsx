import { ToolbarItemButton, ToolbarMoreButton } from '@renderer/features/shell/toolbar-buttons'
import { useToolbarStore, visibleToolbarItems } from '@renderer/features/shell/toolbar-model'
import { useSettingsStore } from '@renderer/stores/settings'

/**
 * Right-group toolbar actions at the sidebar's right edge, preceded by the More button whenever
 * narrower widths fold optional buttons off the single toolbar row.
 */
export function SidebarHeadActions() {
  const toolbarLeft = useSettingsStore((s) => s.settings.appearance.toolbarLeft)
  const toolbarRight = useSettingsStore((s) => s.settings.appearance.toolbarRight)
  const toolbarHidden = useSettingsStore((s) => s.settings.appearance.toolbarHidden)
  const folded = useToolbarStore((s) => s.folded)

  const { right } = visibleToolbarItems({ toolbarLeft, toolbarRight, toolbarHidden })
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
