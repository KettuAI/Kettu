import '@renderer/styles/git-controls.css'
import { useState, type MouseEvent, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  Copy01Icon,
  GitCompareIcon,
  LinkSquare02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { remoteCommitUrl, remoteHostOf, type CommitSummary, type GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { formatShortcut } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { GitButton } from './parts/button'
import { gitButtonClass } from './parts/button-class'
import { GitContextMenu } from './parts/context-menu'
import { pointAnchor, type PointAnchor } from './parts/context-menu-anchor'
import { GitRowMain } from './parts/list'
import { gitRowsGlide } from './parts/list-rows'
import { GIT_MENU_CLASS } from './parts/menu'
import { POPOVER_COMMITS_SHOWN } from './popover-model'

/** Compact 24 px split button for a popover section header (action + dropdown menu). */
export function PopoverSplitButton({
  label,
  menuLabel,
  primary,
  busy = false,
  disabled = false,
  reason,
  menuWidth = 'w-56',
  onClick,
  children,
}: {
  label: ReactNode
  menuLabel: string
  primary: boolean
  busy?: boolean
  disabled?: boolean
  reason?: string | null
  menuWidth?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <span className="kg-split">
      <GitButton
        inRow
        primary={primary}
        label={label}
        busy={busy}
        disabled={disabled}
        reason={reason}
        className="kg-split__main"
        onClick={onClick}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant={primary ? 'default' : 'outline'}
              size="sm"
              aria-label={menuLabel}
              disabled={disabled || busy}
              data-primary={primary || undefined}
              className={cn(gitButtonClass(primary, true), 'kg-split__menu')}
            />
          }
        >
          <Glyph icon={ArrowDown01Icon} size={12} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, menuWidth)}>
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}

/**
 * Commit list with a connected rail on the left: hollow dots for commits only on this computer,
 * filled dots for commits already on the remote.
 */
export function PopoverCommitRail({
  commits,
  totalCount,
  kind,
  remote,
  onOpenCommits,
}: {
  commits: readonly CommitSummary[]
  totalCount: number
  kind: 'local' | 'remote'
  remote?: GitStatus['remote']
  onOpenCommits: () => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const [menu, setMenu] = useState<{ commit: CommitSummary; anchor: PointAnchor } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const shown = commits.slice(0, POPOVER_COMMITS_SHOWN)
  const more = Math.max(0, totalCount - shown.length)
  const remoteHost = remoteHostOf(remote ?? null)
  const remoteUrl =
    menu && (kind === 'remote' || menu.commit.pushed) && remoteHost
      ? remoteCommitUrl(remote ?? null, menu.commit.oid)
      : null

  const openMenu = (event: MouseEvent<HTMLElement>, commit: CommitSummary): void => {
    event.preventDefault()
    event.stopPropagation()
    setMenu({ commit, anchor: pointAnchor(event.clientX, event.clientY) })
    setMenuOpen(true)
  }

  return (
    <div ref={gitRowsGlide} className="kg-list">
      {shown.map((commit, index) => (
        <div key={commit.oid} className="kg-row" onContextMenu={(e) => openMenu(e, commit)}>
          <GitRowMain
            data-git-row=""
            tabIndex={-1}
            title={`${commit.subject} (${commit.oid.slice(0, 7)})`}
            onClick={onOpenCommits}
          >
            <span aria-hidden className="kg-rail__cell">
              {index > 0 && <span className="kg-rail__line" data-part="top" />}
              {index < shown.length - 1 && <span className="kg-rail__line" data-part="bottom" />}
              <span className="kg-rail__dot" data-kind={kind} />
            </span>
            <span className="min-w-0 flex-1 truncate text-ui text-primary">{commit.subject}</span>
          </GitRowMain>
        </div>
      ))}
      {more > 0 && (
        <div className="kg-row">
          <GitRowMain data-git-row="" tabIndex={-1} onClick={onOpenCommits}>
            <span aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-small text-tertiary">
              {t('popover.more', { count: more })}
            </span>
          </GitRowMain>
        </div>
      )}
      {menu && (
        <GitContextMenu
          open={menuOpen}
          anchor={menu.anchor}
          onOpenChange={setMenuOpen}
          onClosed={() => setMenu(null)}
        >
          <DropdownMenuItem onClick={onOpenCommits}>
            <Glyph icon={GitCompareIcon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('pane.changes.openDiff')}</span>
            <DropdownMenuShortcut>↩</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copyOrTell(menu.commit.oid)}>
            <Glyph icon={Copy01Icon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('pane.history.menu.copyId')}</span>
            <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
          </DropdownMenuItem>
          {remoteUrl && remoteHost && (
            <DropdownMenuItem render={<a {...sessionLinkProps(remoteUrl, sessionId)} />}>
              <Glyph icon={LinkSquare02Icon} size={14} />
              <span className="min-w-0 flex-1 truncate">
                {t(
                  remoteHost.provider === 'gitlab'
                    ? 'timeline.openOnGitLab'
                    : 'timeline.openOnGitHub',
                )}
              </span>
            </DropdownMenuItem>
          )}
        </GitContextMenu>
      )}
    </div>
  )
}

const SKELETON_WIDTHS = [150, 190, 120, 168, 136, 178, 144, 160, 110]

/**
 * Placeholder rows of the exact 26 px row height so the popover does not jump while a section's
 * files or incoming commits load for the first time.
 */
export function PopoverLoadingRows({
  count,
  circle = false,
}: {
  count: number
  /** Round dot placeholder for commit rail rows, square icon placeholder for file rows. */
  circle?: boolean
}) {
  const rows = Math.max(1, Math.min(count, 9))
  return (
    <div aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="kg-row">
          {circle ? (
            <span className="kg-rail__cell">
              <Skeleton className="size-2.5 rounded-full" />
            </span>
          ) : (
            <Skeleton className="size-4 shrink-0 rounded-[5px]" />
          )}
          <Skeleton
            className="h-2.5 rounded-[5px]"
            style={{
              width: `calc(${SKELETON_WIDTHS[i % SKELETON_WIDTHS.length]!}px * var(--ui-scale))`,
            }}
          />
        </div>
      ))}
    </div>
  )
}
