// Marketplace section rail, page header, narrow/hidden rail responsive shell, and Add menu.
// Reuses the Settings navigation styling (ui-as-side__item rows, badges, and search card)
// with compact icon-only mode below 1320 px and an overlay drawer below 900 px.

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowReloadHorizontalIcon,
  Cancel01Icon,
  Compass01Icon,
  FileImportIcon,
  Folder01Icon,
  Github01Icon,
  Layers01Icon,
  Menu01Icon,
  PackageIcon,
  PaintBoardIcon,
  PlugSocketIcon,
  PlusSignIcon,
  PuzzleIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  Upload04Icon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import { useComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { useMarketRailContext } from './market-rail-context'

const RAIL_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row =
      target.closest('.ui-as-side__item') ??
      target.closest('.mk4-rail__split')?.querySelector('.ui-as-side__item')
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
      className="ui-as-icon-btn mk4-rail-toggle app-region-no-drag"
      aria-label={t('rail.openSections')}
      aria-expanded={drawerOpen}
      onClick={() => openDrawer()}
    >
      <Icon icon={Menu01Icon} size={16} />
    </button>
  )
}

/** Beside the title: which computers the Marketplace acts on, unless it is just this one. */
export function ScopeChip() {
  const { t } = useTranslation('marketplace')
  const { isMultiHost } = useMarketplaceScopeInfo()
  const { hostId } = useHostScope()
  const computers = useComputerFacts()
  if (isMultiHost) {
    return (
      <span className="mx-where">
        <Icon icon={Layers01Icon} size={14} />
        {t('computers.title.all')}
        <small>
          · {t('computers.title.online', { count: computers.filter((c) => c.online).length })}
        </small>
      </span>
    )
  }
  const computer = computers.find((candidate) => candidate.id === hostId)
  if (hostId === null || !computer) return null
  return (
    <span className="mx-where">
      <HostIcon platform={computer.platform} className="size-[14px]" />
      {t('computers.title.on', { name: computer.name })}
    </span>
  )
}

/** Shared top header for each Marketplace rail page: title, subtitle line, and right-side actions. */
export function MarketPageHead({
  title,
  subtitle,
  end,
  showScope = false,
}: {
  title: ReactNode
  subtitle?: ReactNode
  end?: ReactNode
  showScope?: boolean
}) {
  return (
    <header className="mk4-head">
      <div className="mk4-head__main">
        <div className="mk4-head__title-row">
          <MarketRailToggleButton />
          <h1 className="ui-as-page-title">{title}</h1>
          {showScope && <ScopeChip />}
        </div>
        {subtitle && <p className="ui-as-page-sub">{subtitle}</p>}
      </div>
      {end && <div className="mk4-head__end">{end}</div>}
    </header>
  )
}

/** The rail's + button menu: GitHub repo, local folder/file, MCP URL/command, and agent import. */
function RailAddMenu({
  compact,
  disabled,
  importCount,
  onAddGithub,
  onAddLocal,
  onAddMcp,
  onImportAgents,
}: {
  compact: boolean
  disabled: boolean
  importCount: number
  onAddGithub: () => void
  onAddLocal: () => void
  onAddMcp: () => void
  onImportAgents: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const choose = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  const triggerBtn = (
    <button
      type="button"
      className={
        compact
          ? 'mk4-railbtn app-region-no-drag'
          : 'ui-as-icon-btn mk4-rail__add app-region-no-drag'
      }
      disabled={disabled}
      data-open={open || undefined}
      aria-label={t('add.button')}
      aria-expanded={open}
    >
      <Icon icon={PlusSignIcon} size={compact ? 17 : 16} />
    </button>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {compact ? (
        <Tooltip>
          <TooltipTrigger render={<PopoverTrigger render={triggerBtn} />} />
          <TooltipContent side="right" sideOffset={8}>
            {t('add.button')}
          </TooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger render={triggerBtn} />
      )}
      <PopoverContent
        side={compact ? 'right' : 'bottom'}
        align={compact ? 'start' : 'start'}
        sideOffset={6}
        className="mx-menu"
      >
        <div role="menu" aria-label={t('add.button')}>
          <button
            type="button"
            role="menuitem"
            className="mx-mi mx-mi--two"
            onClick={() => choose(onAddGithub)}
          >
            <Icon icon={Github01Icon} size={16} />
            <span className="mx-mi__body">
              <b>{t('addMenu.githubTitle')}</b>
              <small>{t('addMenu.githubDesc')}</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="mx-mi mx-mi--two"
            onClick={() => choose(onAddLocal)}
          >
            <Icon icon={Folder01Icon} size={16} />
            <span className="mx-mi__body">
              <b>{t('addMenu.localTitle')}</b>
              <small>{t('addMenu.localDesc')}</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="mx-mi mx-mi--two"
            onClick={() => choose(onAddMcp)}
          >
            <Icon icon={PlugSocketIcon} size={16} />
            <span className="mx-mi__body">
              <b>{t('addMenu.mcpTitle')}</b>
              <small>{t('addMenu.mcpDesc')}</small>
            </span>
          </button>
          <hr className="mx-menu__sep" />
          <button
            type="button"
            role="menuitem"
            className="mx-mi"
            onClick={() => choose(onImportAgents)}
          >
            <Icon icon={FileImportIcon} size={16} />
            <span>{t('addMenu.importTitle')}</span>
            {importCount > 0 && (
              <span className="mx-mi__badge">
                {t('addMenu.importFound', { count: importCount })}
              </span>
            )}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Settings-style search card inside the rail (or inside the compact search popover). */
function RailSearchField({
  value,
  onChange,
  inputRef,
  showShortcut = true,
  onEscapeEmpty,
}: {
  value: string
  onChange: (next: string) => void
  inputRef: RefObject<HTMLInputElement | null>
  showShortcut?: boolean
  onEscapeEmpty?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')
  const filled = value.trim().length > 0

  return (
    <label className="mk4-search app-region-no-drag" data-filled={filled || undefined}>
      <Icon icon={Search01Icon} size={15} />
      <input
        ref={inputRef}
        type="search"
        value={value}
        placeholder={t('rail.searchPlaceholder')}
        aria-label={t('page.search')}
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
          onClick={() => {
            onChange('')
            inputRef.current?.focus()
          }}
        >
          <Icon icon={Cancel01Icon} size={10} />
        </button>
      ) : (
        showShortcut && <kbd aria-hidden="true">{formatShortcut('Mod+F')}</kbd>
      )}
    </label>
  )
}

interface RailRowDef {
  id: string
  label: string
  icon?: IconSvgElement
  customIcon?: ReactNode
  selected: boolean
  badge?: number
  badgeTone?: 'info' | 'attention' | 'muted'
  badgeAriaLabel?: string
  onBadgeClick?: () => void
  mutedCount?: number
  onSelect: () => void
  onPrefetch?: () => void
}

function RailRow({ row, compact }: { row: RailRowDef; compact: boolean }) {
  const tooltipCount = row.badge && row.badge > 0 ? row.badge : row.mutedCount
  const tooltipText =
    tooltipCount && tooltipCount > 0 ? `${row.label} · ${tooltipCount}` : row.label
  const splitBadge =
    !compact && row.badge !== undefined && row.badge > 0 && Boolean(row.onBadgeClick)

  const button = (
    <button
      type="button"
      className={
        splitBadge
          ? 'ui-as-side__item mk4-rail__split-main app-region-no-drag'
          : 'ui-as-side__item app-region-no-drag'
      }
      aria-current={row.selected ? 'page' : undefined}
      aria-label={compact ? tooltipText : undefined}
      onClick={row.onSelect}
      onMouseEnter={row.onPrefetch}
      onFocus={row.onPrefetch}
    >
      {row.customIcon ? (
        <span className="mk4-rail__ic" aria-hidden="true">
          {row.customIcon}
        </span>
      ) : (
        row.icon && <Icon icon={row.icon} size={15} />
      )}
      <span className="ui-as-side__text">{row.label}</span>
      {!splitBadge && row.badge !== undefined && row.badge > 0 ? (
        <span
          className="mk4-badge"
          data-tone={
            row.badgeTone === 'attention'
              ? 'attention'
              : row.badgeTone === 'muted'
                ? 'muted'
                : undefined
          }
        >
          {row.badge}
        </span>
      ) : !splitBadge && row.mutedCount !== undefined && row.mutedCount > 0 ? (
        <span className="mk4-count">{row.mutedCount}</span>
      ) : null}
    </button>
  )

  if (splitBadge) {
    return (
      <div className="mk4-rail__split">
        {button}
        <button
          type="button"
          className="mk4-badge mk4-badge--btn app-region-no-drag"
          data-tone={
            row.badgeTone === 'attention'
              ? 'attention'
              : row.badgeTone === 'muted'
                ? 'muted'
                : undefined
          }
          aria-label={row.badgeAriaLabel}
          title={row.badgeAriaLabel}
          onClick={row.onBadgeClick}
        >
          {row.badge}
        </button>
      </div>
    )
  }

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
  onSearchChange: (next: string) => void
  onSelectTab: (tab: MarketplaceTab) => void
  onPublish: () => void
  showPublishing: boolean
  disabled: boolean
  importCount: number
  installedNeeds: number
  installedNeedsBlocking?: number
  installedCount: number
  updatesReady: number
  listingsNeeds: number
  onOpenInstalledInbox?: () => void
  onAddGithub: () => void
  onAddLocal: () => void
  onAddMcp: () => void
  onImportAgents: () => void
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
  onSearchChange,
  onSelectTab,
  onPublish,
  showPublishing,
  disabled,
  importCount,
  installedNeeds,
  installedNeedsBlocking = 0,
  installedCount,
  updatesReady,
  listingsNeeds,
  onOpenInstalledInbox,
  onAddGithub,
  onAddLocal,
  onAddMcp,
  onImportAgents,
  onPrefetchInstalled,
  onPrefetchListings,
  overlay = false,
  onCloseOverlay,
  focusSearchOnMount = false,
}: MarketRailProps) {
  const { t } = useTranslation('marketplace')
  const { mode, openDrawer } = useMarketRailContext()
  const compact = !overlay && mode === 'compact'
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const compactSearchInputRef = useRef<HTMLInputElement>(null)
  const [compactSearchOpen, setCompactSearchOpen] = useState(false)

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
      if (mode === 'wide') {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      } else if (mode === 'compact') {
        setCompactSearchOpen(true)
      } else {
        openDrawer({ focusSearch: true })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [overlay, mode, openDrawer])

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
      badgeTone:
        installedNeeds > 0 ? (installedNeedsBlocking > 0 ? 'attention' : 'muted') : undefined,
      badgeAriaLabel: installedNeeds > 0 ? `${t('inbox.title')} · ${installedNeeds}` : undefined,
      onBadgeClick:
        installedNeeds > 0 && onOpenInstalledInbox
          ? () => {
              onCloseOverlay?.()
              onOpenInstalledInbox()
            }
          : undefined,
      mutedCount: installedNeeds === 0 && installedCount > 0 ? installedCount : undefined,
      onSelect: () => pickTab('installed'),
      onPrefetch: onPrefetchInstalled,
    },
    {
      id: 'updates',
      label: t('rail.updates'),
      icon: ArrowReloadHorizontalIcon,
      selected: !searching && activeTab === 'updates',
      badge: updatesReady > 0 ? updatesReady : undefined,
      badgeTone: 'info',
      onSelect: () => pickTab('updates'),
    },
    {
      id: 'builtin',
      label: t('redesign.installed.builtIntoKettu'),
      customIcon: <BrandIcon size={16} icon="kettu" className="mk4-rail__fox" />,
      selected: !searching && activeTab === 'builtin',
      onSelect: () => pickTab('builtin'),
    },
  ]

  const publishingRows: RailRowDef[] = [
    {
      id: 'published',
      label: t('redesign.you.yourListings'),
      icon: Store01Icon,
      selected: !searching && activeTab === 'published',
      badge: listingsNeeds > 0 ? listingsNeeds : undefined,
      badgeTone: listingsNeeds > 0 ? 'attention' : undefined,
      onSelect: () => pickTab('published'),
      onPrefetch: onPrefetchListings,
    },
    {
      id: 'publish',
      label: t('published.publish'),
      icon: Upload04Icon,
      selected: false,
      onSelect: () => {
        onCloseOverlay?.()
        onPublish()
      },
    },
  ]

  if (!overlay && mode === 'hidden') return null

  const railContent = (
    <nav
      className="mk4-rail"
      data-compact={compact || undefined}
      data-overlay={overlay || undefined}
      aria-label={t('page.title')}
    >
      {compact ? (
        <div className="mk4-rail__compact-top">
          <RailAddMenu
            compact
            disabled={disabled}
            importCount={importCount}
            onAddGithub={onAddGithub}
            onAddLocal={onAddLocal}
            onAddMcp={onAddMcp}
            onImportAgents={onImportAgents}
          />
          <Popover open={compactSearchOpen} onOpenChange={setCompactSearchOpen}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        className="mk4-railbtn app-region-no-drag"
                        data-card=""
                        data-filled={searchQuery.trim().length > 0 || undefined}
                        aria-label={t('page.search')}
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
                  ? `${t('rail.searchPlaceholder')} · ${searchQuery.trim()}`
                  : t('rail.searchPlaceholder')}
              </TooltipContent>
            </Tooltip>
            <PopoverContent side="right" align="start" sideOffset={8} className="mk4-search-pop">
              <RailSearchField
                value={searchQuery}
                onChange={onSearchChange}
                inputRef={compactSearchInputRef}
                showShortcut={false}
                onEscapeEmpty={() => setCompactSearchOpen(false)}
              />
            </PopoverContent>
          </Popover>
        </div>
      ) : (
        <>
          <div className="mk4-rail__head">
            <span className="mk4-rail__title">{t('page.title')}</span>
            <RailAddMenu
              compact={false}
              disabled={disabled}
              importCount={importCount}
              onAddGithub={() => {
                onCloseOverlay?.()
                onAddGithub()
              }}
              onAddLocal={() => {
                onCloseOverlay?.()
                onAddLocal()
              }}
              onAddMcp={() => {
                onCloseOverlay?.()
                onAddMcp()
              }}
              onImportAgents={() => {
                onCloseOverlay?.()
                onImportAgents()
              }}
            />
            {overlay && onCloseOverlay && (
              <button
                type="button"
                className="ui-as-icon-btn app-region-no-drag"
                aria-label={t('rail.closeSections')}
                onClick={onCloseOverlay}
              >
                <Icon icon={Cancel01Icon} size={15} />
              </button>
            )}
          </div>
          <RailSearchField
            value={searchQuery}
            onChange={onSearchChange}
            inputRef={searchInputRef}
            showShortcut={!overlay}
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
          {showPublishing && (
            <div className="mk4-group">
              {publishingRows.map((row) => (
                <RailRow key={row.id} row={row} compact={compact} />
              ))}
            </div>
          )}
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
