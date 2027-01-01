import '@renderer/styles/git-controls.css'
import type { ReactNode } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { GitStatus, GitTools, PullRequest } from '@shared/git'
import {
  planCommitActions,
  type CommitAction,
  type CommitActionAvailability,
} from '@shared/git-commit'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { setCommitAction, useCommitAction } from '@renderer/stores/git-commit-action'
import { GitButton } from './button'
import { gitButtonClass } from './button-class'
import { COMMIT_ACTION_ICON, commitActionLabel } from './commit-action-meta'
import { GIT_MENU_CLASS } from './menu'

export interface CommitSplitButtonProps {
  /** Repository path used to read and persist the per-project remembered commit action. */
  projectPath: string
  status: GitStatus | null
  pr: PullRequest | null
  gh: GitTools['gh']['state'] | null
  glab: GitTools['gh']['state'] | null
  /**
   * `open`: changes card and branch popover (appends `…`, opens & prepares Git pane).
   * `execute`: Git pane commit box (runs immediately, displays keyboard shortcuts in menu).
   */
  variant: 'open' | 'execute'
  /** Light-blue primary emphasis. */
  primary?: boolean
  /** Compact 24 px height for popover section headers and multi-repo card rows. */
  inRow?: boolean
  /** True while a commit or amend write is in flight. */
  busy?: boolean
  /** Extra disable condition for the main button only (e.g. empty message or no files ticked). */
  mainDisabled?: boolean
  /** Tooltip reason explaining `mainDisabled`. */
  mainReason?: string | null
  /** Extra disable condition for the dropdown trigger (e.g. while drafting or committing). */
  menuDisabled?: boolean
  /** Tooltip on the enabled main button (e.g. keyboard shortcut hint). */
  tip?: ReactNode
  /** Triggered when clicking the main half of the split button. */
  onAction: (action: CommitAction) => void
  /** Triggered when picking an enabled item from the menu (after persisting the choice). */
  onSelect: (action: CommitAction) => void
  /** Called when the dropdown menu opens, e.g. to refresh unwatched repository status. */
  onMenuOpen?: () => void
  /** Optional aria-label override for the main button. */
  ariaLabel?: string
  className?: string
}

const PRIMARY_ITEMS: readonly CommitAction[] = ['commit', 'push', 'pr']

/**
 * Shared commit split button and menu used by the turn changes card, composer branch popover,
 * and Git pane commit box. Remembers the chosen action per project across all surfaces.
 */
export function CommitSplitButton({
  projectPath,
  status,
  pr,
  gh,
  glab,
  variant,
  primary = true,
  inRow = false,
  busy = false,
  mainDisabled = false,
  mainReason = null,
  menuDisabled = false,
  tip,
  onAction,
  onSelect,
  onMenuOpen,
  ariaLabel,
  className,
}: CommitSplitButtonProps) {
  const { t } = useTranslation('git')
  const commitShortcut = useFormattedShortcut('gitCommit')
  const commitAndPushShortcut = useFormattedShortcut('gitCommitAndPush')
  const remembered = useCommitAction(projectPath)
  const plan = planCommitActions({ status, pr, gh, glab, remembered })
  const { active, prKind, items } = plan

  const activeAvailability = items[active]
  // Before an unwatched sub-repo's status finishes loading on an opener surface, keep the main
  // button clickable so the user can open the Git pane without waiting.
  const waitingForStatus = variant === 'open' && status === null
  const planBlocked = !waitingForStatus && !activeAvailability.enabled
  const effectiveMainDisabled = mainDisabled || planBlocked
  const effectiveMainReason =
    planBlocked && activeAvailability.reason
      ? t(`commitAction.reason.${activeAvailability.reason}`)
      : mainReason

  const label = commitActionLabel(active, prKind, t, variant === 'open')

  const choose = (action: CommitAction): void => {
    if (!items[action].enabled) return
    setCommitAction(projectPath, action)
    onSelect(action)
  }

  const shortcutFor = (action: CommitAction): string | null => {
    if (variant !== 'execute' || !items[action].enabled) return null
    if (action === 'commit') return commitShortcut
    if (action === 'push') return commitAndPushShortcut
    return null
  }

  const renderItem = (action: CommitAction) => {
    const availability: CommitActionAvailability = items[action]
    const itemLabel = commitActionLabel(action, prKind, t, false)
    const reasonText =
      !availability.enabled && availability.reason
        ? t(`commitAction.reason.${availability.reason}`)
        : null
    const shortcut = shortcutFor(action)
    return (
      <DropdownMenuItem
        key={action}
        disabled={!availability.enabled}
        data-commit-action={action}
        data-multiline={reasonText ? '' : undefined}
        className={cn(reasonText && 'items-start')}
        onClick={() => choose(action)}
      >
        <Glyph icon={COMMIT_ACTION_ICON[action]} className={cn(reasonText && 'mt-0.5')} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{itemLabel}</span>
          {reasonText && (
            <span className="mt-0.5 block text-caption leading-snug whitespace-normal text-secondary [overflow-wrap:anywhere]">
              {reasonText}
            </span>
          )}
        </span>
        {shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
      </DropdownMenuItem>
    )
  }

  return (
    <span className={cn('kg-split', className)} data-commit-split="">
      <GitButton
        primary={primary}
        inRow={inRow}
        icon={COMMIT_ACTION_ICON[active]}
        label={label}
        busy={busy}
        disabled={effectiveMainDisabled}
        reason={effectiveMainReason}
        tip={tip}
        aria-label={ariaLabel}
        data-commit-split-main={active}
        className="kg-split__main"
        onClick={() => onAction(active)}
      />
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) onMenuOpen?.()
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant={primary ? 'default' : 'outline'}
              size="sm"
              aria-label={t('commitAction.menuLabel')}
              disabled={menuDisabled || busy}
              data-primary={primary || undefined}
              data-commit-split-menu=""
              className={cn(gitButtonClass(primary, inRow), 'kg-split__menu')}
            />
          }
        >
          <Glyph icon={ArrowDown01Icon} size={12} />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className={cn(GIT_MENU_CLASS, 'w-64')}
          data-commit-split-content=""
        >
          {PRIMARY_ITEMS.map(renderItem)}
          <DropdownMenuSeparator />
          {renderItem('amend')}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}
