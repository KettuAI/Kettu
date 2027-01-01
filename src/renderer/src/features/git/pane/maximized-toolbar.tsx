import { use, type ReactNode } from 'react'
import type { GitStatus, GitTools } from '@shared/git'
import { PaneTitleContext } from '@renderer/features/shell/pane-title'
import { PaneContext } from '@renderer/features/shell/panel-button'
import { GitBar } from '../parts/bar'
import { BranchPlace, FetchFailed, MoreMenu, type PaneRepoContext } from './pane-header'
import { MaximizedSyncGroup } from './pane-sync'

/**
 * Single 44 px toolbar for the maximized Git pane: repository/branch picker, view tabs, optional
 * folded-column trigger, then Fetch / Pull / Push group, page-specific controls, and More. In Git's
 * own window all but More stand in the title row.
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
  const titled = use(PaneTitleContext)
  const places = (
    <>
      <BranchPlace status={status} repo={repo} />
      <div className="kg-max-bar__tabs flex shrink-0 items-center">{tabs}</div>
      {leadingTools}
    </>
  )
  const tools = (
    <>
      <FetchFailed status={status} />
      <MaximizedSyncGroup status={status} gh={gh} />
      {trailingTools}
    </>
  )
  if (titled) {
    return (
      <PaneContext tools={<div className="kg-title-tools app-region-no-drag">{tools}</div>}>
        {places}
      </PaneContext>
    )
  }
  return (
    <GitBar dock="top" data-git-maximized-toolbar="" className="kg-max-bar">
      {places}
      <span className="min-w-0 flex-1" />
      {tools}
      <MoreMenu status={status} more={more} hideFetch />
    </GitBar>
  )
}
