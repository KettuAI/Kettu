import {
  GitCommitIcon,
  GitPullRequestIcon,
  PencilEdit02Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { CommitAction, CommitActionPlan } from '@shared/git-commit'

/** Icon representing each commit action, shared by the main button and menu items. */
export const COMMIT_ACTION_ICON: Record<CommitAction, IconSvgElement> = {
  commit: GitCommitIcon,
  push: Upload04Icon,
  pr: GitPullRequestIcon,
  amend: PencilEdit02Icon,
}

/** Label for a commit action in the menu (`open = false`) or on an opener button (`open = true`). */
export function commitActionLabel(
  action: CommitAction,
  prKind: CommitActionPlan['prKind'],
  t: TFunction<'git'>,
  open = false,
): string {
  const key = action === 'pr' ? prKind : action
  return t(open ? `commitAction.open.${key}` : `commitAction.label.${key}`)
}
