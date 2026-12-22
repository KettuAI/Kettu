import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { splitCompletedKeys } from '@shared/completed-selection'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  endCompletedSelection,
  invertCompletedRows,
  toggleAllCompletedRows,
  useCompletedSelection,
} from '@renderer/stores/completed-selection'
import { archivePickedWithUndo } from './archive-with-undo'

/** The checkbox a row starts with; the row itself is the control. Without one, its place stays. */
export function CompletedPickBox({ checkable, checked }: { checkable: boolean; checked: boolean }) {
  return (
    <span className="kettu-row-pick" aria-hidden>
      {checkable && <Checkbox checked={checked} tabIndex={-1} className="pointer-events-none" />}
    </span>
  )
}

/** Under the sidebar's list while Completed selects: the count, the ways to pick, and Archive. */
export function CompletedSelectionBar() {
  const active = useCompletedSelection((s) => s.active)
  return active ? <SelectionBar /> : null
}

function SelectionBar() {
  const { t } = useTranslation('sidebar')
  const picked = useCompletedSelection((s) => s.picked.length)
  const total = useCompletedSelection((s) => s.order.length)
  const [archiving, setArchiving] = useState(false)
  const archive = () => {
    const { sessionIds, taskIds } = splitCompletedKeys(useCompletedSelection.getState().picked)
    setArchiving(true)
    void archivePickedWithUndo(sessionIds, taskIds)
      .then((done) => {
        if (done) endCompletedSelection()
      })
      .finally(() => setArchiving(false))
  }
  return (
    <div
      role="toolbar"
      aria-label={t('activity.selectionBar')}
      data-activity-selection-bar=""
      className="kettu-activity-selection"
    >
      <div className="kettu-activity-selection__row">
        <span className="kettu-activity-selection__count" aria-live="polite">
          {t('activity.selected', { picked, total })}
        </span>
        <Button variant="ghost" size="xs" disabled={archiving} onClick={toggleAllCompletedRows}>
          {t(picked === total ? 'activity.selectNone' : 'activity.selectAll')}
        </Button>
        <Button variant="ghost" size="xs" disabled={archiving} onClick={invertCompletedRows}>
          {t('activity.invertSelection')}
        </Button>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="w-full"
        disabled={archiving || picked === 0}
        data-activity-archive-selected=""
        onClick={archive}
      >
        {t('activity.archiveSelected', { picked })}
      </Button>
    </div>
  )
}
