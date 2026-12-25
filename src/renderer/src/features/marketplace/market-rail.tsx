// Marketplace section rail (Discover, the five kinds, then Installed and Publish), page header,
// narrow/hidden rail responsive shell, and the + that opens the Add dialog. Reuses the Settings
// navigation styling (ui-as-side__item rows, badges, and search card) with compact icon-only mode
// below 1320 px and an overlay drawer below 900 px.

import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from 'react'
import {
  Cancel01Icon,
  ChartColumnIcon,
  Compass01Icon,
  Menu01Icon,
  PackageIcon,
  PaintBoardIcon,
  PlugSocketIcon,
  PlusSignIcon,
  PuzzleIcon,
  Search01Icon,
  SparklesIcon,
  Upload04Icon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { DiscoverSearchKind, SmartAddKind } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import { useCompactSearch } from './compact-search'
import { useMarketDrawerStore, useMarketRailContext } from './market-rail-context'

const RAIL_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('.ui-as-side__item')
    if (row) return row
    return target.closest('.mk4-rail__groups') ? undefined : null
  },
  ownsFill: (row) => row.matches('[aria-current="page"]'),
}

function useRailGlide(list: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const scroller = list.current
    if (!enabled || !scroller || !supportsFineHover()) return
    return attachGlideFill(scroller, RAIL_GLIDE)
  }, [list, enabled])
}

/** Button shown beside the page title or breadcrumb below 900 px to open the section rail overlay. */
export function MarketRailToggleButton() {
  const { t } = useTranslation('marketplace')
  const { mode, drawerOpen, openDrawer } = useMarketRailContext()
  if (mode !== 'hidden') return null
  return (
    <button
      type="button"
      className="ui-as-icon-btn mk4-rail-toggle"
      aria-label={t('rail.openSections')}
      aria-expanded={drawerOpen}
      onClick={() => openDrawer()}
    >
      <Icon icon={Menu01Icon} size={16} />
    </button>
  )
}

/** Shared top header for each Marketplace rail page: title, subtitle line, and right-side actions. */
export function MarketPageHead({
  title,
  subtitle,
  end,
}: {
  title: ReactNode
  subtitle?: ReactNode
  end?: ReactNode
}) {
  return (
    <header className="mk4-head">
      <div className="mk4-head__main">
        <div className="mk4-head__title-row">
          <MarketRailToggleButton />
          <h1 className="ui-as-page-title">{title}</h1>
        </div>
        {subtitle && <p className="ui-as-page-sub">{subtitle}</p>}
      </div>
      {end && <div className="mk4-head__end">{end}</div>}
    </header>
  )
}

/** Marketplace's + button, after its name in the title row: opens the Add dialog (GitHub, folder or file, MCP server) directly. */
export function RailAddButton({ disabled, onAdd }: { disabled: boolean; onAdd: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <button
      type="button"
      className="ui-as-icon-btn mk4-rail__add"
      disabled={disabled}
      aria-label={t('add.button')}
      onClick={onAdd}
    >
      <Icon icon={PlusSignIcon} size={16} />
    </button>
  )
}

/** Visible header "Add" button for category pages and Installed; collapses to icon + tooltip on narrow panes. */
export function MarketHeaderAddButton({
  kind = 'auto',
  disabled = false,
  onClick,
}: {
  kind?: SmartAddKind
  disabled?: boolean
  onClick: () => void
}) {
  const { t } = useTranslation('marketplace')
  const tooltipText =
    kind === 'auto'
      ? t('add.headerTooltipAll')
      : t('add.headerTooltip', { category: t(`v5.add.kinds.${kind}`) })

  return (
    <TooltipProvider delay={180}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="md"
              variant="secondary"
              className="mk4-add-btn"
              disabled={disabled}
              aria-label={tooltipText}
              icon={<Icon icon={PlusSignIcon} size={14} />}
              onClick={onClick}
            >
              {t('add.button')}
            </Button>
          }
        />
        <TooltipContent side="bottom" sideOffset={6}>
          {tooltipText}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function searchScopeLabel(
  t: ReturnType<typeof useTranslation<'marketplace'>>['t'],
  scope: DiscoverSearchKind,
): string | null {
  if (scope === 'all') return null
  return scope === 'mcp' ? t('sections.mcp') : t(`page.tabs.${scope}`)
}

/** Settings-style search card inside the rail (or inside the compact search popover). */
function RailSearchField({
  value,
  onChange,
  searchScope = 'all',
  searching = false,
  onClearScope,
  inputRef,
  showShortcut = true,
  onEscapeEmpty,
}: {
  value: string
  onChange: (next: string) => void
  searchScope?: DiscoverSearchKind
  searching?: boolean
  onClearScope?: () => void
  inputRef: RefObject<HTMLInputElement | null>
  showShortcut?: boolean
  onEscapeEmpty?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')
  const filled = value.trim().length > 0
  const categoryLabel = searchScopeLabel(t, searchScope)
  const scopedActive = Boolean(searching && categoryLabel)
  const placeholder = categoryLabel
    ? t('rail.searchCategoryPlaceholder', { category: categoryLabel })
    : t('rail.searchPlaceholder')
  const ariaLabel = categoryLabel
    ? t('rail.searchCategoryPlaceholder', { category: categoryLabel })
    : t('page.search')

  return (
    <div
      className="mk4-search"
      data-filled={filled || undefined}
      data-scoped={scopedActive || undefined}
    >
      <div className="mk4-search__row" onClick={() => inputRef.current?.focus()}>
        <Icon icon={Search01Icon} size={15} />
        <input
          ref={inputRef}
          type="search"
          value={value}
          placeholder={placeholder}
          aria-label={ariaLabel}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.stopPropagation()
            if (value) {
              onChange('')
            } else {
              event.currentTarget.blur()
              onEscapeEmpty?.()
            }
          }}
        />
        {value ? (
          <button
            type="button"
            className="mk4-search__clear"
            aria-label={tc('actions.clear')}
            onClick={(event) => {
              event.stopPropagation()
              onChange('')
              inputRef.current?.focus()
            }}
          >
            <Icon icon={Cancel01Icon} size={10} />
          </button>
        ) : (
          showShortcut && <kbd aria-hidden="true">{formatShortcut('Mod+F')}</kbd>
        )}
      </div>
      {scopedActive && categoryLabel && (
        <div className="mk4-search__scope">
          <span className="mk4-search__scope-label">
            {t('rail.searchingInCategory', { category: categoryLabel })}
          </span>
          {onClearScope && (
            <button
              type="button"
              className="mk4-search__scope-all"
              aria-label={t('rail.searchAllCategoriesAria')}
              onClick={() => {
                onClearScope()
                inputRef.current?.focus()
              }}
            >
              {t('rail.searchAllCategories')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

interface RailRowDef {
  id: string
  label: string
  icon: IconSvgElement
  selected: boolean
  badge?: number
  badgeTone?: 'info' | 'attention'
  onSelect: () => void
  onPrefetch?: () => void
}

function RailRow({ row, compact }: { row: RailRowDef; compact: boolean }) {
  const tooltipText = row.badge && row.badge > 0 ? `${row.label} · ${row.badge}` : row.label

  const button = (
    <button
      type="button"
      className="ui-as-side__item"
      data-market-tab={row.id}
      aria-current={row.selected ? 'page' : undefined}
      aria-label={compact ? tooltipText : undefined}
      onClick={row.onSelect}
      onMouseEnter={row.onPrefetch}
      onFocus={row.onPrefetch}
    >
      <Icon icon={row.icon} size={15} />
      <span className="ui-as-side__text">{row.label}</span>
      {row.badge !== undefined && row.badge > 0 && (
        <span
          className="mk4-badge"
          data-tone={row.badgeTone === 'attention' ? 'attention' : undefined}
        >
          {row.badge}
        </span>
      )}
    </button>
  )

  if (!compact) return button

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent side="right" sideOffset={8}>
        {tooltipText}
      </TooltipContent>
    </Tooltip>
  )
}

export interface MarketRailProps {
  activeTab: MarketplaceTab
  searching: boolean
  searchQuery: string
  searchScope?: DiscoverSearchKind
  onSearchChange: (next: string) => void
  onClearSearchScope?: () => void
  onSelectTab: (tab: MarketplaceTab) => void
  showPublishing: boolean
  disabled: boolean
  /** Fixes and updates the Installed strip lists; `installedNeedsBlocking` of them are fixes. */
  installedNeeds: number
  installedNeedsBlocking?: number
  /** Listings sent back or drafts waiting, shown as a dot on Publish. */
  listingsNeeds: number
  onAdd: () => void
  onPrefetchInstalled?: () => void
  onPrefetchListings?: () => void
  /** Renders inside the < 900 px overlay drawer at full 224 px width. */
  overlay?: boolean
  onCloseOverlay?: () => void
  /** Auto-focuses the search field when the overlay opens via Cmd/Ctrl+F. */
  focusSearchOnMount?: boolean
}

export function MarketRail({
  activeTab,
  searching,
  searchQuery,
  searchScope = 'all',
  onSearchChange,
  onClearSearchScope,
  onSelectTab,
  showPublishing,
  disabled,
  installedNeeds,
  installedNeedsBlocking = 0,
  listingsNeeds,
  onAdd,
  onPrefetchInstalled,
  onPrefetchListings,
  overlay = false,
  onCloseOverlay,
  focusSearchOnMount = false,
}: MarketRailProps) {
  const { t } = useTranslation('marketplace')
  const { mode, openDrawer, onFocusSearch } = useMarketRailContext()
  const phone = usePhoneWindow()
  const compact = !overlay && mode === 'compact'
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const compactSearchInputRef = useRef<HTMLInputElement>(null)
  const [compactSearchOpen, setCompactSearchOpen] = useCompactSearch()

  useRailGlide(listRef, !compact)

  // Focus search when the < 900 px overlay opens from Cmd/Ctrl+F.
  useEffect(() => {
    if (!overlay || !focusSearchOnMount) return
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [overlay, focusSearchOnMount])

  // Focus compact search popover input when opened.
  useEffect(() => {
    if (!compactSearchOpen) return
    const frame = requestAnimationFrame(() => {
      compactSearchInputRef.current?.focus()
      compactSearchInputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [compactSearchOpen])

  const focusSearch = useCallback(() => {
    if (mode === 'wide') {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    } else if (mode === 'compact') {
      setCompactSearchOpen(true)
    } else {
      openDrawer({ focusSearch: true })
    }
  }, [mode, openDrawer, setCompactSearchOpen])

  useEffect(() => {
    if (overlay) return
    return onFocusSearch(focusSearch)
  }, [overlay, onFocusSearch, focusSearch])

  // Cmd/Ctrl+F from any Marketplace page focuses the rail search.
  useEffect(() => {
    if (overlay) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.shiftKey || event.altKey) return
      if (!isMod(event) || event.key.toLowerCase() !== 'f') return
      const view = useViewStore.getState()
      if (view.settings.open || view.main.kind !== 'marketplace') return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-terminal], .cm-editor, [data-overlay-layer]')) return
      event.preventDefault()
      event.stopPropagation()
      focusSearch()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [overlay, focusSearch])

  const pickTab = useCallback(
    (tab: MarketplaceTab) => {
      onSelectTab(tab)
      onCloseOverlay?.()
    },
    [onSelectTab, onCloseOverlay],
  )

  const browseRows: RailRowDef[] = [
    {
      id: 'all',
      label: t('v2.spaces.discover'),
      icon: Compass01Icon,
      selected: !searching && activeTab === 'all',
      onSelect: () => pickTab('all'),
    },
    {
      id: 'plugins',
      label: t('page.tabs.plugins'),
      icon: PuzzleIcon,
      selected: !searching && activeTab === 'plugins',
      onSelect: () => pickTab('plugins'),
    },
    {
      id: 'skills',
      label: t('page.tabs.skills'),
      icon: SparklesIcon,
      selected: !searching && activeTab === 'skills',
      onSelect: () => pickTab('skills'),
    },
    {
      id: 'mcp',
      label: t('sections.mcp'),
      icon: PlugSocketIcon,
      selected: !searching && activeTab === 'mcp',
      onSelect: () => pickTab('mcp'),
    },
    {
      id: 'workflow',
      label: t('page.tabs.workflow'),
      icon: WorkflowSquare03Icon,
      selected: !searching && activeTab === 'workflow',
      onSelect: () => pickTab('workflow'),
    },
    {
      id: 'cards',
      label: t('page.tabs.cards'),
      icon: ChartColumnIcon,
      selected: !searching && activeTab === 'cards',
      onSelect: () => pickTab('cards'),
    },
    {
      id: 'themes',
      label: t('page.tabs.themes'),
      icon: PaintBoardIcon,
      selected: !searching && activeTab === 'themes',
      onSelect: () => pickTab('themes'),
    },
  ]

  const libraryRows: RailRowDef[] = [
    {
      id: 'installed',
      label: t('v2.spaces.installed'),
      icon: PackageIcon,
      selected: !searching && activeTab === 'installed',
      badge: installedNeeds > 0 ? installedNeeds : undefined,
      badgeTone: installedNeedsBlocking > 0 ? 'attention' : 'info',
      onSelect: () => pickTab('installed'),
      onPrefetch: onPrefetchInstalled,
    },
    ...(showPublishing
      ? [
          {
            id: 'published',
            label: t('v5.rail.publish'),
            icon: Upload04Icon,
            selected: !searching && activeTab === 'published',
            badge: listingsNeeds > 0 ? listingsNeeds : undefined,
            badgeTone: 'attention' as const,
            onSelect: () => pickTab('published'),
            onPrefetch: onPrefetchListings,
          },
        ]
      : []),
  ]

  if (!overlay && mode === 'hidden') return null

  const compactCategoryLabel = searchScopeLabel(t, searchScope)
  const compactSearchLabel = compactCategoryLabel
    ? t('rail.searchCategoryPlaceholder', { category: compactCategoryLabel })
    : t('rail.searchPlaceholder')

  const railContent = (
    <nav
      className="mk4-rail"
      data-compact={compact || undefined}
      data-overlay={overlay || undefined}
      aria-label={t('page.title')}
    >
      {compact ? (
        <div className="mk4-rail__compact-top">
          <Popover open={compactSearchOpen} onOpenChange={setCompactSearchOpen}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        className="mk4-railbtn"
                        data-card=""
                        data-filled={searchQuery.trim().length > 0 || undefined}
                        aria-label={compactSearchLabel}
                        aria-expanded={compactSearchOpen}
                      />
                    }
                  >
                    <Icon icon={Search01Icon} size={16} />
                  </PopoverTrigger>
                }
              />
              <TooltipContent side="right" sideOffset={8}>
                {searchQuery.trim()
                  ? `${compactSearchLabel} · ${searchQuery.trim()}`
                  : compactSearchLabel}
              </TooltipContent>
            </Tooltip>
            <PopoverContent side="right" align="start" sideOffset={8} className="mk4-search-pop">
              <RailSearchField
                value={searchQuery}
                onChange={onSearchChange}
                searchScope={searchScope}
                searching={searching}
                onClearScope={onClearSearchScope}
                inputRef={compactSearchInputRef}
                showShortcut={false}
                onEscapeEmpty={() => setCompactSearchOpen(false)}
              />
            </PopoverContent>
          </Popover>
        </div>
      ) : (
        <>
          {/* The title row names the page and has its + button; the drawer has a way to close it. */}
          {overlay && (
            <div className="mk4-rail__head">
              <span className="mk4-rail__title">{t('page.title')}</span>
              {phone && (
                <RailAddButton
                  disabled={disabled}
                  onAdd={() => {
                    onCloseOverlay?.()
                    onAdd()
                  }}
                />
              )}
              {onCloseOverlay && (
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('rail.closeSections')}
                  onClick={onCloseOverlay}
                >
                  <Icon icon={Cancel01Icon} size={15} />
                </button>
              )}
            </div>
          )}
          <RailSearchField
            value={searchQuery}
            onChange={onSearchChange}
            searchScope={searchScope}
            searching={searching}
            onClearScope={onClearSearchScope}
            inputRef={searchInputRef}
            showShortcut={!overlay}
            onEscapeEmpty={onCloseOverlay}
          />
        </>
      )}

      <div ref={listRef} className="mk4-rail__list">
        <div className="mk4-rail__groups">
          <div className="mk4-group">
            {browseRows.map((row) => (
              <RailRow key={row.id} row={row} compact={compact} />
            ))}
          </div>
          <div className="mk4-group">
            {libraryRows.map((row) => (
              <RailRow key={row.id} row={row} compact={compact} />
            ))}
          </div>
        </div>
      </div>
    </nav>
  )

  if (!compact) return railContent
  return <TooltipProvider delay={180}>{railContent}</TooltipProvider>
}

/** Overlay drawer that displays the full 224 px rail when the window is narrower than 900 px. */
export function MarketRailOverlay({
  open,
  onClose,
  children,
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    useMarketDrawerStore.setState({ open: true })
    return () => useMarketDrawerStore.setState({ open: false })
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null
  return (
    <div className="mk4-overlay" data-overlay-layer="">
      <div className="mk4-overlay__scrim" aria-hidden="true" onClick={onClose} />
      <div className="mk4-overlay__sheet">{children}</div>
    </div>
  )
}
