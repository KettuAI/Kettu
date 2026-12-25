// One value a dialog asks for, such as a key: its name, the box it is typed in, and one line under
// it that says where to get it, or what is wrong with it.

import { useId, useState, type ComponentProps, type ReactNode } from 'react'
import { ArrowUpRight01Icon, ViewIcon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'

export function ValueField({
  label,
  optional = false,
  secret = false,
  prefix,
  hint,
  link,
  error,
  end,
  className,
  ...input
}: Omit<ComponentProps<'input'>, 'prefix'> & {
  label: ReactNode
  optional?: boolean
  /** Hidden as it is typed, with a button that shows it. */
  secret?: boolean
  /** What Kettu puts before the value by itself, such as `Bearer`. */
  prefix?: string
  hint?: ReactNode
  /** Where to get the value. */
  link?: { label: string; url: string } | null
  error?: ReactNode
  /** Something to do with the box, at its end. */
  end?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const words = useTextFieldLabels()
  const own = useId()
  const id = input.id ?? own
  const [shown, setShown] = useState(false)
  const said = error || hint || link
  return (
    <div className={className}>
      <label className="mkt-box__label" htmlFor={id}>
        {label}
        {optional && <i>{t('market.add.optional')}</i>}
      </label>
      <span className="mkt-in" data-bad={error ? '' : undefined}>
        {prefix && <span className="mkt-in__pre">{prefix}</span>}
        <input
          autoComplete="off"
          spellCheck={false}
          {...input}
          id={id}
          type={secret && !shown ? 'password' : (input.type ?? 'text')}
          aria-invalid={error ? true : undefined}
          aria-describedby={said ? `${id}-said` : undefined}
        />
        {end}
        {secret && (
          <button
            type="button"
            className="mkt-in__eye"
            aria-label={shown ? words.hidePassword : words.showPassword}
            onClick={() => setShown(!shown)}
          >
            <Icon icon={shown ? ViewOffSlashIcon : ViewIcon} size={15} />
          </button>
        )}
      </span>
      {said && (
        <p id={`${id}-said`} className="mkt-in-said" data-bad={error ? '' : undefined}>
          {error ? <span role="alert">{error}</span> : hint}
          {link && (
            <a href={link.url} target="_blank" rel="noreferrer">
              {link.label}
              <Icon icon={ArrowUpRight01Icon} size={12} />
            </a>
          )}
        </p>
      )}
    </div>
  )
}
