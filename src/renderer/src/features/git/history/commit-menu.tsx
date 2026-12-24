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
 * Menu items for a History commit (shared identically by the row's context menu and More button):
 * open diff, compare with working tree, new branch, tag, cherry-pick, revert, copy ID, open remote.
 */
export function CommitContextMenuItems({
  commit,
  status,
  scope,
  headAncestors,
  running,
  onOpenDiff,
  onCompareWorkingTree,
  onCreateBranch,
  onCreateTag,
  onCherryPick,
  onRevert,
  onCopyId,
}: {
  commit: BranchGraphCommit
  status: GitStatus
  scope: HistoryScope
  headAncestors: ReadonlySet<string> | null
  running: GitOperationKind | null
  onOpenDiff: (commit: BranchGraphCommit) => void
  onCompareWorkingTree: (commit: BranchGraphCommit) => void
  onCreateBranch: (commit: BranchGraphCommit) => void
  onCreateTag: (commit: BranchGraphCommit) => void
  onCherryPick: (commit: BranchGraphCommit) => void
  onRevert: (commit: BranchGraphCommit) => void
  onCopyId: (commit: BranchGraphCommit) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const availability = resolveCommitActionAvailability(commit, status, {
    scope,
    headAncestors,
    running,
  })
  const currentBranch = !status.head.detached ? status.head.branch : null

  const cherryPickLabel = currentBranch
    ? t('pane.history.menu.cherryPickOnto', { branch: currentBranch })
    : t('pane.history.menu.cherryPick')

  const cherryPickReason = availability.cherryPick.reason
    ? t(`pane.history.menu.cherryPickReason.${availability.cherryPick.reason}`)
    : null
  const revertReason = availability.revert.reason
    ? t(`pane.history.menu.revertReason.${availability.revert.reason}`)
    : null
  const branchReason = availability.createBranch.reason
    ? t(`pane.history.menu.actionReason.${availability.createBranch.reason}`)
    : null

  return (
    <>
      <DropdownMenuItem onClick={() => onOpenDiff(commit)}>
        <Glyph icon={GitCompareIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.changes.openDiff')}</span>
        <DropdownMenuShortcut>↩</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => onCompareWorkingTree(commit)}>
        <Glyph icon={ArrowLeftRightIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.history.menu.compareWorkingTree')}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={!availability.createBranch.enabled}
        title={branchReason ?? undefined}
        data-multiline={branchReason ? '' : undefined}
        onClick={() => onCreateBranch(commit)}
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
        onClick={() => onCreateTag(commit)}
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
        onClick={() => onCherryPick(commit)}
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
        onClick={() => onRevert(commit)}
      >
        <Glyph
          icon={Undo02Icon}
          size={14}
          className={revertReason ? 'mt-0.5 self-start' : undefined}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t('pane.history.menu.revertCommit')}</span>
          {revertReason && (
            <span className="truncate text-caption text-secondary">{revertReason}</span>
          )}
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => onCopyId(commit)}>
        <Glyph icon={Copy01Icon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.history.menu.copyId')}</span>
        <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
      </DropdownMenuItem>
      {availability.remoteUrl && availability.remoteProvider && (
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
      )}
    </>
  )
}
