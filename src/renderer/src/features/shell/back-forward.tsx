import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft01Icon, ArrowRight01Icon, Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  back,
  forward,
  goToPlace,
  HISTORY_SHORTCUTS,
  historyPlaces,
  showHistory,
} from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { formatShortcut } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useViewStore, type HistoryPlace } from '@renderer/stores/view'
import { PlaceIcon, PlaceTitle } from './place'
import { placeAgo, usePlaceTitle } from './place-title'
import { TITLE_BUTTON } from './title-button'
import { useWindowAction } from './window-actions'

// How long Back or Forward is held before it lists its places, as a browser's does.
const HOLD_MS = 450
// The places a button's menu lists; Show all history has the rest.
const MENU_PLACES = 12

type Direction = 'back' | 'forward'

/** Back and Forward through the places the window showed. */
export function BackForward() {
  return (
    <>
      <HistoryButton direction="back" />
      <HistoryButton direction="forward" />
    </>
  )
}

function HistoryButton({ direction }: { direction: Direction }) {
  const { t } = useTranslation('shell')
  const enabled = useViewStore((s) => s.history[direction].length > 0)
  const [menu, setMenu] = useState(false)
  const [tip, setTip] = useState(false)
  const id = useId()
  const hold = useRef<ReturnType<typeof setTimeout>>(undefined)
  // Set when a press opened or closed the menu, so its click does not also step.
  const held = useRef(false)
  const label = direction === 'back' ? t('topBar.back') : t('topBar.forward')
  const glyph = direction === 'back' ? ArrowLeft01Icon : ArrowRight01Icon
  const draw = useWindowAction()
  const release = () => clearTimeout(hold.current)
  useEffect(() => () => clearTimeout(hold.current), [])
  return (
    <DropdownMenu
      open={menu}
      triggerId={id}
      // A press steps; holding, a right click or the arrow keys list the places.
      onOpenChange={(open, details) => {
        if (!open || details.reason !== 'trigger-press') setMenu(open)
      }}
    >
      <Tooltip open={tip && !menu} onOpenChange={setTip}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              id={id}
              render={
                draw(
                  <button
                    type="button"
                    aria-label={label}
                    disabled={!enabled}
                    data-history={direction}
                    className={TITLE_BUTTON}
                    onPointerDown={(event) => {
                      held.current = menu
                      if (event.button !== 0 || menu) return
                      hold.current = setTimeout(() => {
                        held.current = true
                        setMenu(true)
                      }, HOLD_MS)
                    }}
                    onPointerUp={release}
                    onPointerLeave={release}
                    onClick={() => {
                      if (held.current) held.current = false
                      else if (direction === 'back') back()
                      else forward()
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      release()
                      setMenu(true)
                    }}
                  />,
                  { id: direction, place: 'left', label, disabled: !enabled },
                  (size = 19) => <Icon icon={glyph} size={size} stroke={1.6} />,
                ).button
              }
            />
          }
        >
          {/* 尖括号在 24×24 网格内仅占 50% 高度，放大至 19px 并按比例收细描边至 1.6 以与同排 16px 图标等重。 */}
          <Icon icon={glyph} size={19} stroke={1.6} />
        </TooltipTrigger>
        {/* The keys follow the name as plain text, a space after it, outside its truncation. */}
        <TooltipContent
          side="bottom"
          align="start"
          alignOffset={-8}
          className="gap-0 px-2.25 py-1.5"
        >
          <Destination direction={direction} label={label} />
          <span className="shrink-0 whitespace-pre opacity-60">
            {` ${formatShortcut(HISTORY_SHORTCUTS[direction])}`}
          </span>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" alignOffset={-8} className="w-82.5">
        <PlacesMenu direction={direction} label={label} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Where the button goes: "Back to" the place it shows, or its plain name without one. */
function Destination({ direction, label }: { direction: Direction; label: string }) {
  const place = useViewStore((s) => historyPlaces(s.history, direction)[0]?.place)
  return place ? <DestinationName direction={direction} place={place} /> : <span>{label}</span>
}

function DestinationName({ direction, place }: { direction: Direction; place: HistoryPlace }) {
  const { t } = useTranslation('shell')
  const title = usePlaceTitle(place)
  return (
    <span className="min-w-0 truncate">
      <Trans
        t={t}
        i18nKey={direction === 'back' ? 'topBar.backTo' : 'topBar.forwardTo'}
        components={{ title: <b className="font-semibold">{title}</b> }}
      />
    </span>
  )
}

/** The places a button can go to, newest first, then the whole history. */
function PlacesMenu({ direction, label }: { direction: Direction; label: string }) {
  const { t } = useTranslation('shell')
  const history = useViewStore((s) => s.history)
  const steps = historyPlaces(history, direction).slice(0, MENU_PLACES)
  const now = useNow()
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="h-6.5 text-small text-tertiary">{label}</DropdownMenuLabel>
        {steps.map((step, i) => (
          <DropdownMenuItem key={i} onClick={() => goToPlace(direction, step)}>
            <PlaceIcon place={step.place} />
            <PlaceTitle place={step.place} className="min-w-0 truncate" />
            <DropdownMenuShortcut className="text-hint">
              {placeAgo(step.at, now)}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => showHistory(true)}>
        <span aria-hidden className="grid size-4 shrink-0 place-items-center text-icon">
          <Icon icon={Clock01Icon} size={15} />
        </span>
        {t('history.showAll')}
        <DropdownMenuShortcut className="text-small">
          {formatShortcut(HISTORY_SHORTCUTS.all)}
        </DropdownMenuShortcut>
      </DropdownMenuItem>
    </>
  )
}
