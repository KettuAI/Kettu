import type { ReactNode } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { Icon } from '@renderer/components/affect/app-shell'

/** One source of models on an agent's page: a line with its switch at the end, which opens. */
export function AgentSourceRow({
  open,
  off,
  unavailable = false,
  mark,
  name,
  about,
  summary,
  end,
  onOpenChange,
  children,
}: {
  open: boolean
  off: boolean
  unavailable?: boolean
  mark: ReactNode
  name: string
  /** Beside the name, such as a tag. */
  about?: ReactNode
  summary?: string
  end: ReactNode
  onOpenChange: (open: boolean) => void
  children?: ReactNode
}) {
  return (
    <div
      className="kmp-arow"
      data-open={open ? '' : undefined}
      data-unavail={unavailable ? '' : undefined}
      data-off={off ? '' : undefined}
    >
      <div
        className="kmp-arow__main"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpenChange(!open)
          }
        }}
      >
        <span className="kmp-arow__chev" aria-hidden="true">
          <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </span>
        {mark}
        <b>{name}</b>
        {about}
        <span className="kmp-arow__models" title={summary}>
          {summary}
        </span>
        <span className="kmp-arow__end" onClick={(event) => event.stopPropagation()}>
          {end}
        </span>
      </div>
      {children}
    </div>
  )
}
