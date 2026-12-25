// Parts the pages and dialogs of publishing share: what a check found, and the mark of a check.

import {
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import type { MarketProblem } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import type { CheckState } from './publish-review-model'

/** The problems a check found, each with the file it is in. */
export function ProblemList({ problems }: { problems: readonly MarketProblem[] }) {
  if (problems.length === 0) return null
  return (
    <ul className="mkt-problems" data-selectable="">
      {problems.map((problem, index) => (
        <li key={index}>
          {problem.path && <code>{problem.path}</code>}
          <span>{problem.text ?? problem.message}</span>
        </li>
      ))}
    </ul>
  )
}

const CHECK_ICON = {
  ok: CheckmarkCircle02Icon,
  bad: CancelCircleIcon,
  info: InformationCircleIcon,
  wait: Clock01Icon,
} as const

/** A check's mark: passed, failed, something to know, or still to come. */
export function CheckMark({ state }: { state: CheckState }) {
  return (
    <span className="mkt-okc" data-state={state} aria-hidden>
      <Icon icon={CHECK_ICON[state]} size={17} />
    </span>
  )
}
