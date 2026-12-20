import * as React from 'react'
import { Alert02Icon, AlertCircleIcon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { cn } from 'cn'

import { Checkbox } from '@renderer/components/ui/checkbox'

/** Secondary muted line under a dialog description. */
export function DialogSub({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      className={cn(
        'm-0 text-ui leading-5 text-pretty wrap-anywhere text-(--shell-muted)',
        className,
      )}
      {...props}
    />
  )
}

export interface DialogLedgerRow {
  label: string
  tone?: 'gone'
  items: React.ReactNode[]
}

/** Two-column well listing what goes and what stays. */
export function DialogLedger({
  rows,
  className,
}: {
  rows: readonly DialogLedgerRow[]
  className?: string
}) {
  const visible = rows.filter((row) => row.items.length > 0)
  if (visible.length === 0) return null
  return (
    <dl
      className={cn(
        'm-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-2 rounded-[10px] bg-(--dialog-well) px-3.5 py-3',
        className,
      )}
    >
      {visible.map((row) => (
        <React.Fragment key={row.label}>
          <dt
            className={cn(
              'm-0 text-hint leading-5 font-medium whitespace-nowrap',
              row.tone === 'gone' ? 'text-(--button-danger-fg)' : 'text-(--shell-muted)',
            )}
          >
            {row.label}
          </dt>
          <dd className="m-0 flex min-w-0 flex-col gap-0.5">
            {row.items.map((item, index) => (
              <span
                key={index}
                className="text-ui leading-5 wrap-anywhere text-(--shell-text) [&_b]:font-medium [&_b]:text-(--shell-strong) [&_strong]:font-medium [&_strong]:text-(--shell-strong)"
              >
                {item}
              </span>
            ))}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

/** Recessed list container for items an action touches. */
export function DialogList({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex max-h-42 flex-col overflow-y-auto rounded-[10px] bg-(--dialog-well) p-1',
        className,
      )}
      {...props}
    />
  )
}

export function DialogListItem({
  icon,
  mono,
  meta,
  onClick,
  className,
  children,
}: {
  icon?: IconSvgElement
  mono?: boolean
  meta?: React.ReactNode
  onClick?: () => void
  className?: string
  children: React.ReactNode
}) {
  const inner = (
    <>
      {icon && (
        <HugeiconsIcon
          icon={icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-[15px] shrink-0 text-(--shell-muted)"
        />
      )}
      <span
        className={cn(
          'min-w-0 truncate text-ui leading-5 text-(--shell-text) [&_b]:font-medium [&_b]:text-(--shell-strong)',
          mono && 'font-mono text-code',
        )}
      >
        {children}
      </span>
      {meta != null && (
        <span className="ml-auto shrink-0 text-hint leading-5 text-(--shell-muted)">{meta}</span>
      )}
    </>
  )
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'flex min-h-7 w-full items-center gap-2 rounded-[7px] px-2 text-left transition-colors hover:bg-(--shell-hover) focus-ring',
          className,
        )}
      >
        {inner}
      </button>
    )
  }
  return <div className={cn('flex min-h-7 items-center gap-2 px-2', className)}>{inner}</div>
}

/** Groups adjacent option rows with a tighter 6 px gap inside the dialog's 14 px grid. */
export function DialogOptionGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-1.5', className)} {...props} />
}

/** Recessed option row with a checkbox, medium label, and optional muted hint. */
export function DialogOption({
  checked,
  onCheckedChange,
  label,
  hint,
  disabled,
  className,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  label: React.ReactNode
  hint?: React.ReactNode
  disabled?: boolean
  className?: string
}) {
  const id = React.useId()
  return (
    <label
      htmlFor={id}
      className={cn(
        'flex items-start gap-2.5 rounded-[10px] bg-(--dialog-well) px-3 py-2.5',
        disabled ? 'cursor-default opacity-60' : 'cursor-pointer',
        className,
      )}
    >
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(Boolean(next))}
        className="mt-0.5"
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui leading-5 font-medium text-(--shell-ink)">{label}</span>
        {hint != null && (
          <span className="text-hint leading-4.5 wrap-anywhere text-(--shell-muted) [&_code]:rounded-[5px] [&_code]:bg-(--dialog-well) [&_code]:px-1.25 [&_code]:py-0.25 [&_code]:font-mono [&_code]:text-hint [&_code]:text-(--shell-ink)">
            {hint}
          </span>
        )}
      </span>
    </label>
  )
}

const NOTE_TONE = {
  danger: 'bg-(--button-danger-bg) text-(--button-danger-fg)',
  warn: 'bg-(--settings-warn-bg) text-(--settings-warn-ink)',
  info: 'bg-(--dialog-well) text-(--shell-text)',
} as const

const NOTE_ICON = {
  danger: AlertCircleIcon,
  warn: Alert02Icon,
  info: InformationCircleIcon,
} as const

/** Inline danger, warning, or informational notice inside a dialog. */
export function DialogNote({
  tone,
  icon = true,
  role,
  className,
  children,
}: {
  tone: 'danger' | 'warn' | 'info'
  icon?: boolean
  role?: React.AriaRole
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      role={role ?? (tone === 'danger' ? 'alert' : undefined)}
      className={cn(
        'flex items-start gap-2 rounded-[10px] px-3 py-2.25 text-hint leading-4.5',
        NOTE_TONE[tone],
        className,
      )}
    >
      {icon && (
        <HugeiconsIcon
          icon={NOTE_ICON[tone]}
          strokeWidth={1.9}
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0"
        />
      )}
      <span className="min-w-0 flex-1 text-pretty wrap-anywhere [&_code]:rounded-[5px] [&_code]:bg-(--dialog-well) [&_code]:px-1.25 [&_code]:py-0.25 [&_code]:font-mono [&_code]:text-hint [&_code]:text-(--shell-ink)">
        {children}
      </span>
    </div>
  )
}

/** Monospace command or error output well inside a dialog. */
export function DialogCode({ className, ...props }: React.ComponentProps<'pre'>) {
  return (
    <pre
      data-selectable=""
      className={cn(
        'm-0 max-h-48 overflow-auto rounded-[10px] bg-(--dialog-well) px-3 py-2.5 font-mono text-hint leading-4.5 break-all whitespace-pre-wrap text-(--shell-ink)',
        className,
      )}
      {...props}
    />
  )
}
