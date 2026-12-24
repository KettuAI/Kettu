import type { TFunction } from 'i18next'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import type { DockTool } from './viewer-dock'

/** A piece an agent's version changed, compared in place with the version before. */
export interface CompareSwitch {
  /** The version before the agent's, and the agent's. */
  from: number
  to: number
  /** The version before shows. */
  showingBefore: boolean
  onChange: (before: boolean) => void
}

/** "v18 | v19" among the tools: the piece as it was before the agent's version, or after it. */
export function compareTool(compare: CompareSwitch, t: TFunction<'artifacts'>): DockTool {
  const before = t('viewer.version', { version: compare.from })
  const after = t('viewer.version', { version: compare.to })
  return {
    id: 'compare',
    group: 'compare',
    node: (
      <SegmentedControl<'before' | 'after'>
        aria-label={t('compare.label')}
        variant="tray"
        size="sm"
        className="k-vt-compare"
        value={compare.showingBefore ? 'before' : 'after'}
        onChange={(side) => compare.onChange(side === 'before')}
        options={[
          { value: 'before', label: before },
          { value: 'after', label: after },
        ]}
      />
    ),
    more: [
      { label: before, checked: compare.showingBefore, onSelect: () => compare.onChange(true) },
      { label: after, checked: !compare.showingBefore, onSelect: () => compare.onChange(false) },
    ],
  }
}
