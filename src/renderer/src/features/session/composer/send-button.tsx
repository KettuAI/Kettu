import { useRef, useState, type PointerEvent } from 'react'
import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { ArrowUp02Icon, Clock01Icon, FlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RunningSend } from '@shared/settings'
import { Trans } from '@renderer/components/trans'
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { formatShortcut } from '@renderer/lib/platform'
import { Glyph } from '@renderer/features/shell/glyph'
import { TurnDots } from '../turn-dots'
import { formatStopSessionHint, useStopSessionShortcut } from '../stop-session-shortcut'
import { DESCRIBED_ROW, ItemText } from './menu-parts'
import { SendFace } from './send-face'
import { isStopGuarded } from './stop-guard'

// Held this long, the Send button offers Send now beside Queue it.
const HOLD_MS = 450

/**
 * Send, as the Chat Composer draws it: a round 28 px button, in the primary button's tint once
 * there is something to send and quiet gray while there is not.
 */
export function SendButton({
  disabled,
  busy = false,
  waits = false,
  label,
  onClick,
  className,
}: {
  disabled: boolean
  busy?: boolean
  /** Pressed already: the message in the box goes by itself once it can. */
  waits?: boolean
  label: string
  onClick?: () => void
  className?: string
}) {
  return (
    <SendFace
      state={busy || waits ? 'sending' : 'send'}
      aria-label={label}
      aria-busy={busy || waits || undefined}
      disabled={disabled || busy}
      onClick={waits ? undefined : onClick}
      className={className}
    >
      {busy ? (
        <TurnDots phase="working" />
      ) : waits ? (
        <Spinner aria-hidden role={undefined} aria-label={undefined} />
      ) : (
        <ArrowUpGlyph />
      )}
    </SendFace>
  )
}

/** The Chat Composer's own arrow, so Send reads the same on every composer. */
function ArrowUpGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 5.5V19"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M18 11C18 11 13.5811 5.00001 12 5C10.4188 4.99999 6 11 6 11"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Continue in Send's place, while the box is empty after a turn that stopped early. */
export function ContinueButton({
  busy,
  label,
  onClick,
}: {
  busy: boolean
  label: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      {/* Keep a stable wrapper so hovering still opens the tooltip while the button is disabled. */}
      <TooltipTrigger render={<span className="kettu-send-wrap" />}>
        <SendFace
          state={busy ? 'continuing' : 'continue'}
          data-continue=""
          aria-label={label}
          aria-busy={busy || undefined}
          disabled={busy}
          onClick={onClick}
        >
          {busy ? (
            <TurnDots phase="working" />
          ) : (
            <svg viewBox="0 0 16 16" aria-hidden>
              <path
                d="M5.5 4.2v7.6a.7.7 0 0 0 1.07.6l6-3.8a.7.7 0 0 0 0-1.2l-6-3.8a.7.7 0 0 0-1.07.6Z"
                fill="currentColor"
              />
            </svg>
          )}
        </SendFace>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Stop while a turn runs and the box is empty, in ink; Esc does the same. */
export function StopButton({
  onStop,
  stopping = false,
}: {
  onStop: () => void
  stopping?: boolean
}) {
  const { t } = useTranslation(['composer', 'session'])
  const stopSession = useStopSessionShortcut()
  const stopShortcutHint = formatStopSessionHint(stopSession, t('prompt.doubleEscShortcut'))
  const stoppingLabel = t('session:status.stopping')
  return (
    <Tooltip>
      {/* Keep a stable wrapper so hovering still opens the tooltip while the button is disabled. */}
      <TooltipTrigger render={<span className="kettu-send-wrap" />}>
        <SendFace
          state={stopping ? 'stopping' : 'stop'}
          aria-label={stopping ? stoppingLabel : t('prompt.stop')}
          aria-busy={stopping || undefined}
          data-stop=""
          data-stopping={stopping ? '' : undefined}
          disabled={stopping}
          onClick={() => {
            if (stopping || isStopGuarded()) return
            onStop()
          }}
        >
          {stopping ? (
            <Spinner aria-hidden role={undefined} aria-label={undefined} />
          ) : (
            <svg viewBox="0 0 16 16" aria-hidden>
              <rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor" />
            </svg>
          )}
        </SendFace>
      </TooltipTrigger>
      <TooltipContent>
        {stopping ? (
          stoppingLabel
        ) : stopShortcutHint ? (
          <Trans
            t={t}
            i18nKey="prompt.stopTooltip"
            values={{ shortcut: stopShortcutHint }}
            components={{ shortcut: <span className="opacity-60" /> }}
          />
        ) : (
          t('prompt.stop')
        )}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Send while a turn runs and the box holds a message: it queues or steers by setting. Where the
 * agent takes messages into a running turn, holding it offers the other action; the keys do the
 * same without the menu.
 */
export function QueueButton({
  steering,
  steerDefault,
  quickReply = false,
  defaultMode,
  queueKey,
  steerKey,
  onQueue,
  onSteer,
  onQuickReply,
}: {
  steering: boolean
  steerDefault: boolean
  quickReply?: boolean
  defaultMode?: RunningSend
  queueKey: string
  steerKey: string
  onQueue: () => void
  onSteer: () => void
  onQuickReply?: () => void
}) {
  const { t } = useTranslation('composer')
  const anchor = useRef<HTMLButtonElement>(null)
  const timer = useRef<number | undefined>(undefined)
  // The press that opened the menu, whose click must not send the message.
  const held = useRef(false)
  const [open, setOpen] = useState(false)
  const resolvedMode: RunningSend = !steering
    ? 'queue'
    : defaultMode === 'quickReply' && quickReply && onQuickReply
      ? 'quickReply'
      : defaultMode === 'steer' || (defaultMode === undefined && steerDefault)
        ? 'steer'
        : defaultMode === 'quickReply'
          ? 'steer'
          : 'queue'

  const release = () => window.clearTimeout(timer.current)
  const press = (event: PointerEvent) => {
    held.current = false
    if (!steering || event.button !== 0) return
    timer.current = window.setTimeout(() => {
      held.current = true
      setOpen(true)
    }, HOLD_MS)
  }

  const queueItem = {
    key: 'queue',
    icon: Clock01Icon,
    name: t('prompt.queueIt'),
    description: t('prompt.queueItHint'),
    shortcut: queueKey,
    onClick: onQueue,
  }
  const steerItem = {
    key: 'steer',
    icon: ArrowUp02Icon,
    name: t('prompt.sendNow'),
    description: t('prompt.sendNowHint'),
    shortcut: resolvedMode === 'quickReply' ? undefined : steerKey,
    onClick: onSteer,
  }
  const quickReplyItem =
    quickReply && onQuickReply
      ? {
          key: 'quickReply',
          icon: FlashIcon,
          name: t('prompt.quickReply'),
          description: t('prompt.quickReplyHint'),
          shortcut: resolvedMode === 'quickReply' ? steerKey : undefined,
          onClick: onQuickReply,
        }
      : null
  const items =
    resolvedMode === 'quickReply' && quickReplyItem
      ? [quickReplyItem, steerItem, queueItem]
      : resolvedMode === 'steer'
        ? [steerItem, ...(quickReplyItem ? [quickReplyItem] : []), queueItem]
        : [queueItem, steerItem, ...(quickReplyItem ? [quickReplyItem] : [])]

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <SendFace
              state="queue"
              ref={anchor}
              aria-label={t('prompt.send')}
              onPointerDown={press}
              onPointerUp={release}
              onPointerLeave={release}
              onPointerCancel={release}
              onClick={() => {
                if (held.current) held.current = false
                else if (resolvedMode === 'quickReply' && onQuickReply) onQuickReply()
                else if (resolvedMode === 'steer') onSteer()
                else onQueue()
              }}
            />
          }
        >
          <ArrowUpGlyph />
        </TooltipTrigger>
        <TooltipContent>
          <Trans
            t={t}
            i18nKey={
              !steering
                ? 'prompt.queueTooltip'
                : resolvedMode === 'quickReply'
                  ? 'prompt.quickReplyHoldTooltip'
                  : resolvedMode === 'steer'
                    ? 'prompt.steerHoldTooltip'
                    : 'prompt.queueHoldTooltip'
            }
            values={{ shortcut: formatShortcut(resolvedMode === 'queue' ? queueKey : steerKey) }}
            components={{ shortcut: <span className="opacity-60" /> }}
          />
        </TooltipContent>
      </Tooltip>
      <MenuPrimitive.Portal>
        <HostPopoverTopLayer>
          <MenuPrimitive.Positioner
            anchor={anchor}
            side="top"
            align="end"
            sideOffset={8}
            className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          >
            <MenuPrimitive.Popup
              data-slot="dropdown-menu-content"
              data-kettu-slot="popover"
              data-overlay-layer=""
              className="z-50 w-78 origin-(--transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-menu duration-[calc(100ms*var(--motion-scale))] outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
            >
              {items.map((item) => (
                <DropdownMenuItem key={item.key} className={DESCRIBED_ROW} onClick={item.onClick}>
                  <Glyph icon={item.icon} />
                  <ItemText name={item.name} description={item.description} />
                  {item.shortcut && (
                    <DropdownMenuShortcut>{formatShortcut(item.shortcut)}</DropdownMenuShortcut>
                  )}
                </DropdownMenuItem>
              ))}
            </MenuPrimitive.Popup>
          </MenuPrimitive.Positioner>
        </HostPopoverTopLayer>
      </MenuPrimitive.Portal>
    </DropdownMenu>
  )
}
