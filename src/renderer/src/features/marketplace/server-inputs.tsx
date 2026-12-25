// The values an MCP server asks for, such as an API key: the few it needs, and behind one line
// those that hardly anyone sets.

import { useState, type ReactNode } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import {
  cleanItemCopy,
  extractHelpLink,
  formatServiceInputLabel,
  groupMcpInputs,
} from '@shared/marketplace-item'
import { Icon } from '@renderer/components/affect/app-shell'
import { ValueField } from './value-field'

/** What the user did not set may stay folded away under those the server needs. */
export function MoreValues({
  open: start = false,
  children,
}: {
  open?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(start)
  return (
    <>
      <button
        type="button"
        className="mkt-fold"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t('installSheet.moreOptions')}
        <Icon icon={ArrowDown01Icon} size={12} />
      </button>
      {open && children}
    </>
  )
}

export function ServerInputs({
  server,
  values,
  errors = {},
  openMore = false,
  placeholder,
  end,
  onChange,
}: {
  server: CatalogServer | MarketServer
  values: Readonly<Record<string, string | null>>
  /** What is wrong with a value, by its name. */
  errors?: Readonly<Record<string, string>>
  /** Whether what hardly anyone sets shows from the start. */
  openMore?: boolean
  /** What stands in an empty field, by the value's name. */
  placeholder?: (name: string) => string
  /** Something to do with a value, at the end of its field. */
  end?: (name: string) => ReactNode
  onChange: (name: string, value: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const { main, more } = groupMcpInputs(server.id, server.spec)
  const website = 'website' in server ? server.website : null
  const field = (input: (typeof main)[number], first: boolean) => {
    const label = formatServiceInputLabel(server.title, input)
    const link = extractHelpLink(input.description, input.secret ? website : null)
    return (
      <ValueField
        key={input.name}
        name={input.name}
        label={label}
        optional={!input.required}
        secret={input.secret}
        prefix={input.prefix}
        autoFocus={first}
        placeholder={
          placeholder?.(input.name) ??
          t(input.secret ? 'installSheet.placeholderSecret' : 'installSheet.placeholderValue', {
            label,
          })
        }
        hint={cleanItemCopy(input.description?.replace(/https:\/\/[^\s<>)"'`]+/gi, '').trim())}
        link={
          link
            ? {
                url: link.url,
                label: t(
                  /token/i.test(label) ? 'installSheet.createTokenAt' : 'installSheet.getKeyAt',
                  { host: link.host },
                ),
              }
            : null
        }
        error={errors[input.name]}
        end={end?.(input.name)}
        value={values[input.name] ?? ''}
        onChange={(event) => onChange(input.name, event.target.value)}
      />
    )
  }
  return (
    <>
      {main.map((input, index) => field(input, index === 0))}
      {more.length > 0 && (
        <MoreValues key={String(openMore)} open={openMore}>
          {more.map((input) => field(input, false))}
        </MoreValues>
      )}
    </>
  )
}
