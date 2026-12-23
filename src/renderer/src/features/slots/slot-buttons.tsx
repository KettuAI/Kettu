// Plugins' actions as the buttons of a bar, in that bar's own look. A few stand in it side by side;
// more go into one menu, so no number of plugins pushes Kettu's own buttons away. A right click on
// one leads to its plugin.

import type { ComponentProps, ReactNode } from 'react'
import { ArrowDown01Icon, PuzzleIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import type { SlotAction } from './slot-actions'
import { EntryMenuItems } from './slot-menu'
import { SlotSpot } from './slot-spot'
import './slots.css'

/** The bars that have a slot for actions. */
export type SlotBar = 'message' | 'selection' | 'composer' | 'viewer' | 'viewer-panel' | 'browser'

/**
 * A bar's own button, and as many as stand in it side by side. The browser's bar gives its room to
 * the address, which a second button would push out in a narrow panel.
 */
const LOOK: Record<SlotBar, { className: string; size: number; fits: number }> = {
  message: { className: 'ui-mac__btn', size: 16, fits: 2 },
  selection: { className: 'ks-reply-pill k-slot-pill', size: 14, fits: 2 },
  composer: { className: 'ks-stash-trigger focus-ring', size: 16, fits: 2 },
  viewer: { className: 'avs-bar__btn', size: 15, fits: 2 },
  'viewer-panel': { className: 'kp-tool avs-ctx__tool', size: 15, fits: 2 },
  browser: { className: 'kp-tool app-region-no-drag', size: 15, fits: 1 },
}

type BarButtonProps = ComponentProps<'button'> & {
  bar: SlotBar
  icon: IconSvgElement
  label: string
  busy?: boolean
}

function BarButton({ bar, icon, label, busy = false, onMouseDown, ...props }: BarButtonProps) {
  const { className, size } = LOOK[bar]
  const shared = {
    'aria-label': label,
    'aria-busy': busy || undefined,
    ...props,
    className: cn(className, props.className),
  }
  if (bar === 'selection') {
    return (
      <Button
        variant="ghost"
        {...shared}
        // The click must not take focus, which would drop the selection it is about.
        onMouseDown={(event) => {
          event.preventDefault()
          onMouseDown?.(event)
        }}
      >
        {busy && <Spinner className="size-3.5" />}
        <span>{label}</span>
        {props['aria-haspopup'] && <Glyph icon={ArrowDown01Icon} size={12} />}
      </Button>
    )
  }
  const glyph = busy ? (
    <Spinner className={size === 16 ? 'size-4' : 'size-3.75'} />
  ) : (
    <Glyph icon={icon} size={size} />
  )
  return (
    <button type="button" {...shared} onMouseDown={onMouseDown}>
      {bar === 'message' ? <span className="ui-mac__icon">{glyph}</span> : glyph}
    </button>
  )
}

/** The tooltip of a message's toolbar, which draws its own; the other bars have the usual one. */
function Hint({ bar, text, children }: { bar: SlotBar; text: string; children: ReactNode }) {
  if (bar !== 'message') return children
  return (
    <span className="ui-mac__item">
      {children}
      <span className="ui-mac__tip" aria-hidden="true">
        {text}
      </span>
    </span>
  )
}

function Action({ bar, action }: { bar: SlotBar; action: SlotAction }) {
  const { label, icon, live, plugin } = action
  const hint = `${label} \u00b7 ${plugin.title}`
  const button = (
    <BarButton
      bar={bar}
      icon={icon}
      label={label}
      busy={live}
      aria-disabled={live || undefined}
      onClick={action.open}
    />
  )
  return (
    <ContextMenu>
      <Hint bar={bar} text={hint}>
        {bar === 'message' ? (
          <ContextMenuTrigger render={button} />
        ) : (
          <Tooltip>
            <TooltipTrigger render={<ContextMenuTrigger render={button} />} />
            <TooltipContent>{hint}</TooltipContent>
          </Tooltip>
        )}
      </Hint>
      <ContextMenuContent>
        <EntryMenuItems entry={action} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

const NONE: readonly SlotAction[] = []

/** The actions of a bar: those that fit as buttons, and the rest, with `items`, in one menu. */
export function SlotButtons({
  bar,
  actions,
  items = NONE,
}: {
  bar: SlotBar
  actions: readonly SlotAction[]
  /** What stands in the menu also where a button had room. */
  items?: readonly SlotAction[]
}) {
  const fits = actions.length <= LOOK[bar].fits
  const listed = fits ? items : [...actions, ...items]
  return (
    <>
      {fits &&
        actions.map((action) => (
          <SlotSpot key={action.key} entry={action}>
            <Action bar={bar} action={action} />
          </SlotSpot>
        ))}
      {listed.length > 0 && <More bar={bar} actions={listed} />}
    </>
  )
}

function More({ bar, actions }: { bar: SlotBar; actions: readonly SlotAction[] }) {
  const { t } = useTranslation('plugin-views')
  const label = t('slots.more')
  const trigger = (
    <DropdownMenuTrigger
      render={
        <BarButton
          bar={bar}
          icon={PuzzleIcon}
          label={label}
          busy={actions.some((action) => action.live)}
        />
      }
    />
  )
  return (
    <DropdownMenu>
      <Hint bar={bar} text={label}>
        {bar === 'message' || bar === 'selection' ? (
          trigger
        ) : (
          <Tooltip>
            <TooltipTrigger render={trigger} />
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        )}
      </Hint>
      <DropdownMenuContent
        align={bar === 'message' || bar === 'selection' ? 'start' : 'end'}
        className="k-slot-menu"
      >
        {actions.map((action) => (
          <SlotSpot key={action.key} entry={action}>
            <DropdownMenuItem disabled={action.live} onClick={action.open}>
              <MenuGlyph icon={action.icon} />
              <span className="k-slot-menu__label">{action.label}</span>
              <span className="k-slot-menu__from">{action.plugin.title}</span>
            </DropdownMenuItem>
          </SlotSpot>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
