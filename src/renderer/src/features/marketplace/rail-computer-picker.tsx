// Computer picker pinned at the foot of the Marketplace section rail (shown only with 2+ computers).
// Opens upward with the same rows as Settings' host picker, plus per-computer attention counts and
// a name filter from 9 computers up. Switching here changes the Marketplace only, never the sidebar.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Add01Icon,
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  filterRailComputers,
  orderRailComputers,
  RAIL_PICKER_FILTER_THRESHOLD,
} from '@shared/marketplace-computers'
import { splitHighlightSegments } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { useHostsStore } from '@renderer/stores/hosts'
import { useNeedsCountByHost } from './computer-summary'
import { useComputerStateLine } from './computer-text'
import { HostTile } from './host-tile'
import { useChosenComputerFacts, useComputerFacts, useMarketplaceScopeInfo } from './multi-host'

function HighlightedName({ name, query }: { name: string; query: string }) {
  if (!query.trim()) return <>{name}</>
  const segments = splitHighlightSegments(name, query)
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <mark key={index} className="mk4-hostmenu__mark">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  )
}

/** Pinned at the bottom of the Marketplace section rail when this client has 2+ computers. */
export function RailComputerFoot({
  compact,
  onAddComputer,
  onCloseOverlay,
}: {
  compact: boolean
  onAddComputer: () => void
  onCloseOverlay?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: ts } = useTranslation('settings')
  const { t: tc } = useTranslation('common')
  const { chosenHostId, hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const computers = useComputerFacts()
  const chosen = useChosenComputerFacts()
  const stateLine = useComputerStateLine()
  const keyFailed = useHostsStore((s) => s.status?.keyFailed === true)

  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const filterRef = useRef<HTMLInputElement>(null)

  const needsByHost = useNeedsCountByHost(hasMultipleComputers && open)
  const showFilter = computers.length >= RAIL_PICKER_FILTER_THRESHOLD

  const ordered = useMemo(
    () => orderRailComputers(computers, needsByHost),
    [computers, needsByHost],
  )
  const trimmedFilter = filter.trim()
  const visible = useMemo(
    () => (showFilter ? filterRailComputers(ordered, filter) : ordered),
    [showFilter, ordered, filter],
  )

  useEffect(() => {
    if (!open || !showFilter) return
    const frame = requestAnimationFrame(() => {
      filterRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open, showFilter])

  if (!hasMultipleComputers) return null

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) setFilter('')
  }

  const handleSelect = (hostId: string | null) => {
    selectHost(hostId)
    setOpen(false)
    setFilter('')
    onCloseOverlay?.()
  }

  const handleAdd = () => {
    setOpen(false)
    setFilter('')
    onCloseOverlay?.()
    onAddComputer()
  }

  const triggerButton = compact ? (
    <button
      type="button"
      className="mk4-footbtn mk4-footbtn--compact app-region-no-drag"
      data-open={open || undefined}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`${chosen.name} · ${t('computers.picker.switchComputer')}`}
    >
      <HostTile facts={chosen} size="xs" showDot />
    </button>
  ) : (
    <button
      type="button"
      className="mk4-footbtn app-region-no-drag"
      data-open={open || undefined}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`${chosen.name} · ${t('computers.picker.switchComputer')}`}
    >
      <HostTile facts={chosen} size="xs" showDot />
      <span className="mk4-footbtn__text">
        <b>{chosen.name}</b>
        <small>{stateLine(chosen)}</small>
      </span>
      <Icon icon={UnfoldMoreIcon} size={14} />
    </button>
  )

  return (
    <div className="mk4-railfoot" data-compact={compact || undefined}>
      <Popover open={open} onOpenChange={handleOpenChange}>
        {compact ? (
          <Tooltip>
            <TooltipTrigger render={<PopoverTrigger render={triggerButton} />} />
            <TooltipContent side="right" sideOffset={8}>
              {chosen.name}
            </TooltipContent>
          </Tooltip>
        ) : (
          <PopoverTrigger render={triggerButton} />
        )}
        <PopoverContent
          side={compact ? 'right' : 'top'}
          align={compact ? 'end' : 'start'}
          sideOffset={6}
          className="mk4-hostmenu"
        >
          {showFilter && (
            <label
              className="mk4-hostmenu__search"
              data-filled={trimmedFilter.length > 0 || undefined}
            >
              <Icon icon={Search01Icon} size={14} />
              <input
                ref={filterRef}
                type="search"
                value={filter}
                placeholder={t('computers.picker.findByName')}
                aria-label={t('computers.picker.findByName')}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
                  if (filter) {
                    event.stopPropagation()
                    setFilter('')
                  }
                }}
              />
              {filter && (
                <button
                  type="button"
                  className="mk4-hostmenu__clear"
                  aria-label={tc('actions.clear')}
                  onClick={() => {
                    setFilter('')
                    filterRef.current?.focus()
                  }}
                >
                  <Icon icon={Cancel01Icon} size={10} />
                </button>
              )}
            </label>
          )}
          <div
            role="menu"
            className="mk4-hostmenu__list"
            aria-label={t('computers.picker.switchComputer')}
          >
            {visible.length === 0 ? (
              <span className="mk4-hostmenu__empty">
                {t('computers.picker.noMatch', { query: trimmedFilter })}
              </span>
            ) : (
              visible.map((computer) => {
                const selected = computer.id === chosenHostId
                const away = !computer.thisComputer && !computer.online
                const needs = needsByHost.get(computer.id) ?? 0
                return (
                  <button
                    key={computer.id ?? 'local'}
                    type="button"
                    role="menuitemradio"
                    className="mk4-hostmenu__item"
                    data-rich=""
                    aria-checked={selected}
                    disabled={away}
                    onClick={() => handleSelect(computer.id)}
                  >
                    <span className="mk4-hostmenu__logo" aria-hidden="true">
                      <HostIcon platform={computer.platform} className="size-4" />
                    </span>
                    <span className="mk4-hostmenu__label">
                      <span className="mk4-hostmenu__name">
                        <HighlightedName name={computer.name} query={trimmedFilter} />
                      </span>
                      <small className="mk4-hostmenu__sub">{stateLine(computer)}</small>
                    </span>
                    {needs > 0 && (
                      <span className="mk4-badge" data-tone="attention">
                        {needs}
                      </span>
                    )}
                    {selected && (
                      <span className="mk4-hostmenu__check" aria-hidden="true">
                        <Icon icon={Tick02Icon} size={14} />
                      </span>
                    )}
                  </button>
                )
              })
            )}
            {!trimmedFilter && (
              <>
                <span className="mk4-hostmenu__sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="mk4-hostmenu__item"
                  disabled={keyFailed}
                  onClick={handleAdd}
                >
                  <Icon icon={Add01Icon} size={15} />
                  <span className="mk4-hostmenu__label">
                    <span className="mk4-hostmenu__name">
                      {ts('hosts.add.button', { defaultValue: t('computers.picker.addComputer') })}
                    </span>
                  </span>
                </button>
              </>
            )}
          </div>
          {trimmedFilter && (
            <div className="mk4-hostmenu__foot">
              {t('computers.picker.matchFootnote', {
                matched: visible.length,
                total: ordered.length,
                query: trimmedFilter,
              })}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}
