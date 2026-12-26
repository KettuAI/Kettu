// The Marketplace's places in the title row: Discover and the kinds, then Installed and
// Publish, the search field and Add. It is the same on every page, so nothing on it ever moves.

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import {
  Cancel01Icon,
  PackageIcon,
  PlusSignIcon,
  Search01Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SortableMarketCategory } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { TopBar } from '@renderer/features/shell/top-bar'
import { pageIcon } from '@renderer/features/sidebar/sidebar-pages'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { rowGlide } from '@renderer/lib/row-glide'
import { useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import { KIND_ORDER } from './market-kinds'
import { SteadyWord } from './market-ui'

const glideNav = rowGlide('.mkt-nav > button', '[aria-current="page"]')

export interface MarketNavHandle {
  focusSearch: () => void
}

/** The places in their order, with the word each has in the row. */
const PLACES: readonly ('all' | SortableMarketCategory)[] = ['all', ...KIND_ORDER]

export function MarketNav({
  ref,
  active,
  query,
  onQueryChange,
  onSelect,
  showPublishing,
  disabled,
  installedNeeds,
  publishNeeds,
  onAdd,
  onPrefetchInstalled,
  onPrefetchPublish,
}: {
  ref?: Ref<MarketNavHandle>
  /** The place shown as current; null while search results are shown for every kind. */
  active: MarketplaceTab | null
  query: string
  onQueryChange: (next: string) => void
  onSelect: (tab: MarketplaceTab) => void
  showPublishing: boolean
  disabled: boolean
  /** Things in Installed that wait for the user. */
  installedNeeds: number
  /** Drafts sent back, and feedback nobody answered. */
  publishNeeds: number
  onAdd: () => void
  onPrefetchInstalled?: () => void
  onPrefetchPublish?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')
  const phone = usePhoneWindow()
  const input = useRef<HTMLInputElement>(null)
  const nav = useRef<HTMLElement>(null)
  // Where the row has no room for the field, a click on its mark puts it over the places.
  const [finding, setFinding] = useState(false)

  const navRef = useCallback((element: HTMLElement | null) => {
    nav.current = element
    return glideNav(element)
  }, [])

  const focusSearch = useCallback(() => {
    setFinding(true)
    requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.select()
    })
  }, [])
  useImperativeHandle(ref, () => ({ focusSearch }), [focusSearch])

  useEffect(() => {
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
  }, [focusSearch])

  // In a narrow window the places scroll; the current one stays in sight.
  useEffect(() => {
    const row = nav.current
    const current = row?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!row || !current || row.scrollWidth <= row.clientWidth) return
    row.scrollLeft = Math.max(0, current.offsetLeft + current.offsetWidth - row.clientWidth + 16)
  }, [active])

  const word = (tab: MarketplaceTab): string => {
    if (tab === 'all') return t('market.nav.discover')
    if (tab === 'installed') return t('market.nav.installed')
    if (tab === 'published') return t('market.nav.publish')
    return t(`market.kinds.${tab}`)
  }

  const place = (
    tab: MarketplaceTab,
    more?: { icon: IconSvgElement; badge: number; onPrefetch?: () => void },
  ): ReactNode => (
    <button
      key={tab}
      type="button"
      data-market-tab={tab}
      aria-current={active === tab ? 'page' : undefined}
      aria-label={more ? (more.badge > 0 ? `${word(tab)} · ${more.badge}` : word(tab)) : undefined}
      onClick={() => {
        setFinding(false)
        onSelect(tab)
      }}
      onMouseEnter={more?.onPrefetch}
      onFocus={more?.onPrefetch}
    >
      {more && <Icon icon={more.icon} size={16} />}
      <SteadyWord>{word(tab)}</SteadyWord>
      {more && more.badge > 0 && (
        <i className="mkt-badge">{more.badge > 99 ? '99+' : more.badge}</i>
      )}
    </button>
  )

  const row = (
    <>
      <span className="mkt-name">
        <Icon icon={pageIcon('marketplace')} size={16} />
        <span>{t('page.title')}</span>
      </span>
      <nav ref={navRef} className="mkt-nav" aria-label={t('page.title')}>
        {PLACES.map((tab) => place(tab))}
        <hr />
        {place('installed', {
          icon: PackageIcon,
          badge: installedNeeds,
          onPrefetch: onPrefetchInstalled,
        })}
        {showPublishing &&
          place('published', {
            icon: Upload04Icon,
            badge: publishNeeds,
            onPrefetch: onPrefetchPublish,
          })}
      </nav>
      <button
        type="button"
        className="mkt-iconfind"
        aria-label={t('market.nav.search')}
        onClick={focusSearch}
      >
        <Icon icon={Search01Icon} size={15} />
      </button>
      <label className="mkt-find" data-filled={query ? '' : undefined}>
        <Icon icon={Search01Icon} size={14} />
        <input
          ref={input}
          type="search"
          value={query}
          placeholder={t('market.nav.search')}
          aria-label={t('page.search')}
          onChange={(event) => onQueryChange(event.target.value)}
          onBlur={() => {
            if (!query) setFinding(false)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.stopPropagation()
            if (query) onQueryChange('')
            else event.currentTarget.blur()
            setFinding(false)
          }}
        />
        {query ? (
          <button
            type="button"
            className="mkt-find__clear"
            aria-label={tc('actions.clear')}
            // Keeps the field's focus, so what is typed next goes into it.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onQueryChange('')}
          >
            <Icon icon={Cancel01Icon} size={11} />
          </button>
        ) : (
          <kbd aria-hidden="true">{formatShortcut('Mod+F')}</kbd>
        )}
      </label>
      <button
        type="button"
        className="mkt-add"
        disabled={disabled}
        title={t('market.nav.addHint')}
        aria-label={t('market.nav.add')}
        onClick={onAdd}
      >
        <Icon icon={PlusSignIcon} size={14} />
        <span>{t('market.nav.add')}</span>
      </button>
    </>
  )

  // A phone has no title row of its own, so the places are the first row of the page.
  if (phone) {
    return (
      <div className="@container/top-bar shrink-0">
        <div className="mkt-top mkt-top--phone" data-find={finding || undefined}>
          {row}
        </div>
      </div>
    )
  }
  return (
    <TopBar className="pr-2.5">
      <div className="@container/top-bar min-w-0 flex-1">
        <div className="mkt-top" data-find={finding || undefined}>
          {row}
        </div>
      </div>
    </TopBar>
  )
}
