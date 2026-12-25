// The pieces the pages of Project settings are made of.

import { useState, type ComponentProps, type ReactNode, type UIEvent } from 'react'
import { AlertCircleIcon, ArrowRight01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { GlideList } from '@renderer/components/glide-list'
import { Button } from '@renderer/components/ui/button'
import { DialogClose } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'

/** A page: its title, one action beside it, and what scrolls under them. */
export function Page({
  title,
  action,
  children,
}: {
  title: string
  action?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const [scrolled, setScrolled] = useState(false)
  return (
    <section className="kettu-ps__page" aria-label={title}>
      <div className="kettu-ps__head" data-scrolled={scrolled ? '' : undefined}>
        <h2>{title}</h2>
        {action}
        <DialogClose
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('actions.close')}
              className="text-tertiary hover:text-primary"
            />
          }
        >
          <Glyph icon={Cancel01Icon} size={16} />
        </DialogClose>
      </div>
      <div
        className="kettu-ps__body"
        onScroll={(event: UIEvent<HTMLDivElement>) =>
          setScrolled(event.currentTarget.scrollTop > 0)
        }
      >
        {children}
      </div>
    </section>
  )
}

/** The page's action that leads out of the dialog. */
export function QuietButton({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="md"
      className={cn('font-medium text-tertiary hover:text-primary', className)}
      {...props}
    />
  )
}

/** A small text action in a row or a heading. */
export function TextButton({ className, ...props }: ComponentProps<'button'>) {
  return (
    <button type="button" className={cn('kettu-ps__text-btn focus-ring', className)} {...props} />
  )
}

/** The line that says what the page is for. */
export function Lead({ children }: { children: ReactNode }) {
  return <p className="kettu-ps__lead">{children}</p>
}

/** A card of one-line rows, which share the gliding hover. */
export function ListCard({ className, children, ...props }: Omit<ComponentProps<'div'>, 'ref'>) {
  return (
    <GlideList
      rows=".kettu-ps__row"
      role="list"
      className={cn('kettu-ps__card kettu-ps__list', className)}
      {...props}
    >
      {children}
    </GlideList>
  )
}

/** A heading over a card, with its actions at the end. */
export function Group({
  title,
  count,
  actions,
  children,
}: {
  title: ReactNode
  count?: number
  actions?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="kettu-ps__group">
      <div className="kettu-ps__group-head">
        <h3>{title}</h3>
        {count !== undefined && <i>{count}</i>}
        <span className="kettu-ps__group-actions">{actions}</span>
      </div>
      {children}
    </div>
  )
}

/**
 * One line: an icon or tile, the name, a short note, and what is at its end. With `action`, the
 * end gives its place to it while the row is pointed at or the action has the focus.
 */
export function Row({
  icon,
  tile = false,
  name,
  note,
  tone,
  end,
  action,
  off = false,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'children'> & {
  icon: ReactNode
  /** The icon is a tile, so the row is a little taller. */
  tile?: boolean
  name: ReactNode
  note?: ReactNode
  tone?: 'danger'
  end?: ReactNode
  action?: ReactNode
  off?: boolean
}) {
  return (
    <div
      role="listitem"
      className={cn('kettu-ps__row', className)}
      data-tile={tile ? '' : undefined}
      data-off={off ? '' : undefined}
      {...props}
    >
      <span className="kettu-ps__icon">{icon}</span>
      <span className="kettu-ps__name">{name}</span>
      {note != null && note !== '' && (
        <span className="kettu-ps__note" data-tone={tone}>
          {note}
        </span>
      )}
      <span className="kettu-ps__end" data-swap={action ? '' : undefined}>
        {action && <span className="kettu-ps__action">{action}</span>}
        {end}
      </span>
    </div>
  )
}

/** Rows few people need, behind a row that counts them. */
export function Folded({
  label,
  count,
  preview,
  forceOpen = false,
  tile = false,
  children,
}: {
  label: string
  count: number
  /** What a closed one shows of its rows, such as their tiles. */
  preview?: ReactNode
  /** Open whatever the user chose, as a search needs it. */
  forceOpen?: boolean
  tile?: boolean
  children: ReactNode
}) {
  const [chosen, setOpen] = useState(false)
  const open = chosen || forceOpen
  return (
    <ListCard className="kettu-ps__folded">
      <button
        type="button"
        className="kettu-ps__row"
        data-tile={tile ? '' : undefined}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="kettu-ps__fold-label">{label}</span>
        <span className="kettu-ps__end">
          {!open && preview}
          <i>{count}</i>
          <Glyph icon={ArrowRight01Icon} size={14} />
        </span>
      </button>
      {open && children}
    </ListCard>
  )
}

/** A setting on one line, or over its field with `stacked`. */
export function Setting({
  label,
  labelFor,
  labelId,
  hint,
  hintId,
  stacked = false,
  error,
  children,
}: {
  label: string
  labelFor?: string
  labelId?: string
  hint?: ReactNode
  hintId?: string
  stacked?: boolean
  error?: string | null
  children: ReactNode
}) {
  return (
    <div className="kettu-ps__setting" data-stacked={stacked ? '' : undefined}>
      <div className="kettu-ps__setting-main">
        <div className="kettu-ps__setting-text">
          <label id={labelId} htmlFor={labelFor}>
            {label}
          </label>
          {hint && <span id={hintId}>{hint}</span>}
        </div>
        {children}
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
    </div>
  )
}

export function ErrorLine({
  tone,
  children,
}: {
  /** Only a remark, with nothing gone wrong. */
  tone?: 'plain'
  children: ReactNode
}) {
  return (
    <p role={tone ? undefined : 'alert'} className="kettu-ps__error" data-tone={tone}>
      {children}
    </p>
  )
}

/** Something the user can settle, over the list it is about. */
export function Notice({
  title,
  tone = 'warning',
  action,
  children,
}: {
  title: string
  tone?: 'warning' | 'danger' | 'plain'
  action?: ReactNode
  children?: ReactNode
}) {
  return (
    <div
      className="kettu-ps__notice"
      data-tone={tone}
      role={tone === 'danger' ? 'alert' : undefined}
    >
      <Glyph icon={AlertCircleIcon} size={16} />
      <p>
        <b>{title}</b>
        {children && <span>{children}</span>}
      </p>
      {action}
    </div>
  )
}

/** A page with nothing to list yet. */
export function Nothing({
  icon,
  title,
  action,
  children,
}: {
  icon: ReactNode
  title: string
  action?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="kettu-ps__nothing">
      {icon}
      <b>{title}</b>
      {children && <span>{children}</span>}
      {action}
    </div>
  )
}

/** Rows on their way. */
export function LoadingRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className="kettu-ps__card kettu-ps__list" aria-busy>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="kettu-ps__row" data-tile="">
          <Skeleton className="size-6.5 rounded-lg" />
          <Skeleton className="h-3.5 w-28" />
          <span className="kettu-ps__end">
            <Skeleton className="h-5 w-8 rounded-md" />
          </span>
        </div>
      ))}
    </div>
  )
}
