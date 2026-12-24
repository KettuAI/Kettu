import { useRef, useState, type ReactNode } from 'react'
import {
  FolderLinksIcon,
  GitBranchIcon,
  GitCommitIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { GitStatus, GitTools } from '@shared/git'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostPath } from '@renderer/lib/host-paths'
import { GitBar } from '../parts/bar'
import { branchName, isLinkedWorktree } from '../popover-keys'
import { BranchSwitcherPopover } from '../switcher'
import { FetchFailed, MoreMenu, type PaneRepoContext } from './pane-header'
import { MaximizedSyncGroup } from './pane-sync'
import { RepoSwitcher } from './repo-switcher'

/**
 * Single 44 px toolbar for the maximized Git pane: repository/branch picker, view tabs, optional
 * folded-column trigger, then Fetch / Pull / Push group, page-specific controls, and More.
 */
export function MaximizedToolbar({
  status,
  repo,
  gh,
  tabs,
  leadingTools,
  trailingTools,
  more,
}: {
  status: GitStatus
  repo: PaneRepoContext | null
  gh: GitTools['gh']['state'] | null
  tabs: ReactNode
  /** Optional control placed right after the view tabs (e.g. Sources menu when left column folds). */
  leadingTools?: ReactNode
  /** Page-specific controls placed right of the sync group (e.g. History search, PR tools). */
  trailingTools?: ReactNode
  more?: ReactNode
}) {
  const { t } = useTranslation('git')
  const [switching, setSwitching] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { head, operation } = status
  const linked = isLinkedWorktree(status)
  const icon =
    head.detached && !operation?.branch ? GitCommitIcon : linked ? FolderLinksIcon : GitBranchIcon

  return (
    <GitBar dock="top" data-git-maximized-toolbar="" className="kg-max-bar">
      <div className="kg-head__place" data-repo-crumb={repo ? '' : undefined}>
        {repo && (
          <RepoSwitcher
            projectPath={repo.projectPath}
            activeRepoRoot={repo.activeRepoRoot}
            items={repo.items}
            interactive={repo.interactive}
            canDiscover={repo.canDiscover}
            addableRepos={repo.addableRepos}
            onAddRepo={repo.onAddRepo}
            onRescan={repo.onRescan}
          />
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                ref={anchor}
                type="button"
                data-git-pane-branch={status.projectPath}
                aria-haspopup="dialog"
                aria-expanded={switching}
                onClick={() => setSwitching(true)}
                className="kg-head__pick"
              />
            }
          >
            <Glyph icon={icon} size={14} className="shrink-0" />
            <span className="min-w-0 truncate">{branchName(status)}</span>
            <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
          </TooltipTrigger>
          <TooltipContent>
            {t('popover.switchBranch')}
            {linked && status.repo && (
              <>
                <br />
                <span className="font-mono text-code-sm">{hostPath(status.repo.root)}</span>
              </>
            )}
          </TooltipContent>
        </Tooltip>
      </div>
      {operation && (
        <span className="shrink-0 text-control whitespace-nowrap text-secondary tabular">
          {t(`next.operation.${operation.kind}`)}
          {operation.step && ` ${operation.step[0]} / ${operation.step[1]}`}
        </span>
      )}
      <div className="kg-max-bar__tabs flex shrink-0 items-center">{tabs}</div>
      {leadingTools}
      <span className="min-w-0 flex-1" />
      <FetchFailed status={status} />
      <MaximizedSyncGroup status={status} gh={gh} />
      {trailingTools}
      <MoreMenu status={status} more={more} hideFetch />
      <BranchSwitcherPopover
        status={status}
        open={switching}
        anchor={anchor}
        side="bottom"
        sideOffset={6}
        onOpenChange={setSwitching}
      />
    </GitBar>
  )
}
