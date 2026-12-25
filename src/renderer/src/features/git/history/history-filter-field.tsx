import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Calendar03Icon,
  Cancel01Icon,
  File01Icon,
  GitCommitIcon,
  Search01Icon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { Glyph } from '@renderer/features/shell/glyph'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import {
  extractAuthorInitials,
  markCommitAuthorAvatarFailed,
  pickAuthorPalette,
  useCommitAuthorAvatar,
} from '../commit-author-avatar'
import { GitButton, GitIconButton } from '../parts/button'
import {
  buildHistoryFilterSuggestions,
  formatFilterSuggestionLabel,
  formatFilterTokenLabel,
  historyFilterTokenKey,
  type HistoryFilterSuggestion,
  type HistoryKnownAuthor,
} from './history-filter-model'
import type { HistoryFilterController } from './history-search'

const DROPDOWN_MIN_WIDTH = 290
const DROPDOWN_MAX_WIDTH = 316
const DROPDOWN_MAX_HEIGHT = 320
const VIEWPORT_MARGIN = 8

/** Compact 14 px circular Git commit author avatar used inside filter suggestions. */
const FilterAuthorAvatar = memo(function FilterAuthorAvatar({
  author,
  projectPath,
  isGitHubRepo,
}: {
  author: HistoryKnownAuthor
  projectPath: string
  isGitHubRepo: boolean
}) {
  const { url, imageSrc } = useCommitAuthorAvatar(author.email, {
    projectPath,
    commitOid: author.commitOid,
    onRemote: author.onRemote,
    isGitHubRepo,
    active: true,
  })
  const initials = useMemo(
    () => extractAuthorInitials(author.name, author.email),
    [author.email, author.name],
  )
  const palette = useMemo(
    () => pickAuthorPalette(author.name, author.email),
    [author.email, author.name],
  )
  const handleError = useCallback(() => {
    markCommitAuthorAvatarFailed(url)
  }, [url])

  return (
    <span
      aria-hidden="true"
      style={
        imageSrc ? undefined : { backgroundColor: palette.backgroundColor, color: palette.color }
      }
      className="kg-filter-av"
    >
      {imageSrc ? (
        <img
          src={imageSrc}
          alt=""
          draggable={false}
          decoding="async"
          onError={handleError}
          className="size-full object-cover"
        />
      ) : (
        <span className="leading-none font-semibold tracking-[0.02em]">{initials}</span>
      )}
    </span>
  )
})

function SuggestionIcon({
  item,
  projectPath,
  isGitHubRepo,
}: {
  item: HistoryFilterSuggestion
  projectPath: string
  isGitHubRepo: boolean
}) {
  switch (item.token.kind) {
    case 'message':
      return <Glyph icon={TextIcon} size={14} className="shrink-0 text-tertiary" />
    case 'path':
      return <Glyph icon={File01Icon} size={14} className="shrink-0 text-tertiary" />
    case 'text':
      return <Glyph icon={GitCommitIcon} size={14} className="shrink-0 text-tertiary" />
    case 'author':
      return (
        <FilterAuthorAvatar
          author={item.authorMeta ?? { name: item.token.value, email: item.token.email ?? '' }}
          projectPath={projectPath}
          isGitHubRepo={isGitHubRepo}
        />
      )
    case 'date':
    case 'since':
      return <Glyph icon={Calendar03Icon} size={14} className="shrink-0 text-tertiary" />
  }
}

export interface HistoryFilterFieldProps {
  projectPath: string
  isGitHubRepo: boolean
  filter: HistoryFilterController
  /** `'toolbar'` for maximized toolbar; `'panel'` for side-panel inline search bar. */
  variant: 'toolbar' | 'panel'
  /** Collapses the toolbar field into a search icon + popover on narrow maximized toolbars. */
  compact?: boolean
  /** Shows a subtle spinner inside the field while a filtered Git search is running. */
  searching?: boolean
  /** Optional `1 / 3` counter displayed inside the side-panel field in fade mode. */
  matchCounter?: string | null
  /** Match navigation controls shown beside the side-panel field in fade mode. */
  showMatchNav?: boolean
  hasMatches?: boolean
  onPrevMatch?: () => void
  onNextMatch?: () => void
  /** Closes the side-panel search bar and restores the tabs row. */
  onCloseSearch?: () => void
  /** Auto-focuses the input on mount (used when opening the side-panel search bar). */
  autoFocus?: boolean
  inputRef?: RefObject<HTMLInputElement | null>
  className?: string
}

/**
 * Unified single-field commit filter input shared by maximized History and the side-panel History
 * search bar: offers message, path, `-S` added/removed content, matching authors (with Git commit
 * avatars), and recent filters; turns choices into chips; handles Backspace, arrows, Enter, and Esc.
 */
export function HistoryFilterField({
  projectPath,
  isGitHubRepo,
  filter,
  variant,
  compact = false,
  searching = false,
  matchCounter = null,
  showMatchNav = false,
  hasMatches = false,
  onPrevMatch,
  onNextMatch,
  onCloseSearch,
  autoFocus = false,
  inputRef: externalInputRef,
  className,
}: HistoryFilterFieldProps) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const localInputRef = useRef<HTMLInputElement>(null)
  const inputRef = externalInputRef ?? localInputRef
  const fieldRef = useRef<HTMLDivElement>(null)
  const menuListRef = useRef<HTMLDivElement>(null)

  const [focused, setFocused] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [activeState, setActiveState] = useState<{ sig: string; index: number }>({
    sig: '',
    index: 0,
  })
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null)

  useEffect(() => {
    if (!autoFocus) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [autoFocus, inputRef])

  const groups = useMemo(
    () =>
      buildHistoryFilterSuggestions(
        filter.draft,
        filter.tokens,
        filter.knownAuthors,
        filter.recentTokens,
      ),
    [filter.draft, filter.knownAuthors, filter.recentTokens, filter.tokens],
  )

  const flatItems = useMemo(
    () => [...groups.filterItems, ...groups.recentItems],
    [groups.filterItems, groups.recentItems],
  )
  const itemsSig = useMemo(() => flatItems.map((item) => item.id).join('\0'), [flatItems])

  const activeIndex = useMemo(() => {
    if (flatItems.length === 0) return -1
    const raw = activeState.sig === itemsSig ? activeState.index : 0
    return Math.max(0, Math.min(flatItems.length - 1, raw))
  }, [activeState.index, activeState.sig, flatItems.length, itemsSig])

  const menuVisible = dropdownOpen && flatItems.length > 0 && (!compact || popoverOpen)

  // Keep the keyboard-highlighted option scrolled inside the menu when navigating with arrows.
  useEffect(() => {
    if (!menuVisible || activeIndex < 0) return
    const activeEl = menuListRef.current?.querySelector<HTMLElement>('[data-highlighted]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, menuVisible])

  const repositionMenu = useCallback(() => {
    if (compact) return
    const anchor = fieldRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const viewportW = window.innerWidth
    const viewportH = window.innerHeight
    const desiredW = Math.max(
      DROPDOWN_MIN_WIDTH * scale,
      Math.min(rect.width, DROPDOWN_MAX_WIDTH * scale),
    )
    const width = Math.min(desiredW, Math.max(180, viewportW - VIEWPORT_MARGIN * 2))
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewportW - VIEWPORT_MARGIN - width))
    const spaceBelow = viewportH - rect.bottom - VIEWPORT_MARGIN
    const spaceAbove = rect.top - VIEWPORT_MARGIN
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow
    const maxHeight = Math.min(
      DROPDOWN_MAX_HEIGHT * scale,
      Math.max(120, (openAbove ? spaceAbove : spaceBelow) - 6),
    )

    setMenuStyle({
      position: 'fixed',
      left,
      width,
      maxHeight,
      ...(openAbove ? { bottom: viewportH - rect.top + 4 } : { top: rect.bottom + 4 }),
    })
  }, [compact, scale])

  useLayoutEffect(() => {
    if (!menuVisible || compact) return
    repositionMenu()
    const anchor = fieldRef.current
    let rafId = 0
    let trackingUntil = 0

    const tick = (now: number) => {
      rafId = 0
      repositionMenu()
      if (now < trackingUntil) {
        rafId = requestAnimationFrame(tick)
      }
    }
    // Follow `.kg-max-search`'s 160 ms expansion transition so the menu's left edge stays locked
    // to the search box's left edge throughout and after expansion.
    const startTracking = () => {
      trackingUntil = performance.now() + 240
      if (rafId === 0) rafId = requestAnimationFrame(tick)
    }
    startTracking()

    const onUpdate = () => repositionMenu()
    window.addEventListener('resize', onUpdate)
    window.addEventListener('scroll', onUpdate, true)
    anchor?.addEventListener('transitionrun', startTracking)
    anchor?.addEventListener('transitionend', onUpdate)
    let observer: ResizeObserver | null = null
    if (anchor && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(onUpdate)
      observer.observe(anchor)
    }
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId)
      window.removeEventListener('resize', onUpdate)
      window.removeEventListener('scroll', onUpdate, true)
      anchor?.removeEventListener('transitionrun', startTracking)
      anchor?.removeEventListener('transitionend', onUpdate)
      observer?.disconnect()
    }
  }, [compact, filter.tokens.length, focused, menuVisible, repositionMenu])

  // Dismiss dropdown when clicking outside the field and outside the menu.
  useEffect(() => {
    if (!dropdownOpen || compact) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (!target) return
      if (fieldRef.current?.contains(target)) return
      if (menuListRef.current?.contains(target)) return
      setDropdownOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [compact, dropdownOpen])

  const selectSuggestion = useCallback(
    (item: HistoryFilterSuggestion) => {
      filter.addToken(item.token)
      setDropdownOpen(false)
      setActiveState({ sig: '', index: 0 })
      requestAnimationFrame(() => inputRef.current?.focus())
    },
    [filter, inputRef],
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return

    if (event.key === 'Backspace') {
      const input = event.currentTarget
      if (
        input.value === '' &&
        input.selectionStart === 0 &&
        input.selectionEnd === 0 &&
        filter.tokens.length > 0
      ) {
        event.preventDefault()
        filter.removeLastToken()
        return
      }
    }

    if (event.key === 'ArrowDown') {
      if (menuVisible && flatItems.length > 0) {
        event.preventDefault()
        setActiveState({
          sig: itemsSig,
          index: activeIndex < 0 ? 0 : (activeIndex + 1) % flatItems.length,
        })
        return
      }
      if (!dropdownOpen && flatItems.length > 0) {
        event.preventDefault()
        setDropdownOpen(true)
        setActiveState({ sig: itemsSig, index: 0 })
        return
      }
    }

    if (event.key === 'ArrowUp') {
      if (menuVisible && flatItems.length > 0) {
        event.preventDefault()
        setActiveState({
          sig: itemsSig,
          index: activeIndex <= 0 ? flatItems.length - 1 : activeIndex - 1,
        })
        return
      }
    }

    if (event.key === 'Enter') {
      if (menuVisible && activeIndex >= 0 && flatItems[activeIndex]) {
        event.preventDefault()
        selectSuggestion(flatItems[activeIndex]!)
        return
      }
      if (showMatchNav && (onNextMatch || onPrevMatch)) {
        event.preventDefault()
        if (event.shiftKey) onPrevMatch?.()
        else onNextMatch?.()
        return
      }
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      if (filter.tokens.length > 0 || filter.draft.length > 0) {
        filter.clearFilters()
        setDropdownOpen(false)
        return
      }
      if (dropdownOpen) {
        setDropdownOpen(false)
        return
      }
      if (onCloseSearch) {
        onCloseSearch()
        return
      }
      if (compact) setPopoverOpen(false)
      event.currentTarget.blur()
    }
  }

  const hasContent = filter.tokens.length > 0 || filter.draft.length > 0
  const showInlineClear = variant === 'toolbar' && hasContent
  const expanded = variant === 'toolbar' && !compact && (focused || filter.tokens.length > 0)

  const fieldBox = (
    <div
      ref={fieldRef}
      data-git-history-filter=""
      data-git-maximized-search={variant === 'toolbar' ? '' : undefined}
      data-expanded={expanded || undefined}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button')) return
        inputRef.current?.focus()
        if (flatItems.length > 0) setDropdownOpen(true)
      }}
      className={cn(
        'kg-field kg-filter-field text-small',
        variant === 'toolbar' && !compact && 'kg-max-search',
        variant === 'panel' && 'mr-0.5 min-w-0 flex-1',
        compact && 'w-full',
        className,
      )}
    >
      <Glyph icon={Search01Icon} size={13} className="shrink-0 text-tertiary" />

      <div className="kg-filter-field__track">
        {filter.tokens.map((token) => {
          const label = formatFilterTokenLabel(token, t)
          return (
            <span
              key={historyFilterTokenKey(token)}
              data-filter-token={token.kind}
              className="kg-filter-tok"
            >
              <span className="truncate">{label}</span>
              <button
                type="button"
                aria-label={t('pane.history.filter.removeToken', { label })}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  filter.removeToken(token)
                  inputRef.current?.focus()
                }}
                className="kg-filter-tok__x"
              >
                <Glyph icon={Cancel01Icon} size={9} />
              </button>
            </span>
          )
        })}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={menuVisible}
          aria-autocomplete="list"
          aria-label={t('pane.history.searchCommits')}
          placeholder={filter.tokens.length === 0 ? t('pane.history.searchPlaceholder') : ''}
          value={filter.draft}
          onFocus={() => {
            setFocused(true)
            if (flatItems.length > 0) setDropdownOpen(true)
          }}
          onBlur={() => {
            setFocused(false)
          }}
          onCompositionStart={() => filter.setComposing(true)}
          onCompositionEnd={(event) => {
            filter.setComposing(false)
            filter.setDraft(event.currentTarget.value)
          }}
          onChange={(event) => {
            const next = event.target.value
            filter.setDraft(next)
            setDropdownOpen(true)
            setActiveState({ sig: '', index: 0 })
          }}
          onKeyDown={handleKeyDown}
          className="kg-filter-field__input"
        />
      </div>

      {searching && <Spinner className="size-3 shrink-0 text-tertiary" />}

      {matchCounter && (
        <span
          data-history-search-count=""
          className="shrink-0 text-small whitespace-nowrap text-tertiary tabular"
        >
          {matchCounter}
        </span>
      )}

      {showInlineClear && (
        <button
          type="button"
          data-filter-clear=""
          aria-label={t('pane.history.filter.clear')}
          title={t('pane.history.filter.clear')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            filter.clearFilters()
            setDropdownOpen(false)
            inputRef.current?.focus()
          }}
          className="kg-filter-field__clear"
        >
          <Glyph icon={Cancel01Icon} size={12} />
        </button>
      )}
    </div>
  )

  const menuElement = menuVisible ? (
    <div
      ref={menuListRef}
      role="listbox"
      data-history-filter-menu=""
      aria-label={t('pane.history.filter.sectionFilter')}
      style={compact ? { maxHeight: DROPDOWN_MAX_HEIGHT * scale } : (menuStyle ?? undefined)}
      className={cn(
        'kg-filter-menu app-region-no-drag',
        compact
          ? 'kg-filter-menu--inline'
          : 'z-(--layer-menu) bg-popover text-popover-foreground shadow-menu',
      )}
    >
      <GlideHighlight className="-z-1 rounded-(--git-row-radius) bg-hover" />
      {groups.filterItems.length > 0 && (
        <>
          <div className="kg-filter-menu__head">{t('pane.history.filter.sectionFilter')}</div>
          {groups.filterItems.map((item, idx) => {
            const isActive = idx === activeIndex
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isActive}
                data-filter-option={item.token.kind}
                data-highlighted={isActive ? '' : undefined}
                onMouseEnter={() => setActiveState({ sig: itemsSig, index: idx })}
                onMouseDown={(event) => {
                  event.preventDefault()
                  selectSuggestion(item)
                }}
                className="kg-row kg-filter-menu__item"
              >
                <SuggestionIcon item={item} projectPath={projectPath} isGitHubRepo={isGitHubRepo} />
                <span className="min-w-0 flex-1 truncate text-start">
                  {formatFilterSuggestionLabel(item, t)}
                </span>
              </button>
            )
          })}
        </>
      )}
      {groups.recentItems.length > 0 && (
        <>
          <div className="kg-filter-menu__head">{t('pane.history.filter.sectionRecent')}</div>
          {groups.recentItems.map((item, offset) => {
            const idx = groups.filterItems.length + offset
            const isActive = idx === activeIndex
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isActive}
                data-filter-recent={item.token.kind}
                data-highlighted={isActive ? '' : undefined}
                onMouseEnter={() => setActiveState({ sig: itemsSig, index: idx })}
                onMouseDown={(event) => {
                  event.preventDefault()
                  selectSuggestion(item)
                }}
                className="kg-row kg-filter-menu__item"
              >
                <SuggestionIcon item={item} projectPath={projectPath} isGitHubRepo={isGitHubRepo} />
                <span className="min-w-0 flex-1 truncate text-start">
                  {formatFilterSuggestionLabel(item, t)}
                </span>
              </button>
            )
          })}
        </>
      )}
    </div>
  ) : null

  const dropdownPortal =
    !compact && menuElement && menuStyle && typeof document !== 'undefined'
      ? createPortal(<HostPopoverTopLayer>{menuElement}</HostPopoverTopLayer>, document.body)
      : null

  if (variant === 'panel') {
    return (
      <div
        data-history-search-bar=""
        className="flex h-(--control-height) min-w-0 flex-1 items-center gap-0.5"
      >
        {fieldBox}
        {showMatchNav && (
          <>
            <GitIconButton
              inRow
              icon={ArrowUp01Icon}
              label={t('pane.history.previousMatch')}
              disabled={!hasMatches}
              onClick={onPrevMatch}
            />
            <GitIconButton
              inRow
              icon={ArrowDown01Icon}
              label={t('pane.history.nextMatch')}
              disabled={!hasMatches}
              onClick={onNextMatch}
            />
          </>
        )}
        {onCloseSearch && (
          <GitIconButton
            inRow
            icon={Cancel01Icon}
            label={t('pane.history.closeSearch')}
            onClick={onCloseSearch}
          />
        )}
        {dropdownPortal}
      </div>
    )
  }

  if (!compact) {
    return (
      <>
        {fieldBox}
        {dropdownPortal}
      </>
    )
  }

  return (
    <>
      <Popover
        open={popoverOpen}
        onOpenChange={(next) => {
          setPopoverOpen(next)
          if (next) {
            requestAnimationFrame(() => {
              inputRef.current?.focus()
              setDropdownOpen(true)
            })
          } else {
            setDropdownOpen(false)
          }
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              data-git-maximized-search-btn=""
              aria-label={t('pane.history.searchCommits')}
              title={t('pane.history.searchCommits')}
              className={cn(
                'inline-flex size-(--control-height) shrink-0 items-center justify-center rounded-(--git-button-radius) text-tertiary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring',
                hasContent && 'bg-(--git-select) text-primary',
              )}
            />
          }
        >
          <Glyph icon={Search01Icon} size={15} />
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6} className="w-80 p-1.5">
          {fieldBox}
          {menuElement}
        </PopoverContent>
      </Popover>
    </>
  )
}

/**
 * Shared centered status surface for History filtering: slow `-S` searching with Stop,
 * user-stopped search with Retry / Clear filters, and empty `No matching commits` with Clear filters.
 */
export function HistoryFilterEmptyState({
  kind,
  hasPickaxe = false,
  onStop,
  onRetry,
  onClear,
}: {
  kind: 'searching' | 'stopped' | 'no-matches'
  hasPickaxe?: boolean
  onStop?: () => void
  onRetry?: () => void
  onClear?: () => void
}) {
  const { t } = useTranslation('git')

  if (kind === 'searching') {
    return (
      <div
        data-history-filter-searching=""
        className="grid flex-1 place-items-center content-center gap-2.5 px-6 py-10 text-center"
      >
        <span className="inline-flex items-center gap-2 text-control font-medium text-secondary">
          <Spinner className="size-3.5" />
          <span>
            {hasPickaxe
              ? t('pane.history.filter.searchingContent')
              : t('pane.history.filter.searching')}
          </span>
        </span>
        {onStop && (
          <GitButton
            inRow
            data-history-filter-stop=""
            label={t('pane.history.filter.stop')}
            onClick={onStop}
          />
        )}
      </div>
    )
  }

  if (kind === 'stopped') {
    return (
      <div
        data-history-filter-stopped=""
        className="grid flex-1 place-items-center content-center gap-2.5 px-6 py-10 text-center"
      >
        <span className="text-control font-medium text-secondary">
          {t('pane.history.filter.stopped')}
        </span>
        <div className="flex items-center gap-2">
          {onRetry && <GitButton inRow label={t('pane.history.filter.retry')} onClick={onRetry} />}
          {onClear && (
            <GitButton
              inRow
              data-history-filter-clear=""
              label={t('pane.history.filter.clear')}
              onClick={onClear}
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      data-history-no-matches=""
      className="grid flex-1 place-items-center content-center gap-2.5 px-6 py-10 text-center"
    >
      <span className="text-control font-medium text-secondary">
        {t('pane.history.filter.noMatches')}
      </span>
      {onClear && (
        <GitButton
          inRow
          data-history-filter-clear=""
          label={t('pane.history.filter.clear')}
          onClick={onClear}
        />
      )}
    </div>
  )
}
