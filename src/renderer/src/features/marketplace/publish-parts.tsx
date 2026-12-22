// Parts the Publish sheet and the review page share: a card to pick, the pill that says a listing
// gets a new version, and what a failed check or request shows (a title, why, and the way on).

import type { ReactNode } from 'react'
import { Alert02Icon, Cancel01Icon, Clock01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { MarketProblem } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import type { CheckRow } from './publish-review-model'

export function Pill({ children }: { children: ReactNode }) {
  return <span className="pf-pill">{children}</span>
}

/** A card to click: a tile or an icon, a name and a line under it; picked, it is filled blue. */
export function PickCard({
  tile,
  name,
  line,
  pill,
  kind,
  on,
  busy,
  disabled,
  onClick,
}: {
  tile: ReactNode
  name: string
  line: string
  pill?: string | null
  kind?: 'item' | 'source'
  on?: boolean
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="pf-card"
      data-kind={kind}
      data-on={on || undefined}
      aria-pressed={on === undefined ? undefined : on}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="pf-card__tile">{tile}</span>
      <span className="pf-card__text">
        <span className="pf-card__name">
          <b>{name}</b>
          {pill && <Pill>{pill}</Pill>}
        </span>
        <small>{line}</small>
      </span>
    </button>
  )
}

/** The problems a check found, each with the file it is in. */
export function ProblemList({ problems }: { problems: MarketProblem[] }) {
  if (problems.length === 0) return null
  return (
    <ul className="pf-err__list" data-selectable="">
      {problems.map((problem, index) => (
        <li key={index}>
          {problem.path && <code>{problem.path}</code>}
          <span>{problem.text ?? problem.message}</span>
        </li>
      ))}
    </ul>
  )
}

/** Something went wrong: what it was, why, and the way on. */
export function FlowError({
  icon,
  title,
  message,
  problems,
  action,
}: {
  icon?: ReactNode
  title: string
  message: string
  problems?: MarketProblem[]
  action?: ReactNode
}) {
  return (
    <div className="pf-err" role="alert" data-icon={icon ? '' : undefined}>
      {icon && <span className="pf-err__ic">{icon}</span>}
      <div className="pf-err__body">
        <b>{title}</b>
        {message && <span data-selectable="">{message}</span>}
        {problems && <ProblemList problems={problems} />}
        {action && <div className="pf-err__acts">{action}</div>}
      </div>
    </div>
  )
}

/** A check's mark: passed, failed, something to know, or still to come. */
export function CheckIcon({ state }: { state: CheckRow['state'] }) {
  return (
    <span className="pf-chk__ic" data-state={state} aria-hidden="true">
      <Icon
        icon={
          state === 'ok'
            ? Tick02Icon
            : state === 'bad'
              ? Cancel01Icon
              : state === 'info'
                ? Alert02Icon
                : Clock01Icon
        }
        size={13}
      />
    </span>
  )
}
