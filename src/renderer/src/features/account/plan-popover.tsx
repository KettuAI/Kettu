import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { DragDropProvider, PointerSensor, type DragEndEvent } from '@dnd-kit/react'
import { isSortable } from '@dnd-kit/react/sortable'
import { ArrowRight01Icon, PieChartIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { refreshExternalQuotas, toggleExternalSourceInRing } from '@renderer/stores/external-quotas'
import { movePlanCard, usePlanCardOrder } from '@renderer/stores/plan-order'
import { setUsageView } from '@renderer/stores/usage'
import { ONLINE_HOSTS, openUsage, useViewStore } from '@renderer/stores/view'
import {
  useActiveHostWorkspace,
  useHostName,
  useShownHostAgents,
  useWindowHost,
  useWindowHosts,
} from '@renderer/stores/window-host'
import { fullWidthCards, popoverCards, type PlanCard } from './model'
import { PlanLimitCard } from './plan-limit-card'
import { readLimits, useReconciledPlanCards } from './plan-cards-data'

/** The popover's buttons that arrow keys step through: the cards and Open Usage. */
const NAVIGABLE = 'button:not([role="radio"]):not([role="switch"])'
const PLAN_CARD_SENSORS = [PointerSensor]

/** Every account's plan cards on an inset panel, then Open Usage. */
export function PlanPopover({
  currentKey,
  close,
}: {
  currentKey: string | null
  close: () => void
}) {
  const { t } = useTranslation(['sidebar', 'usage'])
  const now = useNow()
  const { nativeCards: cards, externalSections } = useReconciledPlanCards(now)
  const current = cards.find((card) => card.key === currentKey) ?? null
  const order = usePlanCardOrder(useShownHostAgents())
  const [draggedCards, setDraggedCards] = useState<PlanCard[] | null>(null)
  const shown = draggedCards ?? popoverCards(cards, current, order)
  const wide = fullWidthCards(shown)
  const sortable = shown.length > 1
  const sortHint = useId()
  const [announcement, setAnnouncement] = useState('')
  const windowHost = useWindowHost()
  const activeWorkspace = useActiveHostWorkspace()
  const windowHostList = useWindowHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostName = useHostName()
  const shownKey = windowHostList.map((id) => id ?? '').join('\n')
  useEffect(() => {
    readLimits()
    for (const id of windowHostList) {
      void refreshExternalQuotas(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey])
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(NAVIGABLE)?.focus({ preventScroll: true })
  }, [])

  const open = () => {
    close()
    setUsageView('quota')
    openUsage()
  }
  const moveCard = (from: number, to: number) => {
    if (from === to || !shown[from] || !shown[to]) return
    movePlanCard(
      shown.map((card) => card.key),
      from,
      to,
    )
    setAnnouncement(t('account.cardMoved', { name: shown[from].name, position: to + 1 }))
  }
  const finishDrag = (event: DragEndEvent) => {
    setDraggedCards(null)
    const source = event.operation.source
    if (!event.canceled && isSortable(source)) moveCard(source.initialIndex, source.index)
  }
  // Arrow keys move through the cards and the rows under them, in order; the Used / Left switch
  // keeps its own arrow keys.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    if (!step || draggedCards || (event.target as HTMLElement).closest('[role="radiogroup"]'))
      return
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>(NAVIGABLE) ?? [])]
    const at = buttons.indexOf(document.activeElement as HTMLElement)
    if (event.altKey) {
      if (!sortable || at < 0 || at >= shown.length) return
      event.preventDefault()
      moveCard(at, at + step)
      const button = buttons[at]
      requestAnimationFrame(() => button.focus())
      return
    }
    const next = buttons[(at + step + buttons.length) % buttons.length]
    if (!next) return
    event.preventDefault()
    next.focus()
  }

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t('account.limits')}
      onKeyDown={onKeyDown}
      className="kettu-plan-pop"
    >
      <div className="kettu-plan-pop__head">
        <span>{t('account.limits')}</span>
        <span className="kettu-plan-pop__host">
          {windowHost.kind === 'all'
            ? activeWorkspace
              ? activeWorkspace.name
              : t(hostFilter === ONLINE_HOSTS ? 'hosts.online' : 'hosts.all')
            : hostName(windowHost.hostId)}
        </span>
        <LimitViewSwitch />
      </div>
      {sortable && (
        <span id={sortHint} className="sr-only">
          {t('account.reorderCards')}
        </span>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      <div className="relative overflow-hidden rounded-[calc(var(--radius)*5/3)] scroll-fade-y-overlay [--scroll-fade-bg:var(--menu-well)]">
        <div className="kettu-plan-pop__well [scroll-timeline:--scroll-fade-y_y]">
          {shown.length > 0 && (
            <DragDropProvider
              sensors={PLAN_CARD_SENSORS}
              onDragStart={() => setDraggedCards(shown)}
              onDragEnd={finishDrag}
            >
              <div className="grid grid-cols-2 gap-1">
                {shown.map((card, index) => (
                  <PlanLimitCard
                    key={card.key}
                    card={card}
                    index={index}
                    fullWidth={wide[index]}
                    sortHint={sortable ? sortHint : undefined}
                    dragging={draggedCards !== null}
                    onOpen={open}
                  />
                ))}
              </div>
            </DragDropProvider>
          )}
          {externalSections.map((section) => {
            const extWide = fullWidthCards(section.cards)
            return (
              <div
                key={section.prefKey}
                className={cn(
                  'flex flex-col gap-1',
                  shown.length > 0 && 'mt-2 border-t border-(--border-subtle) pt-2',
                )}
              >
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="min-w-0 truncate text-badge font-medium text-tertiary">
                    {section.title}
                  </span>
                  {!section.autoInRing && (
                    <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-badge text-tertiary select-none">
                      <span>{t('usage:quota.external.ringShort')}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={section.inRing}
                        aria-label={t('usage:quota.external.includeInRingAria', {
                          source: section.title,
                        })}
                        className="kettu-plan-pop__switch"
                        onClick={() => toggleExternalSourceInRing(section.prefKey)}
                      />
                    </label>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {section.cards.map((card, index) => (
                    <PlanLimitCard
                      key={card.key}
                      card={card}
                      index={index}
                      fullWidth={extWide[index]}
                      dragging={false}
                      onOpen={open}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>
      <button type="button" onClick={open} className="kettu-plan-pop__row">
        <Icon icon={PieChartIcon} size={16} />
        <span className="min-w-0 flex-1 truncate">{t('account.openUsage')}</span>
        <Icon icon={ArrowRight01Icon} size={14} />
      </button>
    </div>
  )
}
