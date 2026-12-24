// The parts the routines pages build from: Settings' cards of rows, the square switch, selects
// on the shell's menu, and the pages' notices.

import type { ReactNode } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as preferencesCss } from '@renderer/components/affect/settings-preferences'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import './routines.css'

const ROUTINE_SETTINGS_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
  { id: 'ui-settings-preferences', css: preferencesCss },
]

/** The Settings stylesheets the cards, rows, selects and switches come from. */
export function SettingsStyles() {
  usePersistentStyles(ROUTINE_SETTINGS_STYLES)
  return null
}

/** A group's title and what it is for, over its card. */
export function Head({ title, note }: { title: string; note?: string }) {
  return (
    <header className="ui-sg-head">
      <h2>{title}</h2>
      {note && <p>{note}</p>}
    </header>
  )
}

/** One row of a card: its name and what it does, its control at the end. */
export function Row({
  title,
  note,
  className,
  children,
}: {
  title: ReactNode
  note?: ReactNode
  className?: string
  children?: ReactNode
}) {
  return (
    <div className={className ? `ui-sg-row ${className}` : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{title}</b>
        {note && <small>{note}</small>}
      </span>
      {children}
    </div>
  )
}

/** The square switch Settings draws, blue when on. */
export function Toggle({
  on,
  label,
  disabled,
  tabIndex,
  onChange,
}: {
  on: boolean
  label: string
  disabled?: boolean
  tabIndex?: number
  onChange: (on: boolean) => void
}) {
  return (
    <SettingSwitch
      alone
      checked={on}
      label={label}
      disabled={disabled}
      tabIndex={tabIndex}
      onChange={onChange}
    />
  )
}

/** A choice from a short list: Settings' select button over the shell's menu. */
export function Select<T extends string>({
  label,
  value,
  options,
  icon,
  width,
  disabled,
  onChange,
}: {
  label: string
  value: T
  /** One with a `blocked` reason is shown with it and cannot be picked. */
  options: readonly { value: T; label: string; blocked?: string }[]
  icon?: IconSvgElement
  width?: number
  disabled?: boolean
  onChange: (value: T) => void
}) {
  const picked = options.find((option) => option.value === value)
  return (
    <Dropdown
      align="end"
      items={options.map((option) => ({
        label: option.label,
        checked: option.value === value,
        ...(option.blocked ? { description: option.blocked, disabled: true } : {}),
        onSelect: () => {
          if (option.value !== value) onChange(option.value)
        },
      }))}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          data-kettu-slot="select"
          className="ui-ss-select ui-spf-lang k-select"
          style={width ? { width } : undefined}
          disabled={disabled}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          {icon && <Icon icon={icon} size={14} />}
          <span>{picked?.label ?? value}</span>
          <Icon icon={ArrowDown01Icon} size={14} />
        </button>
      )}
    />
  )
}

/** A notice on a page: its mark, a title over a line, and an action at the end. */
export function Notice({
  tone,
  mark,
  title,
  children,
  action,
}: {
  tone: 'amber' | 'red'
  mark: ReactNode
  title?: string
  children?: ReactNode
  action?: ReactNode
}) {
  return (
    <div
      data-kettu-slot="callout"
      className="k-alert"
      data-tone={tone}
      role={tone === 'red' ? 'alert' : 'status'}
    >
      {mark}
      <span className="k-alert__body">
        {title && <b>{title}</b>}
        {children && <small>{children}</small>}
      </span>
      {action}
    </div>
  )
}
