// The Marketplace's own parts, the same on every page: a page's title, the row of filters that stays
// on top, shelves, buttons colored by what they do, trays of facts, and the line saying who made it.

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Download01Icon,
  Plug01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { opens } from './market-rows'
import { shortNumber, useInstallsText } from './market-numbers'

/**
 * What a button does, which decides its color wherever it stands: `get` brings files here, `link`
 * connects a service, `new` is a newer version, `warn` waits for the user, `own` uses what is here
 * already, and `tip` gives points.
 */
export type MarketDeed = 'get' | 'link' | 'new' | 'warn' | 'own' | 'tip'

const glideChips = rowGlide('.mkt-chips > button', '[aria-pressed="true"]')

/** A thin ring that turns while something is under way, or fills up with `progress` from 0 to 1. */
export function MarketRing({ progress }: { progress?: number | null }) {
  const known = typeof progress === 'number'
  return (
    <svg
      className="mkt-ring"
      viewBox="0 0 16 16"
      width="15"
      height="15"
      aria-hidden
      data-known={known || undefined}
      style={known ? ({ '--done': Math.max(0.04, progress) } as CSSProperties) : undefined}
    >
      <circle cx="8" cy="8" r="6.2" />
      <circle cx="8" cy="8" r="6.2" pathLength="1" />
    </svg>
  )
}

/** A button of the Marketplace: plain, `main` for a page's or dialog's one main step, or `quiet`. */
export function MarketButton({
  deed,
  look = 'plain',
  busy = false,
  className,
  children,
  disabled,
  onClick,
  ...props
}: ComponentProps<'button'> & {
  deed?: MarketDeed
  look?: 'plain' | 'main' | 'quiet' | 'danger'
  busy?: boolean
}) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        'mkt-b',
        look === 'main' && 'mkt-b--p',
        look === 'quiet' && 'mkt-b--q',
        look === 'danger' && 'mkt-b--d',
        className,
      )}
      data-go={deed}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      onClick={(event) => {
        // A button in a card or a row does its own thing; the card around it stays closed.
        event.stopPropagation()
        onClick?.(event)
      }}
    >
      {busy && <MarketRing />}
      {children}
    </button>
  )
}

/** The small button of a card. */
export function CardButton({
  deed,
  busy = false,
  busyText,
  label,
  ariaLabel,
  disabled = false,
  onClick,
}: {
  deed: MarketDeed
  busy?: boolean
  /** Compact progress label shown beside the spinner while busy. */
  busyText?: string
  label: string
  ariaLabel: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="mkt-get"
      data-go={deed}
      aria-label={ariaLabel}
      aria-busy={busy || undefined}
      title={busy ? label : undefined}
      disabled={busy || disabled}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {busy ? (
        <>
          <MarketRing />
          {busyText && <span className="tabular-nums">{busyText}</span>}
        </>
      ) : (
        <span>{label}</span>
      )}
    </button>
  )
}

/** What a card says in place of its button once the thing is here. */
export function CardState({ children }: { children: ReactNode }) {
  return (
    <span className="mkt-got">
      <Icon icon={Tick02Icon} size={13} />
      {children}
    </span>
  )
}

export function MarketIconButton({
  icon,
  label,
  size = 17,
  onClick,
  ...props
}: Omit<ComponentProps<'button'>, 'children'> & {
  icon: IconSvgElement
  label: string
  size?: number
}) {
  return (
    <button
      type="button"
      {...props}
      className={cn('mkt-ib', props.className)}
      aria-label={label}
      title={props.title ?? label}
      onClick={(event) => {
        event.stopPropagation()
        onClick?.(event)
      }}
    >
      <Icon icon={icon} size={size} />
    </button>
  )
}

/** The head of a page: what it is, one line about it, and at most one thing to do at its end. */
export function PageHeading({
  title,
  line,
  end,
}: {
  title: ReactNode
  line?: ReactNode
  end?: ReactNode
}) {
  return (
    <header className="mkt-head">
      <div>
        <h1>{title}</h1>
        {line && <p>{line}</p>}
      </div>
      {end}
    </header>
  )
}

export function BackLink({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <button type="button" className="mkt-back" onClick={onBack}>
      <Icon icon={ArrowLeft01Icon} size={15} />
      {label}
    </button>
  )
}

export interface MarketFilter {
  id: string
  label: string
  /** How many it leaves; left out where the number says nothing. */
  count?: number | string
  /** A dot that says something under it waits for the user or has an update. */
  dot?: 'warn' | 'new' | null
}

/**
 * The row under a page's title that stays on top while the list goes under it. Nothing lit shows
 * everything: a filter lights on a click and goes out on the next.
 */
export function FilterBar({
  filters,
  value,
  onChange,
  label,
  end,
  className,
  children,
}: {
  filters?: readonly MarketFilter[]
  value?: string | null
  onChange?: (next: string | null) => void
  label?: string
  end?: ReactNode
  className?: string
  children?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const bar = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    const node = bar.current
    const scroller = node?.closest('.k-mkt-scroll')
    if (!node || !scroller) return
    const read = () => {
      const top = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      setStuck(scroller.scrollTop > 4 && top < 1)
    }
    read()
    scroller.addEventListener('scroll', read, { passive: true })
    return () => scroller.removeEventListener('scroll', read)
  }, [])
  return (
    <div ref={bar} className={cn('mkt-filters', className)} data-stuck={stuck || undefined}>
      {filters && (
        <div ref={glideChips} className="mkt-chips" role="group" aria-label={label}>
          {filters.map((filter) => {
            const on = value === filter.id
            return (
              <button
                key={filter.id}
                type="button"
                aria-pressed={on}
                title={on ? t('market.filter.off') : undefined}
                onClick={() => onChange?.(on ? null : filter.id)}
              >
                <span>
                  <SteadyWord>{filter.label}</SteadyWord>
                  {filter.count !== undefined && <small>{filter.count}</small>}
                  {filter.dot && <i className="mkt-dot" data-tone={filter.dot} />}
                </span>
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            )
          })}
        </div>
      )}
      {children}
      {end}
    </div>
  )
}

/** A word that takes the width of its bold self, so lighting it moves nothing beside it. */
export function SteadyWord({ children }: { children: string }) {
  return (
    <span className="mkt-w" data-w={children}>
      {children}
    </span>
  )
}

/** A button that opens a menu of choices, such as the order of a list. */
export function MarketPick({
  label,
  icon,
  menuLabel,
  bare = false,
  className,
  open: asked,
  onOpenChange,
  children,
}: {
  label?: ReactNode
  icon?: ReactNode
  menuLabel: string
  /** Its icon alone, for the menu of everything else there is to do. */
  bare?: boolean
  className?: string
  /** Set where something else on the page can open it too. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children: (close: () => void) => ReactNode
}) {
  const [own, setOwn] = useState(false)
  const open = asked ?? own
  const setOpen = onOpenChange ?? setOwn
  return (
    // Not modal: the backdrop would hand a click outside to the row that holds the menu.
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className={cn(bare ? 'mkt-ib' : 'mkt-pick-b', className)}
            aria-label={bare ? menuLabel : undefined}
            title={bare ? menuLabel : undefined}
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        {icon}
        {label}
        {!bare && <Icon icon={ArrowDown01Icon} size={12} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="mkt-menu"
        aria-label={menuLabel}
        // The menu may hang from a card that opens on a click, which hears its clicks too.
        onClick={(event) => event.stopPropagation()}
      >
        {children(() => setOpen(false))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** One choice of a menu: a check when it is the one in use, with a second line when it needs one. */
export function MarketChoice({
  on,
  label,
  line,
  icon,
  mark,
  badge,
  danger = false,
  disabled = false,
  onSelect,
}: {
  on?: boolean
  label: ReactNode
  line?: ReactNode
  icon?: IconSvgElement
  /** A picture in place of the icon, such as an agent's mark. */
  mark?: ReactNode
  badge?: ReactNode
  /** Red, for what takes something away. */
  danger?: boolean
  disabled?: boolean
  onSelect: () => void
}) {
  const words = (
    <>
      {mark ?? (icon && <Icon icon={icon} size={15} />)}
      {line ? (
        <span className="mkt-mi2">
          <span>{label}</span>
          <small>{line}</small>
        </span>
      ) : (
        <span className="min-w-0 flex-1">{label}</span>
      )}
      {badge !== undefined && <DropdownMenuShortcut>{badge}</DropdownMenuShortcut>}
    </>
  )
  // Whoever draws the menu closes it, since some let several be chosen.
  if (on === undefined) {
    return (
      <DropdownMenuItem
        variant={danger ? 'destructive' : 'default'}
        disabled={disabled}
        closeOnClick={false}
        onClick={onSelect}
      >
        {words}
      </DropdownMenuItem>
    )
  }
  return (
    <DropdownMenuCheckboxItem
      role="menuitemradio"
      checked={on}
      disabled={disabled}
      closeOnClick={false}
      onClick={onSelect}
    >
      {words}
    </DropdownMenuCheckboxItem>
  )
}

/** A titled part of a page, with a note after the title and something to do at the row's end. */
export function Shelf({
  title,
  note,
  end,
  children,
  id,
}: {
  title: ReactNode
  note?: ReactNode
  end?: ReactNode
  children: ReactNode
  id?: string
}) {
  return (
    <section className="mkt-shelf" id={id}>
      <h2 className="mkt-h">
        {title}
        {note !== undefined && note !== null && <small>{note}</small>}
        {end && (
          <>
            <span />
            {end}
          </>
        )}
      </h2>
      {children}
    </section>
  )
}

/** A quiet panel of lines that belong together. */
export function Tray({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mkt-lines', className)}>{children}</div>
}

export function TrayLine({
  icon,
  title,
  line,
  children,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  icon: IconSvgElement | ReactNode
  title: ReactNode
  line?: ReactNode
}) {
  return (
    <div {...props} className={cn('mkt-line', props.className)}>
      <span className="mkt-line__i">{isIcon(icon) ? <Icon icon={icon} size={17} /> : icon}</span>
      <div>
        <b>{title}</b>
        {line && <small>{line}</small>}
      </div>
      {children}
    </div>
  )
}

function isIcon(value: IconSvgElement | ReactNode): value is IconSvgElement {
  return Array.isArray(value) && Array.isArray(value[0]) && typeof value[0][0] === 'string'
}

/** A choice in a tray: a round mark for one of many, a square one for several. */
export function TrayChoice({
  on,
  many = false,
  title,
  line,
  disabled = false,
  children,
  onSelect,
}: {
  on: boolean
  many?: boolean
  title: ReactNode
  line?: ReactNode
  disabled?: boolean
  children?: ReactNode
  onSelect: () => void
}) {
  return (
    <div
      className="mkt-line"
      {...opens(() => {
        if (!disabled) onSelect()
      })}
      role={many ? 'checkbox' : 'radio'}
      aria-checked={on}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
    >
      <span className="mkt-line__i">
        {many ? (
          <i className="mkt-ck" data-on={on}>
            <Icon icon={Tick02Icon} size={11} />
          </i>
        ) : (
          <i className="mkt-rd" data-on={on} />
        )}
      </span>
      <div>
        <b>{title}</b>
        {line && <small>{line}</small>}
      </div>
      {children}
    </div>
  )
}

export interface MarketFact {
  label: string
  value: ReactNode
  /** What the value says as text, for its tooltip when it is cut off. */
  title?: string
  /** An address it opens in the browser. */
  href?: string | null
  onClick?: () => void
}

/** What there is to know about one thing, one row each. */
export function Facts({ items }: { items: readonly (MarketFact | null | false | undefined)[] }) {
  const shown = items.filter(
    (item): item is MarketFact => Boolean(item) && Boolean((item as MarketFact).value),
  )
  if (shown.length === 0) return null
  return (
    <dl className="mkt-facts">
      {shown.map((item) => {
        const title = item.title ?? (typeof item.value === 'string' ? item.value : undefined)
        return (
          <div key={item.label}>
            <dt>{item.label}</dt>
            <dd title={title}>
              {item.href ? (
                <a {...sessionLinkProps(item.href, null)}>
                  {item.value}
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              ) : item.onClick ? (
                <button type="button" className="mkt-fact-go" onClick={item.onClick}>
                  {item.value}
                </button>
              ) : (
                item.value
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

/** How often something was installed, or connected, which downloads nothing and has its own mark. */
export function MarketCount({ value, linked = false }: { value: number | null; linked?: boolean }) {
  const said = useInstallsText()(value, linked)
  if (!value || !said) return null
  return (
    <span className="mkt-count" title={said} aria-label={said}>
      <Icon icon={linked ? Plug01Icon : Download01Icon} size={12} />
      {shortNumber(value)}
    </span>
  )
}

/** A dot and a word on how something that is here is doing. */
export function MarketStatus({
  tone,
  children,
}: {
  tone: 'ok' | 'off' | 'warn' | 'new' | 'seen'
  children: ReactNode
}) {
  return (
    <span className="mkt-status" data-tone={tone}>
      {children}
    </span>
  )
}

/** A list with nothing in it, and the ways out. */
export function MarketEmpty({
  icon,
  title,
  line,
  small = false,
  children,
}: {
  icon: IconSvgElement
  title: ReactNode
  line?: ReactNode
  small?: boolean
  children?: ReactNode
}) {
  return (
    <div className={cn('mkt-none', small && 'mkt-none--sm')}>
      <Icon icon={icon} size={22} />
      <b>{title}</b>
      {line && <p>{line}</p>}
      {children && <div>{children}</div>}
    </div>
  )
}
