import { useEffect, useRef, type KeyboardEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import type { HistoryScope } from '@shared/git-history-graph'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useHistoryLabels } from './history-copy'

export interface HistoryScopePickerProps {
  scope: HistoryScope
  onScopeChange: (scope: HistoryScope) => void
  className?: string
}

/** Compact scope switcher placed right of the pane tabs: "This branch" or "All branches". */
export function HistoryScopePicker({ scope, onScopeChange, className }: HistoryScopePickerProps) {
  const labels = useHistoryLabels()
  const currentLabel = scope === 'branch' ? labels.thisBranch : labels.allBranches

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-history-scope={scope}
            aria-label={labels.scopeLabel}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md pr-1.25 pl-2 text-small whitespace-nowrap text-secondary outline-none transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring',
              className,
            )}
          />
        }
      >
        <span>{currentLabel}</span>
        <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onClick={() => onScopeChange('branch')}>
          <span className="flex-1">{labels.thisBranch}</span>
          {scope === 'branch' && (
            <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-(--control-on)" />
          )}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onScopeChange('all')}>
          <span className="flex-1">{labels.allBranches}</span>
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
  const labels = useHistoryLabels()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="quiet"
            size="icon-xs"
            data-history-search-open=""
            aria-label={labels.searchCommits}
            onClick={onClick}
            className={cn('text-tertiary', className)}
          />
        }
      >
        <Glyph icon={Search01Icon} size={14} />
      </TooltipTrigger>
      <TooltipContent>{labels.searchCommits}</TooltipContent>
    </Tooltip>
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
  const labels = useHistoryLabels()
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
      className={cn('flex min-w-0 flex-1 items-center gap-1', className)}
    >
      <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-surface px-2 text-small ring-1 ring-inset ring-border-default focus-within:ring-(--control-on)">
        <Glyph icon={Search01Icon} size={13} className="shrink-0 text-placeholder" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          aria-label={labels.searchCommits}
          placeholder={labels.searchPlaceholder}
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
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={labels.previousMatch}
              disabled={!hasMatches}
              onClick={onPrev}
              className="text-tertiary"
            />
          }
        >
          <Glyph icon={ArrowUp01Icon} size={14} />
        </TooltipTrigger>
        <TooltipContent>{labels.previousMatch}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={labels.nextMatch}
              disabled={!hasMatches}
              onClick={onNext}
              className="text-tertiary"
            />
          }
        >
          <Glyph icon={ArrowDown01Icon} size={14} />
        </TooltipTrigger>
        <TooltipContent>{labels.nextMatch}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={labels.closeSearch}
              onClick={onClose}
              className="text-tertiary"
            />
          }
        >
          <Glyph icon={Cancel01Icon} size={14} />
        </TooltipTrigger>
        <TooltipContent>{labels.closeSearch}</TooltipContent>
      </Tooltip>
    </div>
  )
}
