// Installed's kind tabs, with one underline that slides to the selected tab.

import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketplaceInstalledTab } from '@renderer/stores/view'
import { INSTALLED_PANEL_ID, installedTabId } from './installed-common'

export interface InstalledTabItem {
  id: MarketplaceInstalledTab
  label: string
  /** Left out for a tab that lists nothing the user installed. */
  count?: number
  dot?: 'attention' | 'info'
}

const LINE_HEIGHT = 2
/** The line's own width in `.mk5-ktabs__line`. */
const LINE_WIDTH = 1000

export function InstalledTabs({
  tabs,
  selected,
  onSelect,
}: {
  tabs: readonly InstalledTabItem[]
  selected: MarketplaceInstalledTab
  onSelect: (next: MarketplaceInstalledTab) => void
}) {
  const { t } = useTranslation('marketplace')
  const list = useRef<HTMLDivElement | null>(null)
  const line = useRef<HTMLSpanElement | null>(null)
  const tabIds = tabs.map((tab) => tab.id).join()
  const placed = useRef<{ tab: MarketplaceInstalledTab; transform: string } | null>(null)

  // Slides only when another tab is selected; a first open, resize or new count moves it at once.
  const place = useCallback(() => {
    const tab = list.current?.querySelector<HTMLElement>(`[data-installed-tab="${selected}"]`)
    if (!tab || !line.current) return
    const top = tab.offsetTop + tab.offsetHeight - LINE_HEIGHT
    const transform = `translate(${tab.offsetLeft}px, ${top}px) scaleX(${tab.offsetWidth / LINE_WIDTH})`
    const previous = placed.current
    if (previous?.tab === selected && previous.transform === transform) return
    line.current.toggleAttribute('data-instant', previous === null || previous.tab === selected)
    line.current.style.transform = transform
    placed.current = { tab: selected, transform }
  }, [selected])

  useLayoutEffect(place)

  useEffect(() => {
    if (!list.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(list.current)
    for (const tab of list.current.querySelectorAll('[role="tab"]')) observer.observe(tab)
    return () => observer.disconnect()
  }, [place, tabIds])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const index = tabs.findIndex((tab) => tab.id === selected)
    const last = tabs.length - 1
    const target =
      event.key === 'ArrowRight'
        ? index === last
          ? 0
          : index + 1
        : event.key === 'ArrowLeft'
          ? index <= 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null
    const next = target === null ? undefined : tabs[target]
    if (!next) return
    event.preventDefault()
    onSelect(next.id)
    list.current?.querySelector<HTMLElement>(`[data-installed-tab="${next.id}"]`)?.focus()
  }

  return (
    <div
      ref={list}
      className="mk5-ktabs"
      role="tablist"
      aria-label={t('installedView.tabsLabel')}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          id={installedTabId(tab.id)}
          type="button"
          role="tab"
          className="mk5-ktab"
          data-installed-tab={tab.id}
          aria-selected={selected === tab.id}
          aria-controls={INSTALLED_PANEL_ID}
          tabIndex={selected === tab.id ? 0 : -1}
          onClick={() => onSelect(tab.id)}
        >
          <span className="mk5-ktab__label" data-label={tab.label}>
            {tab.label}
          </span>
          {tab.count !== undefined && <span className="mk5-ktab__n">{tab.count}</span>}
          {tab.dot && <span className="mk5-tab-dot" data-tone={tab.dot} />}
        </button>
      ))}
      <span ref={line} className="mk5-ktabs__line" aria-hidden="true" />
    </div>
  )
}
