import {
  ArrowLeftRightIcon,
  Copy01Icon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  LinkSquare02Icon,
  Tag01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, GitStatus } from '@shared/git'
import type { HistoryScope } from '@shared/git-history-graph'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { formatShortcut } from '@renderer/lib/platform'
import type { GitOperationKind } from '@renderer/stores/git'
import { resolveCommitActionAvailability } from './commit-menu-model'

/**
 * Menu items for one or more selected History commits (shared identically by the row's context
 * menu and More button). When multiple commits are selected, batch actions speak of the count
 * and single-commit-only actions stay visible in gray.
 */
export function CommitContextMenuItems({
  commits,
  status,
  scope,
  headAncestors,
  running,
  onOpenDiff,
  onCompareFirstAndLast,
  onCompareWorkingTree,
  onCreateBranch,
  onCreateTag,
  onCherryPick,
  onRevert,
  onCopyIds,
}: {
  /** Selected commits in display/topological order (1 or more). */
  commits: readonly BranchGraphCommit[]
  status: GitStatus
  scope: HistoryScope
  headAncestors: ReadonlySet<string> | null
  running: GitOperationKind | null
  onOpenDiff: (commit: BranchGraphCommit) => void
  onCompareFirstAndLast: (commits: readonly BranchGraphCommit[]) => void
  onCompareWorkingTree: (commit: BranchGraphCommit) => void
  onCreateBranch: (commit: BranchGraphCommit) => void
  onCreateTag: (commit: BranchGraphCommit) => void
  onCherryPick: (commits: readonly BranchGraphCommit[]) => void
  onRevert: (commits: readonly BranchGraphCommit[]) => void
  onCopyIds: (commits: readonly BranchGraphCommit[]) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const primary = commits[0]
  const availability = resolveCommitActionAvailability(commits, status, {
    scope,
    headAncestors,
    running,
  })
  if (!primary) return null

  const { count, isMulti } = availability
  const currentBranch = !status.head.detached ? status.head.branch : null
  const singleOnlyTip = t('pane.history.menu.actionReason.singleOnly')

  const cherryPickLabel = isMulti
    ? currentBranch
      ? t('pane.history.menu.cherryPickManyOnto', { count, branch: currentBranch })
      : t('pane.history.menu.cherryPickMany', { count })
    : currentBranch
      ? t('pane.history.menu.cherryPickOnto', { branch: currentBranch })
      : t('pane.history.menu.cherryPick')

  const revertLabel = isMulti
    ? t('pane.history.menu.revertMany', { count })
    : t('pane.history.menu.revertCommit')

  const copyLabel = isMulti
    ? t('pane.history.menu.copyIds', { count })
    : t('pane.history.menu.copyId')

  const cherryPickReason = availability.cherryPick.reason
    ? t(`pane.history.menu.cherryPickReason.${availability.cherryPick.reason}`)
    : null
  const revertReason = availability.revert.reason
    ? t(`pane.history.menu.revertReason.${availability.revert.reason}`)
    : null
  const branchReason =
    availability.createBranch.reason && availability.createBranch.reason !== 'singleOnly'
      ? t(`pane.history.menu.actionReason.${availability.createBranch.reason}`)
      : null
  const branchTitle =
    availability.createBranch.reason === 'singleOnly' ? singleOnlyTip : (branchReason ?? undefined)
  const tagTitle =
    availability.createTag.reason === 'singleOnly'
      ? singleOnlyTip
      : availability.createTag.reason
        ? t(`pane.history.menu.actionReason.${availability.createTag.reason}`)
        : undefined

  return (
    <>
      <DropdownMenuItem
        data-commit-action={isMulti ? 'compare-range' : 'open-diff'}
        onClick={() => (isMulti ? onCompareFirstAndLast(commits) : onOpenDiff(primary))}
      >
        <Glyph icon={GitCompareIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">
          {isMulti ? t('pane.history.menu.compareFirstAndLast') : t('pane.changes.openDiff')}
        </span>
        <DropdownMenuShortcut>↩</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!availability.compareWorkingTree.enabled}
        title={!availability.compareWorkingTree.enabled ? singleOnlyTip : undefined}
        onClick={() => onCompareWorkingTree(primary)}
      >
        <Glyph icon={ArrowLeftRightIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.history.menu.compareWorkingTree')}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={!availability.createBranch.enabled}
        title={branchTitle}
        data-multiline={branchReason ? '' : undefined}
        onClick={() => onCreateBranch(primary)}
      >
        <Glyph icon={GitBranchIcon} size={14} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t('pane.history.menu.newBranchFromHere')}</span>
          {branchReason && (
            <span className="truncate text-caption text-secondary">{branchReason}</span>
          )}
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!availability.createTag.enabled}
        title={tagTitle}
        onClick={() => onCreateTag(primary)}
      >
        <Glyph icon={Tag01Icon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.history.menu.tag')}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={!availability.cherryPick.enabled}
        title={cherryPickReason ?? undefined}
        data-commit-action="cherry-pick"
        data-multiline={cherryPickReason ? '' : undefined}
        onClick={() => onCherryPick(commits)}
      >
        <Glyph
          icon={GitCommitIcon}
          size={14}
          className={cherryPickReason ? 'mt-0.5 self-start' : undefined}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{cherryPickLabel}</span>
          {cherryPickReason && (
            <span className="truncate text-caption text-secondary">{cherryPickReason}</span>
          )}
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!availability.revert.enabled}
        title={revertReason ?? undefined}
        data-commit-action="revert"
        data-multiline={revertReason ? '' : undefined}
        onClick={() => onRevert(commits)}
      >
        <Glyph
          icon={Undo02Icon}
          size={14}
          className={revertReason ? 'mt-0.5 self-start' : undefined}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{revertLabel}</span>
          {revertReason && (
            <span className="truncate text-caption text-secondary">{revertReason}</span>
          )}
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem data-commit-action="copy-ids" onClick={() => onCopyIds(commits)}>
        <Glyph icon={Copy01Icon} size={14} />
        <span className="min-w-0 flex-1 truncate">{copyLabel}</span>
        <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
      </DropdownMenuItem>
      {availability.remoteProvider &&
        (availability.remoteUrl ? (
          <DropdownMenuItem render={<a {...sessionLinkProps(availability.remoteUrl, sessionId)} />}>
            <Glyph icon={LinkSquare02Icon} size={14} />
            <span className="min-w-0 flex-1 truncate">
              {t(
                availability.remoteProvider === 'gitlab'
                  ? 'timeline.openOnGitLab'
                  : 'timeline.openOnGitHub',
              )}
            </span>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled title={singleOnlyTip}>
            <Glyph icon={LinkSquare02Icon} size={14} />
            <span className="min-w-0 flex-1 truncate">
              {t(
                availability.remoteProvider === 'gitlab'
                  ? 'timeline.openOnGitLab'
                  : 'timeline.openOnGitHub',
              )}
            </span>
          </DropdownMenuItem>
        ))}
    </>
  )
}
