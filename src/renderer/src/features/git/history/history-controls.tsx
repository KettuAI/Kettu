import { Search01Icon, Tick02Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { HistoryScope } from '@shared/git-history-graph'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { GitIconButton } from '../parts/button'
import { GIT_MENU_CLASS } from '../parts/menu'

export interface HistoryScopePickerProps {
  scope: HistoryScope
  onScopeChange: (scope: HistoryScope) => void
  className?: string
}

/** Compact scope switcher placed right of the pane tabs: "This branch" or "All branches". */
export function HistoryScopePicker({ scope, onScopeChange, className }: HistoryScopePickerProps) {
  const { t } = useTranslation('git')
  const currentLabel =
    scope === 'branch' ? t('pane.history.thisBranch') : t('pane.history.allBranches')

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-history-scope={scope}
            aria-label={t('pane.history.scopeLabel')}
            className={cn(
              'inline-flex h-(--control-height-sm) shrink-0 items-center gap-1 rounded-(--git-button-radius) pr-1.25 pl-2 text-small whitespace-nowrap text-secondary outline-none transition-colors hover:bg-hover hover:text-primary aria-expanded:bg-hover aria-expanded:text-primary focus-visible:focus-ring',
              className,
            )}
          />
        }
      >
        <span>{currentLabel}</span>
        <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'w-44')}>
        <DropdownMenuItem onClick={() => onScopeChange('branch')}>
          <span className="flex-1">{t('pane.history.thisBranch')}</span>
          {scope === 'branch' && (
            <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-(--control-on)" />
          )}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onScopeChange('all')}>
          <span className="flex-1">{t('pane.history.allBranches')}</span>
          {scope === 'all' && (
            <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-(--control-on)" />
          )}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface HistorySearchButtonProps {
  onClick: () => void
  className?: string
}

/** Compact icon trigger that turns the tabs row into the History search field. */
export function HistorySearchButton({ onClick, className }: HistorySearchButtonProps) {
  const { t } = useTranslation('git')
  return (
    <GitIconButton
      inRow
      icon={Search01Icon}
      label={t('pane.history.searchCommits')}
      data-history-search-open=""
      onClick={onClick}
      className={className}
    />
  )
}
