// Sidebar footer card and attached details popover for cross-computer updates.
// Shares the summary title, sub line, and per-program details with Settings > Computers.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  dismissFleetBanner,
  resetFleetCompleted,
  restartLocalToFinish,
  startFleetUpdateAllWithHarnesses,
  type FleetSidebarState,
} from '@renderer/stores/fleet-updates'
import { openReleaseNotes, useUpdatesStore } from '@renderer/stores/updates'
import { openSettings } from '@renderer/stores/view'
import { deriveFleetViewModel, type FleetViewModel } from './fleet-view-model'
import { CARD_BUTTON } from './update-actions'
import { UpdateMark } from './update-parts'

const BESIDE_SIDEBAR = 18
const DONE_AUTO_HIDE_MS = 3500
const MINUTE = 60_000

/** Single sidebar card for cross-computer updates, opening a per-program details popover beside it. */
export function FleetSidebarCard({ fleet }: { fleet: FleetSidebarState }) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const listAsked = useUpdatesStore((s) => s.listAsked)
  const asked = useRef(listAsked)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE

  useEffect(() => {
    if (listAsked === asked.current) return
    asked.current = listAsked
    setOpen(true)
  }, [listAsked])

  const view = deriveFleetViewModel(fleet, { now, t })

  // Auto-settle the completion state after a short moment so it fades out cleanly.
  useEffect(() => {
    if (view.state !== 'done' || open) return
    const timer = setTimeout(resetFleetCompleted, DONE_AUTO_HIDE_MS)
    return () => clearTimeout(timer)
  }, [view.state, open])

  let icon: ReactNode
  let titleNode: ReactNode = view.title
  let action: ReactNode = null
  let below: ReactNode = null
  let onClose: (() => void) | undefined
  let attentionRing = false

  switch (view.state) {
    case 'available': {
      const onlyHarness = view.programs.length === 1 && view.programs[0]?.agentId != null
      icon = onlyHarness ? (
        <span className="relative flex size-6 shrink-0 items-center justify-center">
          <UpdateMark agentId={view.programs[0]!.agentId} size={22} />
        </span>
      ) : (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-(--control-on) px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            {view.programs.length}
          </span>
        </span>
      )
      action = (
        <Button
          size="xs"
          onClick={(event) => {
            event.stopPropagation()
            void startFleetUpdateAllWithHarnesses()
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.updateAll')}
        </Button>
      )
      onClose = () => dismissFleetBanner(fleet.combined.dismissKey, true)
      break
    }

    case 'updating':
      icon = <TurnDots phase="working" className="size-3.5" />
      below = (
        <div className="relative h-0.75 w-full overflow-hidden rounded-full bg-border-default">
          <div
            className="h-full rounded-full bg-(--control-on) transition-[width] duration-(--duration-morph)"
            style={{ width: `${Math.max(6, view.progressPercent)}%` }}
          />
        </div>
      )
      break

    case 'attention':
      attentionRing = !view.onlyRestartSelf
      icon = view.onlyRestartSelf ? (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-(--control-on) px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            1
          </span>
        </span>
      ) : (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid size-3.5 place-items-center rounded-full bg-(--attention-dot) text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)]">
            !
          </span>
        </span>
      )
      if (!view.onlyRestartSelf) {
        titleNode = (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--attention-dot)" />
            <span className="truncate">{view.title}</span>
          </span>
        )
      }
      action = view.onlyRestartSelf ? (
        <Button
          size="xs"
          onClick={(event) => {
            event.stopPropagation()
            restartLocalToFinish()
          }}
          className={CARD_BUTTON}
        >
          {t('app.restart')}
        </Button>
      ) : (
        <Button
          size="xs"
          variant="outline"
          onClick={(event) => {
            event.stopPropagation()
            openSettings('hosts')
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.openComputers')}
        </Button>
      )
      onClose = () => dismissFleetBanner(fleet.combined.dismissKey, true)
      break

    default:
      icon = (
        <span className="grid size-5.5 shrink-0 place-items-center rounded-full bg-(--success-tint) text-success">
          <Glyph icon={Tick02Icon} size={12} />
        </span>
      )
      onClose = resetFleetCompleted
      break
  }

  return (
    <ProtectedSurface surface="update" elevated={view.state !== 'done'}>
      <Popover open={open} onOpenChange={setOpen}>
        <div
          ref={cardRef}
          role="group"
          aria-label={view.title}
          data-update-card=""
          className={cn(
            'group/card relative rounded-xl bg-(--shell-card) transition-shadow duration-(--duration-fast)',
            attentionRing
              ? 'ring-1 ring-(--attention) shadow-(--shell-card-shadow)'
              : open
                ? 'shadow-(--shell-card-shadow-hover)'
                : 'shadow-(--shell-card-shadow) hover:shadow-(--shell-card-shadow-hover)',
          )}
        >
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t('fleet.details')}
                className="absolute inset-0 rounded-xl outline-none focus-visible:focus-ring"
              />
            }
          />
          <div className="pointer-events-none relative flex min-h-11 items-center gap-2.5 py-2 pr-2 pl-2.5">
            <span className="pointer-events-auto relative flex shrink-0">{icon}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-control font-medium text-(--shell-ink)">
                {titleNode}
              </span>
              <span className="truncate text-small text-(--shell-muted)">{view.sub}</span>
            </span>
            {action && <span className="pointer-events-auto relative flex shrink-0">{action}</span>}
          </div>
          {below && <div className="relative px-2.5 pb-2.25">{below}</div>}
          {onClose && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="icon-xs"
                    aria-label={t('close')}
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose()
                    }}
                    className="absolute -top-1.5 -right-1.5 z-10 size-4.5 rounded-full bg-(--shell-card) text-(--shell-faint) opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:text-(--shell-ink) focus-visible:opacity-100 no-hover:opacity-100 [&_svg:not([class*=size-])]:size-3"
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={12} />
              </TooltipTrigger>
              <TooltipContent>{t('close')}</TooltipContent>
            </Tooltip>
          )}
        </div>

        <PopoverContent
          anchor={cardRef}
          side="right"
          align="end"
          sideOffset={BESIDE_SIDEBAR}
          className="w-92.5 max-w-[calc(100vw-2rem)] gap-0 overflow-hidden p-0"
        >
          <FleetReviewPopover fleet={fleet} view={view} onClose={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
    </ProtectedSurface>
  )
}

function FleetReviewPopover({
  fleet,
  view,
  onClose,
}: {
  fleet: FleetSidebarState
  view: FleetViewModel
  onClose: () => void
}) {
  const { t } = useTranslation('updates')
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const kettuProgram = view.programs.find((p) => p.id === 'kettu') ?? null
  const highestTargetVersion = kettuProgram?.version ?? fleet.summary.highestTargetVersion

  return (
    <div className="flex flex-col">
      <div className="flex items-center px-3 py-2.5 shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-subtle)]">
        <PopoverTitle className="flex flex-1 items-center gap-2 text-control leading-4 font-semibold">
          {view.state === 'updating' && <TurnDots phase="working" />}
          {view.title}
        </PopoverTitle>
        <div className="flex items-center gap-2.5">
          {highestTargetVersion && kettuProgram && (
            <button
              type="button"
              onClick={() => {
                onClose()
                openReleaseNotes({
                  version: highestTargetVersion,
                  fromVersion:
                    currentVersion && currentVersion !== highestTargetVersion
                      ? currentVersion
                      : null,
                  context: 'about',
                })
              }}
              className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
            >
              {t('whatsNew')}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onClose()
              openSettings('hosts')
            }}
            className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
          >
            {t('fleet.openSettings')}
          </button>
        </div>
      </div>

      {view.programs.length > 0 && (
        <ul className="max-h-80 divide-y divide-border-subtle overflow-y-auto">
          {view.programs.map((program) => (
            <li key={program.id} className="flex items-center gap-2.5 px-3 py-2.25 text-control">
              <UpdateMark agentId={program.agentId} size={18} />
              <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="truncate font-medium text-primary">{program.name}</span>
                {program.version && (
                  <span className="shrink-0 font-mono text-caption text-tertiary tabular">
                    {program.version}
                  </span>
                )}
              </div>
              <span className="max-w-36 shrink-0 truncate text-small text-tertiary">
                {program.hosts.join(t('fleet.hostSeparator'))}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between gap-2 bg-subtle px-3 py-2.25 shadow-[inset_0_var(--hairline)_0_var(--border-subtle)]">
        <span className="truncate text-caption text-tertiary">{view.sub}</span>
        {view.onlyRestartSelf ? (
          <Button
            size="xs"
            onClick={() => {
              onClose()
              restartLocalToFinish()
            }}
            className={CARD_BUTTON}
          >
            {t('app.restart')}
          </Button>
        ) : view.state === 'available' ? (
          <Button
            size="xs"
            onClick={() => {
              onClose()
              void startFleetUpdateAllWithHarnesses()
            }}
            className={CARD_BUTTON}
          >
            {t('fleet.updateAll')}
          </Button>
        ) : view.state === 'attention' ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              onClose()
              openSettings('hosts')
            }}
            className={CARD_BUTTON}
          >
            {t('fleet.openComputers')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
