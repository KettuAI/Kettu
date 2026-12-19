// Marketplace header (title, Add menu, Account menu), centered sign-in-to-publish dialog,
// and single-row sticky toolbar (Discover / Installed space switcher, shared kind filter, search).

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  ChartIncreaseIcon,
  Download04Icon,
  Folder01Icon,
  GithubIcon,
  Globe02Icon,
  Layers01Icon,
  LockIcon,
  Logout01Icon,
  PackageIcon,
  PlugSocketIcon,
  Search01Icon,
  Upload01Icon,
  UserCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { reviewVersions } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { identityOf } from '@renderer/features/account/model'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { isHosted, isMac, isMod } from '@renderer/lib/platform'
import { signIn, signOut, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  openMarketplace,
  setMarketplaceSubtab,
  setMarketplaceTab,
  useViewStore,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { discoverKindToInstalledSubtab, type DiscoverKind } from './discover-model'
import { useComputerSummary } from './computer-summary'
import { useAttentionSummary } from './hooks'
import { useComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { useCanPublishNow, usePublishedStore } from './published-hooks'
import { publisherItem } from './published-keys'

export type MarketSpace = 'discover' | 'installed' | 'you'

type SegmentSpace = 'discover' | 'installed'

const MARKET_KINDS: readonly DiscoverKind[] = [
  'all',
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'themes',
]

function kindDotTone(
  kind: DiscoverKind,
  byKind: ReturnType<typeof useAttentionSummary>['byKind'],
): 'attention' | 'updates' | null {
  if (kind === 'all') return null
  const key = kind === 'workflow' ? 'workflows' : kind
  const stats = byKind[key]
  if (!stats) return null
  if (stats.attention > 0) return 'attention'
  if (stats.updates > 0) return 'updates'
  return null
}

/** Beside the title: which computers the Marketplace acts on, unless it is just this one. */
function ScopeChip() {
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

/** Header "+ Add ▾" dropdown menu for manual installs, agent import, and publishing. */
function AddMenu({
  disabled,
  importCount,
  onAddGithub,
  onAddLocal,
  onAddMcp,
  onImportAgents,
  onPublish,
}: {
  disabled: boolean
  importCount: number
  onAddGithub: () => void
  onAddLocal: () => void
  onAddMcp: () => void
  onImportAgents: () => void
  onPublish: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const choose = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            icon={<Icon icon={Add01Icon} size={14} />}
            iconRight={<Icon icon={ArrowDown01Icon} size={14} />}
            className="mx-add-btn"
            aria-expanded={open}
          />
        }
      >
        {t('add.button')}
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="mx-menu">
        <div role="menu" aria-label={t('add.button')}>
          <button
            type="button"
            role="menuitem"
            className="mx-mi mx-mi--two"
            onClick={() => choose(onAddGithub)}
          >
            <Icon icon={GithubIcon} size={16} />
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
            <Icon icon={Download04Icon} size={16} />
            <span>{t('addMenu.importTitle')}</span>
            {importCount > 0 && (
              <span className="mx-mi__badge">
                {t('addMenu.importFound', { count: importCount })}
              </span>
            )}
          </button>
          <hr className="mx-menu__sep" />
          <button type="button" role="menuitem" className="mx-mi" onClick={() => choose(onPublish)}>
            <Icon icon={Upload01Icon} size={16} />
            <span>{t('addMenu.publishTitle')}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Header Account button: opens the Account menu when signed in, or shows plain "Sign in" when signed out. */
function AccountMenuButton({
  active,
  currentTab,
  onPublish,
  onSignIn,
  onPrefetch,
}: {
  active: boolean
  currentTab: MarketplaceTab
  onPublish: () => void
  onSignIn: () => void
  onPrefetch?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const accountStatus = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const publishedStore = usePublishedStore()
  const hostAccount = publishedStore((s) => s.account)
  const published = publishedStore((s) => s.published)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const state = publishedStore.getState()
    if (state.account === undefined) void state.loadAccount()
    else if (state.account && !state.published && !state.loading) void state.load()
  }, [publishedStore, hostAccount])

  const isLocalHost = hostId === null
  const identity = identityOf(accountStatus)
  const localAccount =
    isLocalHost && accountStatus?.state === 'signed-in' ? accountStatus.account : null
  const signedIn = Boolean(localAccount) || Boolean(hostAccount)

  // Count refused listing versions plus pending agent-prepared drafts.
  const needsYouCount = (() => {
    if (!published) return 0
    let count = published.drafts.length
    for (const listing of published.mine?.listings ?? []) {
      count += reviewVersions(listing).filter((v) => v.status === 'refused').length
    }
    return count
  })()

  if (!signedIn) {
    return (
      <Button
        size="sm"
        variant="ghost"
        className="mx-signin-btn"
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={onSignIn}
      >
        {t('redesign.account.signIn')}
      </Button>
    )
  }

  const displayName =
    (isLocalHost
      ? localAccount?.name?.trim() || hostAccount?.name?.trim()
      : hostAccount?.name?.trim()) || ''
  const email = (isLocalHost ? localAccount?.email || hostAccount?.email : hostAccount?.email) || ''
  const emailPrefix = email ? email.split('@')[0]?.trim() || '' : ''
  const handle = published?.mine?.publisher?.handle?.trim() || ''
  const label = hideAccount
    ? t('redesign.account.you')
    : displayName || emailPrefix || (handle ? `@${handle}` : t('redesign.account.you'))
  const subline = hideAccount ? '' : [handle ? `@${handle}` : '', email].filter(Boolean).join(' · ')
  const initialSource =
    displayName || emailPrefix || handle || (isLocalHost ? identity.initial || '' : '')
  const initial = (Array.from(initialSource)[0] ?? '?').toUpperCase()
  const avatar = isLocalHost && !hideAccount ? identity.avatar : null
  const canSignOutLocal = isLocalHost && Boolean(localAccount) && !isHosted

  const choose = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  const openPublicProfile = () => {
    if (handle) {
      openMarketplace({ item: publisherItem(handle), tab: currentTab })
    } else {
      setMarketplaceTab('published')
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="mx-me-btn"
            data-open={open || undefined}
            aria-current={active ? 'page' : undefined}
            aria-label={
              needsYouCount > 0
                ? t('redesign.account.openNeedsYou', { label })
                : t('redesign.account.open', { label })
            }
            onMouseEnter={onPrefetch}
            onFocus={onPrefetch}
          />
        }
      >
        <span
          className="mx-me-av"
          data-dot={needsYouCount > 0 || undefined}
          data-tone={hideAccount ? 'plain' : undefined}
          aria-hidden="true"
        >
          {hideAccount ? (
            <Icon icon={UserCircleIcon} size={14} />
          ) : avatar ? (
            <img src={avatar} alt="" loading="lazy" decoding="async" draggable={false} />
          ) : (
            initial
          )}
        </span>
        <span className="mx-me-btn__label">{label}</span>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="mx-menu">
        <div role="menu" aria-label={label}>
          <div className="mx-menu__who">
            <span
              className="mx-me-av mx-me-av--lg"
              data-tone={hideAccount ? 'plain' : undefined}
              aria-hidden="true"
            >
              {hideAccount ? (
                <Icon icon={UserCircleIcon} size={18} />
              ) : avatar ? (
                <img src={avatar} alt="" loading="lazy" decoding="async" draggable={false} />
              ) : (
                initial
              )}
            </span>
            <div className="mx-menu__who-text">
              <b>{label}</b>
              {subline && <small>{subline}</small>}
            </div>
          </div>
          <hr className="mx-menu__sep" />
          <button
            type="button"
            role="menuitem"
            className="mx-mi"
            onClick={() => choose(() => setMarketplaceTab('published'))}
          >
            <Icon icon={PackageIcon} size={16} />
            <span>{t('accountMenu.yourListings')}</span>
            {needsYouCount > 0 && (
              <span className="mx-mi__badge mx-mi__badge--attention">
                {t('accountMenu.needsYou', { count: needsYouCount })}
              </span>
            )}
          </button>
          <button
            type="button"
            role="menuitem"
            className="mx-mi"
            onClick={() => choose(openPublicProfile)}
          >
            <Icon icon={UserCircleIcon} size={16} />
            <span>{t('accountMenu.publicProfile')}</span>
          </button>
          <button type="button" role="menuitem" className="mx-mi" onClick={() => choose(onPublish)}>
            <Icon icon={Upload01Icon} size={16} />
            <span>{t('accountMenu.publish')}</span>
          </button>
          {canSignOutLocal && (
            <>
              <hr className="mx-menu__sep" />
              <button
                type="button"
                role="menuitem"
                className="mx-mi"
                onClick={() => choose(() => void signOut())}
              >
                <Icon icon={Logout01Icon} size={16} />
                <span>{t('accountMenu.signOut')}</span>
              </button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Centered dialog shown when a signed-out user chooses Publish from the Add menu. */
export function SignInToPublishDialog({
  open,
  onOpenChange,
  onSignIn,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSignIn: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="mx-sheet">
        <div className="mx-sheet__head">
          <div className="mx-sheet__ic" aria-hidden="true">
            <Icon icon={Upload01Icon} size={20} />
          </div>
          <div className="mx-sheet__head-text">
            <h2>{t('publishGate.title')}</h2>
            <small>{t('publishGate.subtitle')}</small>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="mx-sheet__close"
            aria-label={tc('actions.close')}
            icon={<Icon icon={Cancel01Icon} size={15} />}
            onClick={() => onOpenChange(false)}
          />
        </div>
        <div className="mx-sheet__body">
          <div className="mx-sheet-list">
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={Globe02Icon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.shareTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.shareDesc')}</div>
              </div>
            </div>
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={LockIcon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.privateTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.privateDesc')}</div>
              </div>
            </div>
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={ChartIncreaseIcon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.statsTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.statsDesc')}</div>
              </div>
            </div>
          </div>
        </div>
        <div className="mx-sheet__foot">
          <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>
            {t('publishGate.notNow')}
          </Button>
          <Button size="sm" variant="primary" onClick={onSignIn}>
            {t('publishGate.signIn')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Segmented Discover / Installed switcher; the Installed badge counts only items needing attention. */
function MarketSpaceSwitcher({
  space,
  activeKind,
  attentionCount,
  onPrefetchInstalled,
}: {
  space: MarketSpace
  activeKind: DiscoverKind
  attentionCount: number
  onPrefetchInstalled?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const trackRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const discoverRef = useRef<HTMLButtonElement>(null)
  const installedRef = useRef<HTMLButtonElement>(null)
  const latestSpaceRef = useRef<MarketSpace>(space)
  const latestKindRef = useRef<DiscoverKind>(activeKind)
  const wasVisibleRef = useRef(false)
  const suppressClickRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    dragging: boolean
    moved: boolean
  } | null>(null)

  useLayoutEffect(() => {
    latestSpaceRef.current = space
    latestKindRef.current = activeKind
  }, [space, activeKind])

  const selectSpace = useCallback((next: SegmentSpace) => {
    if (next === latestSpaceRef.current) return
    latestSpaceRef.current = next
    const preservedKind = latestKindRef.current
    if (next === 'discover') {
      setMarketplaceTab(preservedKind)
    } else {
      setMarketplaceTab('installed', discoverKindToInstalledSubtab(preservedKind))
    }
  }, [])

  const placePill = useCallback((animate: boolean) => {
    const track = trackRef.current
    const pill = pillRef.current
    if (!track || !pill) return

    const activeSpace = latestSpaceRef.current
    const btn =
      activeSpace === 'discover'
        ? discoverRef.current
        : activeSpace === 'installed'
          ? installedRef.current
          : null

    if (!btn) {
      pill.dataset.visible = 'false'
      wasVisibleRef.current = false
      return
    }

    const trackRect = track.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    if (trackRect.width <= 0 || btnRect.width <= 0) {
      pill.dataset.visible = 'false'
      wasVisibleRef.current = false
      return
    }

    const styles = getComputedStyle(track)
    const layoutWidth = parseFloat(styles.width)
    const scaleX = layoutWidth > 0 ? trackRect.width / layoutWidth : 1
    const borderLeft = parseFloat(styles.borderLeftWidth) || 0
    const borderRight = parseFloat(styles.borderRightWidth) || 0
    const innerWidth = Math.max(0, trackRect.width / scaleX - borderLeft - borderRight)
    const targetLeft = Math.max(0, (btnRect.left - trackRect.left) / scaleX - borderLeft)
    const targetRight = Math.max(0, innerWidth - targetLeft - btnRect.width / scaleX)
    const prevLeft = parseFloat(pill.style.left)
    const instant =
      !pill.dataset.ready || !animate || !wasVisibleRef.current || Number.isNaN(prevLeft)

    if (instant) {
      pill.dataset.instant = 'true'
      delete pill.dataset.dir
      pill.style.left = `${targetLeft}px`
      pill.style.right = `${targetRight}px`
      void pill.offsetWidth
      delete pill.dataset.instant
      pill.dataset.ready = '1'
      pill.dataset.visible = 'true'
      wasVisibleRef.current = true
      return
    }

    if (Math.abs(targetLeft - prevLeft) > 0.5) {
      pill.dataset.dir = targetLeft > prevLeft ? 'right' : 'left'
    }
    pill.style.left = `${targetLeft}px`
    pill.style.right = `${targetRight}px`
    pill.dataset.visible = 'true'
    wasVisibleRef.current = true
  }, [])

  useLayoutEffect(() => {
    placePill(true)
  }, [space, placePill])

  useLayoutEffect(() => {
    placePill(false)
  }, [attentionCount, placePill])

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    let cancelled = false
    let rafId = 0

    const scheduleSync = () => {
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        if (!cancelled) placePill(false)
      })
    }

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null
    observer?.observe(track)
    if (discoverRef.current) observer?.observe(discoverRef.current)
    if (installedRef.current) observer?.observe(installedRef.current)

    void document.fonts?.ready?.then(() => {
      if (!cancelled) placePill(false)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(rafId)
      observer?.disconnect()
    }
  }, [placePill])

  const spaceAtClientX = (clientX: number): SegmentSpace => {
    const dBtn = discoverRef.current
    const iBtn = installedRef.current
    if (!dBtn || !iBtn) return 'discover'
    const dRect = dBtn.getBoundingClientRect()
    const iRect = iBtn.getBoundingClientRect()
    const dDist = Math.abs(clientX - (dRect.left + dRect.width / 2))
    const iDist = Math.abs(clientX - (iRect.left + iRect.width / 2))
    return dDist <= iDist ? 'discover' : 'installed'
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const targetBtn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-space]')
    if (!targetBtn) return
    const targetSpace = targetBtn.dataset.space as SegmentSpace
    if (targetSpace === 'installed') onPrefetchInstalled?.()
    trackRef.current?.setAttribute('data-pressed', 'true')
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      dragging: targetSpace === latestSpaceRef.current,
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Ignore environments without pointer capture support.
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    if (Math.abs(event.clientX - drag.startX) > 4) {
      drag.moved = true
      drag.dragging = true
    }
    if (!drag.dragging) return
    const next = spaceAtClientX(event.clientX)
    if (next === 'installed') onPrefetchInstalled?.()
    selectSpace(next)
  }

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>, commitClick: boolean) => {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    const wasMoved = drag.moved
    dragRef.current = null
    trackRef.current?.removeAttribute('data-pressed')
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release failures.
    }
    if (!commitClick) return
    if (wasMoved) {
      suppressClickRef.current = true
      requestAnimationFrame(() => {
        suppressClickRef.current = false
      })
      return
    }
    const el =
      typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(event.clientX, event.clientY)
        : (event.target as Element | null)
    const targetBtn = el?.closest<HTMLButtonElement>('[data-space]')
    if (targetBtn) {
      suppressClickRef.current = true
      requestAnimationFrame(() => {
        suppressClickRef.current = false
      })
      selectSpace(targetBtn.dataset.space as SegmentSpace)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    event.preventDefault()
    const next: SegmentSpace =
      event.key === 'Home'
        ? 'discover'
        : event.key === 'End'
          ? 'installed'
          : latestSpaceRef.current === 'discover'
            ? 'installed'
            : 'discover'
    if (next === 'installed') onPrefetchInstalled?.()
    selectSpace(next)
    ;(next === 'discover' ? discoverRef.current : installedRef.current)?.focus({
      preventScroll: true,
    })
  }

  return (
    <div
      ref={trackRef}
      className="mx-seg mx-seg--toolbar"
      role="tablist"
      aria-label={t('page.title')}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, true)}
      onPointerCancel={(e) => finishPointer(e, false)}
      onKeyDown={handleKeyDown}
    >
      <span ref={pillRef} className="mx-seg__pill" aria-hidden="true" />
      <button
        ref={discoverRef}
        type="button"
        role="tab"
        className="mx-seg__btn"
        data-space="discover"
        tabIndex={space === 'installed' ? -1 : 0}
        aria-selected={space === 'discover'}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          selectSpace('discover')
        }}
      >
        <span>{t('v2.spaces.discover')}</span>
      </button>
      <button
        ref={installedRef}
        type="button"
        role="tab"
        className="mx-seg__btn"
        data-space="installed"
        tabIndex={space === 'installed' ? 0 : -1}
        aria-selected={space === 'installed'}
        onMouseEnter={onPrefetchInstalled}
        onFocus={onPrefetchInstalled}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          selectSpace('installed')
        }}
      >
        <span>{t('v2.spaces.installed')}</span>
        {attentionCount > 0 && (
          <span
            className="mx-segcount"
            aria-label={t('redesign.installed.needsAttentionCount', { count: attentionCount })}
          >
            {attentionCount}
          </span>
        )}
      </button>
    </div>
  )
}

/** Header title row + single-row sticky toolbar (space switcher, shared kinds, search). */
export function MarketShellHeader({
  space,
  currentTab,
  activeKind,
  searchQuery,
  onSearchChange,
  searchCounts,
  importCount,
  disabled,
  onAddGithub,
  onAddLocal,
  onAddMcp,
  onImportAgents,
  onPublish,
  publishHintOpen,
  onPublishHintOpenChange,
  onPrefetchInstalled,
  onPrefetchYou,
}: {
  space: MarketSpace
  currentTab: MarketplaceTab
  activeKind: DiscoverKind
  searchQuery: string
  onSearchChange: (next: string) => void
  /** Present while actively searching in Discover: shows counts and hides zero-count kinds. */
  searchCounts: Record<DiscoverKind, number> | null
  importCount: number
  disabled: boolean
  onAddGithub: () => void
  onAddLocal: () => void
  onAddMcp: () => void
  onImportAgents: () => void
  onPublish: () => void
  publishHintOpen: boolean
  onPublishHintOpenChange: (open: boolean) => void
  onPrefetchInstalled?: () => void
  onPrefetchYou?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')
  const { hostId } = useHostScope()
  const { isMultiHost } = useMarketplaceScopeInfo()
  const cloudOff = useCloudOffHere()
  const canPublish = useCanPublishNow()
  const singleSummary = useAttentionSummary()
  const computerSummary = useComputerSummary(isMultiHost)
  const installedSummary = isMultiHost ? computerSummary : singleSummary
  const sentinelRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [stuck, setStuck] = useState(false)
  const [kindMenuOpen, setKindMenuOpen] = useState(false)
  const pendingSignInPublishRef = useRef(false)

  // Detect sticky engagement against the .k-mkt-scroll container so the full-bleed hairline shows only when stuck.
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel) return
    const scroller = sentinel.closest<HTMLElement>('.k-mkt-scroll')
    if (!scroller) return
    if (typeof IntersectionObserver !== 'undefined') {
      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0]
          if (!entry) return
          setStuck(!entry.isIntersecting && scroller.scrollTop > 0)
        },
        { root: scroller, threshold: 0 },
      )
      observer.observe(sentinel)
      return () => observer.disconnect()
    }
    const onScroll = () => setStuck(scroller.scrollTop > 60)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [])

  // Cmd+F (macOS) / Ctrl+F (Windows/Linux) focuses the Marketplace search input when the directory is active.
  useEffect(() => {
    if (space === 'you') return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.shiftKey || event.altKey) return
      if (!isMod(event) || event.key.toLowerCase() !== 'f') return
      const view = useViewStore.getState()
      if (view.settings.open || view.main.kind !== 'marketplace' || view.main.item) return
      const target = event.target as HTMLElement | null
      if (target?.closest('[data-terminal], .cm-editor, [data-overlay-layer]')) return
      const input = searchInputRef.current
      if (!input) return
      event.preventDefault()
      event.stopPropagation()
      input.focus()
      input.select()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [space])

  // Open the publish wizard as soon as sign-in completes after clicking Sign in inside the publish gate.
  useEffect(() => {
    if (canPublish && pendingSignInPublishRef.current) {
      pendingSignInPublishRef.current = false
      onPublishHintOpenChange(false)
      onPublish()
    }
  }, [canPublish, onPublish, onPublishHintOpenChange])

  const handleDirectSignIn = () => {
    if (hostId === null && !cloudOff) {
      void signIn()
      return
    }
    setMarketplaceTab('published')
  }

  const handleSignInAndPublish = () => {
    onPublishHintOpenChange(false)
    if (hostId === null && !cloudOff) {
      pendingSignInPublishRef.current = true
      void signIn()
      return
    }
    setMarketplaceTab('published')
  }

  const kindLabel = (id: DiscoverKind): string =>
    id === 'mcp' ? t('sections.mcp') : t(`page.tabs.${id}`)

  const selectKind = (id: DiscoverKind) => {
    setKindMenuOpen(false)
    if (space === 'installed') {
      setMarketplaceSubtab(discoverKindToInstalledSubtab(id))
    } else {
      setMarketplaceTab(id)
    }
  }

  const visibleKinds =
    space === 'discover' && searchCounts !== null
      ? MARKET_KINDS.filter((id) => id === 'all' || searchCounts[id] > 0)
      : MARKET_KINDS

  const effectiveKind: DiscoverKind =
    space === 'discover' &&
    searchCounts !== null &&
    activeKind !== 'all' &&
    searchCounts[activeKind] === 0
      ? 'all'
      : activeKind

  const activeKindDot =
    space === 'installed' ? kindDotTone(effectiveKind, installedSummary.byKind) : null
  const filled = searchQuery.length > 0
  const searchPlaceholder =
    space === 'installed' ? t('toolbar.filterInstalled') : t('toolbar.search')

  return (
    <>
      <div className="mx-top">
        <div className="mx-head__left">
          <h1 className="ui-as-page-title">{t('page.title')}</h1>
          <ScopeChip />
        </div>
        <div className="mx-head__right">
          <AddMenu
            disabled={disabled}
            importCount={importCount}
            onAddGithub={onAddGithub}
            onAddLocal={onAddLocal}
            onAddMcp={onAddMcp}
            onImportAgents={onImportAgents}
            onPublish={onPublish}
          />
          <AccountMenuButton
            active={space === 'you'}
            currentTab={currentTab}
            onPublish={onPublish}
            onSignIn={handleDirectSignIn}
            onPrefetch={onPrefetchYou}
          />
        </div>
      </div>

      <div ref={sentinelRef} className="mx-bar-sentinel" aria-hidden="true" />

      <div className="mx-toolbar" data-stuck={stuck ? 'true' : undefined}>
        <MarketSpaceSwitcher
          space={space}
          activeKind={activeKind}
          attentionCount={installedSummary.needsAttention}
          onPrefetchInstalled={onPrefetchInstalled}
        />

        {space !== 'you' && (
          <>
            <span className="mx-vr" aria-hidden="true" />

            <div
              className="mx-kinds mx-kinds--inline"
              role="group"
              aria-label={space === 'installed' ? t('v2.installedFilter') : t('v2.discoverFilter')}
            >
              {visibleKinds.map((id) => {
                const count = space === 'discover' && searchCounts ? searchCounts[id] : null
                const dot = space === 'installed' ? kindDotTone(id, installedSummary.byKind) : null
                return (
                  <button
                    key={id}
                    type="button"
                    className="mx-kind"
                    aria-pressed={effectiveKind === id}
                    data-dot={dot ?? undefined}
                    onClick={() => selectKind(id)}
                  >
                    <span>{kindLabel(id)}</span>
                    {count !== null && <small>{count}</small>}
                  </button>
                )
              })}
            </div>

            <div className="mx-kinds-drop">
              <Popover open={kindMenuOpen} onOpenChange={setKindMenuOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      className="mx-kind mx-kind--trigger"
                      aria-expanded={kindMenuOpen}
                      data-dot={activeKindDot ?? undefined}
                    />
                  }
                >
                  <span>{kindLabel(effectiveKind)}</span>
                  {space === 'discover' && searchCounts && (
                    <small>{searchCounts[effectiveKind]}</small>
                  )}
                  <Icon icon={ArrowDown01Icon} size={14} />
                </PopoverTrigger>
                <PopoverContent align="start" sideOffset={6} className="mx-menu">
                  <div
                    role="menu"
                    aria-label={
                      space === 'installed' ? t('v2.installedFilter') : t('v2.discoverFilter')
                    }
                  >
                    {visibleKinds.map((id) => {
                      const count = space === 'discover' && searchCounts ? searchCounts[id] : null
                      const dot =
                        space === 'installed' ? kindDotTone(id, installedSummary.byKind) : null
                      return (
                        <button
                          key={id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={effectiveKind === id}
                          className="mx-mi"
                          data-selected={effectiveKind === id || undefined}
                          onClick={() => selectKind(id)}
                        >
                          <span>{kindLabel(id)}</span>
                          {dot && (
                            <span className="mx-mi__dot" data-tone={dot} aria-hidden="true" />
                          )}
                          {count !== null && <span className="mx-mi__badge">{count}</span>}
                        </button>
                      )
                    })}
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            <div className="mx-search" data-filled={filled ? 'true' : undefined}>
              <span className="mx-search__ic" aria-hidden="true">
                <Icon icon={Search01Icon} size={14} />
              </span>
              <input
                ref={searchInputRef}
                type="text"
                role="searchbox"
                value={searchQuery}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                onChange={(event) => onSearchChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    if (searchQuery) onSearchChange('')
                    else event.currentTarget.blur()
                  }
                }}
              />
              {filled ? (
                <button
                  type="button"
                  className="mx-search__clear"
                  aria-label={tc('actions.clear')}
                  onClick={() => {
                    onSearchChange('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <Icon icon={Cancel01Icon} size={10} />
                </button>
              ) : (
                <kbd className="mx-search__kbd" aria-hidden="true">
                  {isMac ? '⌘F' : 'Ctrl+F'}
                </kbd>
              )}
            </div>
          </>
        )}
      </div>

      <SignInToPublishDialog
        open={publishHintOpen && !canPublish}
        onOpenChange={onPublishHintOpenChange}
        onSignIn={handleSignInAndPublish}
      />
    </>
  )
}
