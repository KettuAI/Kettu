import type { ReactNode } from 'react'
import { Alert02Icon, Comment01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'

/**
 * What stands at the end of a row of the contents, the same in every kind: who writes it or that it
 * cannot show, its open comments, whether it changed and what it holds. Each has its own column, so
 * they line up from row to row, there or not.
 */
export function RowMarks({
  writer,
  fault = false,
  comments = 0,
  changed = null,
  count,
}: {
  /** The mark of the agent writing it. */
  writer?: ReactNode
  fault?: boolean
  comments?: number
  /** Which version changed it, in words; null when nothing is marked. */
  changed?: string | null
  /** How many it holds; left out by a list whose rows hold none. */
  count?: number | null
}) {
  const { t } = useTranslation('artifacts')
  return (
    <span className="k-marks" data-counted={count !== undefined || undefined}>
      {writer ? (
        <span className="k-marks__writer" title={t('viewer.writing.row')}>
          {writer}
        </span>
      ) : fault ? (
        <span className="k-vs-row-warn" title={t('viewer.frameFailed')}>
          <Icon icon={Alert02Icon} size={12} />
        </span>
      ) : null}
      {comments > 0 && (
        <span className="k-marks__cm">
          <Icon icon={Comment01Icon} size={12} />
          {comments}
        </span>
      )}
      {changed !== null && <span className="k-marks__dot" title={changed} />}
      {count != null && <span className="k-marks__n">{count}</span>}
    </span>
  )
}
