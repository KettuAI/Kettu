// The publish page's blocks beyond the name, the one line and the README: the categories, the
// example requests, and the license and homepage. The page leaves these blocks out for a service
// that says it does not keep them.

import { useState, type ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { authorLink } from '@shared/listing-links'
import { CATEGORIES } from '@shared/market-categories'
import { LICENSE_ID, LISTING_EXAMPLES_MAX } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { pageGlide } from '@renderer/lib/row-glide'
import { Editable, type PublishMode } from './publish-page'

const glideOptions = pageGlide('.pp-pop__r:not(:disabled)', '[data-on], :focus-visible')

/** A category's name, from the same list Skills groups by. */
function useCategoryName(): (slug: string) => string {
  const { t } = useTranslation('marketplace')
  return (slug) => t(`skills.categories.${slug}`, { defaultValue: slug })
}

/** The categories of a listing: a menu of Kettu's categories in Edit, the words in Preview. */
export function CategoryPicker({
  mode,
  value,
  max,
  open,
  onOpenChange,
  onChange,
}: {
  mode: PublishMode
  value: string[]
  /** One for a service that keeps one category, two for one that keeps two. */
  max: number
  open: boolean
  onOpenChange: (open: boolean) => void
  onChange: (next: string[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const name = useCategoryName()
  const words = value.map(name).join(' · ')
  if (mode === 'preview') return value.length > 0 ? <span>{words}</span> : null
  const toggle = (slug: string) => {
    if (max === 1) {
      onChange([slug])
      onOpenChange(false)
      return
    }
    if (value.includes(slug)) onChange(value.filter((item) => item !== slug))
    else if (value.length < max) onChange([...value, slug])
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="pp-ed pp-cat"
            data-inline=""
            data-warn={value.length === 0 || undefined}
            aria-label={t('publishPage.block.category')}
          >
            {value.length > 0 ? words : t('publishPage.category.pick')}
          </button>
        }
      />
      <PopoverContent align="start" sideOffset={6} className="pp-pop pp-pop--cat">
        <div className="pp-pop__h">
          {max > 1 ? t('publishPage.category.titleMany', { max }) : t('publishPage.category.title')}
        </div>
        <div
          ref={glideOptions}
          role="listbox"
          aria-multiselectable={max > 1 || undefined}
          aria-label={t('publishPage.block.category')}
        >
          {CATEGORIES.map((slug) => {
            const on = value.includes(slug)
            return (
              <button
                key={slug}
                type="button"
                role="option"
                aria-selected={on}
                className="pp-pop__r"
                data-on={on || undefined}
                disabled={!on && max > 1 && value.length >= max}
                onClick={() => toggle(slug)}
              >
                <span>{name(slug)}</span>
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Why the service refused the version, beside the block it is about. */
export function RefusedHere({ reason }: { reason: string }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="pp-why" role="note">
      <Icon icon={Alert02Icon} size={16} />
      <div>
        <b>{t('publishPage.refused.here')}</b>
        <span data-selectable="">{reason}</span>
      </div>
    </div>
  )
}

/** The example requests: chips in Preview, one per line to edit in Edit. */
export function ExamplesBlock({
  mode,
  examples,
  onChange,
}: {
  mode: PublishMode
  examples: string[]
  onChange: (next: string[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  if (mode === 'preview') {
    if (examples.length === 0) return <p className="pp-quiet">{t('publishPage.examples.none')}</p>
    return (
      <div className="pp-says">
        {examples.map((line) => (
          <span key={line} className="pp-say">
            {line}
          </span>
        ))}
      </div>
    )
  }
  if (editing) {
    const lines = draft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const over = lines.length > LISTING_EXAMPLES_MAX
    return (
      <div className="pp-ie" data-tall="" data-invalid={over || undefined}>
        <textarea
          autoFocus
          className="pp-ie__tx"
          rows={4}
          value={draft}
          aria-label={t('publishPage.block.examples')}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="pp-ie__f">
          <span>{t('publishPage.examples.hint')}</span>
          <span className="pp-sp" />
          <span className="pp-ie__cnt" data-invalid={over || undefined}>
            {lines.length} / {LISTING_EXAMPLES_MAX}
          </span>
          <Button
            size="sm"
            variant="primary"
            disabled={over}
            onClick={() => {
              onChange(lines.map((line) => line.slice(0, 240)))
              setEditing(false)
            }}
          >
            {t('publishPage.confirm')}
          </Button>
        </div>
      </div>
    )
  }
  return (
    <Editable
      mode={mode}
      label={t('publishPage.block.examples')}
      onEdit={() => {
        setDraft(examples.join('\n'))
        setEditing(true)
      }}
    >
      {examples.length === 0 ? (
        <p className="pp-ph">{t('publishPage.examples.empty')}</p>
      ) : (
        <div className="pp-says">
          {examples.map((line) => (
            <span key={line} className="pp-say">
              {line}
            </span>
          ))}
        </div>
      )}
    </Editable>
  )
}

/** One line of the license and homepage block: its value, or a field to change it in Edit. */
function LinkLine({
  mode,
  label,
  value,
  placeholder,
  valid,
  invalidText,
  onChange,
  tag,
  show,
}: {
  mode: PublishMode
  label: string
  value: string | null
  placeholder: string
  valid: (text: string) => boolean
  invalidText: string
  onChange: (next: string | null) => void
  tag: ReactNode
  show: (value: string) => ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const trimmed = draft.trim()
  const bad = trimmed !== '' && !valid(trimmed)
  const done = () => {
    if (bad) return
    onChange(trimmed === '' ? null : trimmed)
    setEditing(false)
  }
  return (
    <div className="pp-link">
      <b>{label}</b>
      {editing && mode === 'edit' ? (
        <span className="pp-link__edit">
          <input
            autoFocus
            className="pp-name-input pp-link__input"
            value={draft}
            placeholder={placeholder}
            aria-label={label}
            aria-invalid={bad}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={done}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Enter') done()
              if (event.key === 'Escape') setEditing(false)
            }}
          />
          {bad && <small className="pp-link__bad">{invalidText}</small>}
        </span>
      ) : (
        <Editable
          mode={mode}
          inline
          label={label}
          onEdit={() => {
            setDraft(value ?? '')
            setEditing(true)
          }}
        >
          {value ? show(value) : <span className="pp-ph">{t('publishPage.links.none')}</span>}
        </Editable>
      )}
      {!editing && mode === 'edit' && value && tag}
    </div>
  )
}

/** The license and the homepage. */
export function LinksBlock({
  mode,
  license,
  homepage,
  onLicense,
  onHomepage,
  tags,
}: {
  mode: PublishMode
  license: string | null
  homepage: string | null
  onLicense: (next: string | null) => void
  onHomepage: (next: string | null) => void
  /** What says where each came from. */
  tags: Record<'license' | 'homepage', ReactNode>
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="pp-links">
      <LinkLine
        mode={mode}
        label={t('publishPage.links.license')}
        value={license}
        placeholder="MIT"
        valid={(text) => LICENSE_ID.test(text)}
        invalidText={t('publishPage.links.badLicense')}
        onChange={onLicense}
        tag={tags.license}
        show={(value) => <span>{value}</span>}
      />
      <LinkLine
        mode={mode}
        label={t('publishPage.links.homepage')}
        value={homepage}
        placeholder="https://"
        valid={(text) => /^https:\/\/\S+$/.test(text) && text.length <= 2048}
        invalidText={t('publishPage.links.badHomepage')}
        onChange={onHomepage}
        tag={tags.homepage}
        show={(value) => {
          const href = authorLink(value)
          return href ? (
            <a {...sessionLinkProps(href, null)} data-selectable="">
              {href}
            </a>
          ) : (
            <span data-selectable="">{value}</span>
          )
        }}
      />
    </div>
  )
}
