import { useEffect, useRef, type KeyboardEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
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

export interface HistorySearchBarProps {
  query: string
  /** 0-based index of the current match, or -1 when there are no matches. */
  activeIndex: number
  matchCount: number
  onQueryChange: (query: string) => void
  onNext: () => void
  onPrev: () => void
  onClose: () => void
  className?: string
}

/**
 * Inline History search field replacing the pane tabs row: shows `1 / 3` match counts, navigates
 * with Enter / Shift+Enter, and closes on Escape (ignoring IME composition).
 */
export function HistorySearchBar({
  query,
  activeIndex,
  matchCount,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
  className,
}: HistorySearchBarProps) {
  const { t } = useTranslation('git')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.shiftKey) onPrev()
      else onNext()
    }
  }

  const hasQuery = query.trim().length > 0
  const hasMatches = matchCount > 0
  const counterText = hasQuery ? `${hasMatches ? activeIndex + 1 : 0} / ${matchCount}` : null

  return (
    <div
      data-history-search-bar=""
      className={cn('flex h-(--control-height) min-w-0 flex-1 items-center gap-0.5', className)}
    >
      <label className="kg-field mr-0.5 min-w-0 flex-1 text-small">
        <Glyph icon={Search01Icon} size={13} className="shrink-0 text-tertiary" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          aria-label={t('pane.history.searchCommits')}
          placeholder={t('pane.history.searchPlaceholder')}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 bg-transparent text-small text-primary outline-none placeholder:text-placeholder"
        />
        {counterText && (
          <span
            data-history-search-count=""
            className="shrink-0 text-small whitespace-nowrap text-tertiary tabular"
          >
            {counterText}
          </span>
        )}
      </label>
      <GitIconButton
        inRow
        icon={ArrowUp01Icon}
        label={t('pane.history.previousMatch')}
        disabled={!hasMatches}
        onClick={onPrev}
      />
      <GitIconButton
        inRow
        icon={ArrowDown01Icon}
        label={t('pane.history.nextMatch')}
        disabled={!hasMatches}
        onClick={onNext}
      />
      <GitIconButton
        inRow
        icon={Cancel01Icon}
        label={t('pane.history.closeSearch')}
        onClick={onClose}
      />
    </div>
  )
}
