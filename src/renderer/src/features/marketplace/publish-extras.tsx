// The parts of a draft beyond its name and one line: the category, the license and the website
// among its facts, the sentences to try, and what can still be added.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { linkText } from '@shared/listing-links'
import { CATEGORIES } from '@shared/market-categories'
import { LICENSE_ID, LISTING_EXAMPLES_MAX } from '@shared/market-publish'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { cn } from '@renderer/lib/utils'
import { MarketButton, MarketChoice, MarketPick, Shelf } from './market-ui'
import { InPlace, type PublishMode } from './publish-page'
import { LICENSES, licenseName, useCategoryName } from './publish-words'

/** Where people find it: one of Kettu's categories, or two where the service keeps two. */
export function CategoryPick({
  value,
  max,
  open,
  onOpenChange,
  onChange,
}: {
  value: string[]
  max: number
  open: boolean
  onOpenChange: (open: boolean) => void
  onChange: (next: string[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const name = useCategoryName()
  const pick = (slug: string) => {
    if (max === 1) {
      onChange([slug])
      onOpenChange(false)
    } else if (value.includes(slug)) onChange(value.filter((item) => item !== slug))
    else if (value.length < max) onChange([...value, slug])
  }
  return (
    <MarketPick
      className={cn(value.length > 0 && 'mkt-fact-pick')}
      label={value.length > 0 ? value.map(name).join(' · ') : t('publishPage.category.pick')}
      menuLabel={
        max > 1 ? t('publishPage.category.titleMany', { max }) : t('publishPage.block.category')
      }
      open={open}
      onOpenChange={onOpenChange}
    >
      {() =>
        CATEGORIES.map((slug) => (
          <MarketChoice
            key={slug}
            on={value.includes(slug)}
            label={name(slug)}
            disabled={max > 1 && value.length >= max && !value.includes(slug)}
            onSelect={() => pick(slug)}
          />
        ))
      }
    </MarketPick>
  )
}

/** One value among the facts that is written by hand: Enter keeps it, Escape leaves it as it was. */
function FactField({
  label,
  value,
  placeholder,
  valid,
  invalidText,
  onDone,
}: {
  label: string
  value: string
  placeholder: string
  valid: (text: string) => boolean
  invalidText: string
  /** Null when it was left as it was. */
  onDone: (next: string | null) => void
}) {
  const [text, setText] = useState(value)
  const ended = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const bad = text.trim() !== '' && !valid(text.trim())
  const end = (next: string | null) => {
    if (ended.current) return
    ended.current = true
    onDone(next)
  }
  return (
    <span className="mkt-fact-in" data-invalid={bad || undefined}>
      <input
        ref={input}
        value={text}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={bad || undefined}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => end(bad ? null : text.trim())}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape') end(null)
          else if (event.key === 'Enter' && !bad) end(text.trim())
        }}
      />
      {bad && <small role="alert">{invalidText}</small>}
    </span>
  )
}

/** What others may do with it; it stands out until one is picked. */
export function LicensePick({
  value,
  needed,
  open,
  onOpenChange,
  onChange,
}: {
  value: string | null
  /** Whether it cannot be published without one. */
  needed: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onChange: (next: string | null) => void
}) {
  const { t } = useTranslation('marketplace')
  const [writing, setWriting] = useState(false)
  if (writing) {
    return (
      <FactField
        label={t('market.facts.license')}
        value={value ?? ''}
        placeholder="GPL-3.0-only"
        valid={(text) => LICENSE_ID.test(text)}
        invalidText={t('publishPage.links.badLicense')}
        onDone={(next) => {
          setWriting(false)
          if (next !== null) onChange(next === '' ? null : next)
        }}
      />
    )
  }
  const own = value !== null && !LICENSES.some((each) => each.id === value)
  return (
    <MarketPick
      className={cn((value !== null || !needed) && 'mkt-fact-pick')}
      label={value !== null ? licenseName(value) : t('market.publish.license')}
      menuLabel={t('market.facts.license')}
      open={open}
      onOpenChange={onOpenChange}
    >
      {(close) => (
        <>
          {(own ? [...LICENSES, { id: value, name: value }] : LICENSES).map((each) => (
            <MarketChoice
              key={each.id}
              on={each.id === value}
              label={each.name}
              onSelect={() => {
                close()
                onChange(each.id)
              }}
            />
          ))}
          <DropdownMenuSeparator />
          <MarketChoice
            label={t('market.draft.otherLicense')}
            onSelect={() => {
              close()
              setWriting(true)
            }}
          />
          {value !== null && !needed && (
            <MarketChoice
              label={t('market.draft.noLicense')}
              onSelect={() => {
                close()
                onChange(null)
              }}
            />
          )}
        </>
      )}
    </MarketPick>
  )
}

/** The website among the facts, written there. */
export function WebsiteFact({
  value,
  writing,
  onWriting,
  onChange,
}: {
  value: string | null
  writing: boolean
  onWriting: (on: boolean) => void
  onChange: (next: string | null) => void
}) {
  const { t } = useTranslation('marketplace')
  if (!writing) {
    return (
      <button type="button" className="mkt-fact-go" onClick={() => onWriting(true)}>
        {value ? linkText(value) : t('publishPage.links.none')}
      </button>
    )
  }
  return (
    <FactField
      label={t('market.facts.website')}
      value={value ?? ''}
      placeholder="https://"
      valid={(text) => /^https:\/\/\S+$/.test(text) && text.length <= 2048}
      invalidText={t('publishPage.links.badHomepage')}
      onDone={(next) => {
        onWriting(false)
        if (next !== null) onChange(next === '' ? null : next)
      }}
    />
  )
}

/** The most one sentence may be long. */
const EXAMPLE_CHARS = 240

/** The sentences to try, each written in its own row; one left empty is taken out. */
export function ExamplesShelf({
  mode,
  examples,
  tag,
  at,
  onAt,
  onChange,
}: {
  mode: PublishMode
  examples: string[]
  /** Where they came from, while they are as they came. */
  tag?: ReactNode
  /** The row being written; one past the last is a new one. */
  at: number | null
  onAt: (at: number | null) => void
  onChange: (next: string[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const [text, setText] = useState('')
  const open = (index: number) => {
    onAt(index)
    setText(examples[index] ?? '')
  }
  const done = () => {
    if (at === null) return
    onAt(null)
    setText('')
    const said = text.trim().slice(0, EXAMPLE_CHARS)
    if (said === (examples[at] ?? '')) return
    const next = examples.toSpliced(at, 1, ...(said ? [said] : []))
    onChange(next.slice(0, LISTING_EXAMPLES_MAX))
  }
  const adding = at === examples.length
  if (examples.length === 0 && !adding) return null
  const rows = adding ? [...examples, ''] : examples
  return (
    <Shelf
      title={t('market.item.tryAsking')}
      end={
        mode === 'edit' && (
          <span className="mkt-shelf__end">
            {tag}
            {examples.length < LISTING_EXAMPLES_MAX && (
              <MarketButton look="quiet" onClick={() => open(examples.length)}>
                {t('market.draft.addExample')}
              </MarketButton>
            )}
          </span>
        )
      }
    >
      <div className="mkt-ex">
        {rows.map((example, index) => (
          <div key={index}>
            <span>
              <InPlace
                mode={mode}
                editing={at === index}
                label={t('market.draft.exampleNth', { n: index + 1 })}
                value={text}
                onOpen={() => open(index)}
                onChange={(next) => setText(next.slice(0, EXAMPLE_CHARS))}
                onDone={done}
                onCancel={() => {
                  onAt(null)
                  setText('')
                }}
              >
                {example}
              </InPlace>
            </span>
          </div>
        ))}
      </div>
    </Shelf>
  )
}

/** Something the page can still have; what an agent can write as well offers that beside it. */
export interface MoreItem {
  label: string
  run: () => void
  byAgent?: () => void
}

/** What the page can still have, in one quiet line under everything it has. */
export function AddMore({
  items,
  busy,
}: {
  items: readonly (MoreItem | null | false)[]
  /** An agent is writing. */
  busy: boolean
}) {
  const { t } = useTranslation('marketplace')
  const shown = items.filter((item): item is MoreItem => Boolean(item))
  const written = shown.find((item) => item.byAgent)
  if (shown.length === 0) return null
  return (
    <div className="mkt-more">
      <span>{t('market.draft.canAdd')}</span>
      {shown.map((item) => (
        <MarketButton key={item.label} look="quiet" onClick={item.run}>
          {item.label}
        </MarketButton>
      ))}
      {written && (
        <MarketButton look="quiet" busy={busy} onClick={written.byAgent}>
          {t('market.draft.agentDescribes')}
        </MarketButton>
      )}
    </div>
  )
}

/** Beside the part of the page a review was about. */
export function RefusedHere() {
  const { t } = useTranslation('marketplace')
  return <p className="mkt-refused">{t('publishPage.refused.here')}</p>
}
