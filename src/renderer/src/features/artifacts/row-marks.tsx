import type { ReactNode } from 'react'
import { Alert02Icon, Comment01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'

/**
 * Orange-ringed badge carrying a writing agent's own colored mark, shared by contents rows and
 * slide thumbnails across every artifact kind.
 */
export function WriterBadge({
  agentId,
  hostId,
  name,
  size = 10,
  className,
}: {
  agentId: AgentId
  hostId?: string | null
  name?: string | null
  size?: number
  className?: string
}) {
  const { t } = useTranslation('artifacts')
  const title = name ? t('presence.tabWriting', { agent: name }) : t('viewer.writing.row')
  return (
    <span
      className={className ? `k-who-badge ${className}` : 'k-who-badge'}
      role="img"
      aria-label={title}
      title={title}
    >
      <AgentMark agent={agentId} size={size} hostId={hostId} dot={null} />
    </span>
  )
}

/**
 * What stands at the end of a row of the contents, the same in every kind: who writes it or that it
 * cannot show, its open comments, whether it changed and what it holds. The list keeps
 * a column for each that any of its rows has, so they line up from row to row.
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
    <span className="k-marks">
      {writer ? (
        <span className="k-marks__writer">{writer}</span>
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
