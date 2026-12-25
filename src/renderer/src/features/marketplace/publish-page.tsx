// What a draft has that the page of a thing does not: the bar with its state, Edit and Preview, the
// language and what is left; the texts written where they stand; and the small words that say where
// a text came from.

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import {
  AiMagicIcon,
  Alert02Icon,
  File01Icon,
  GithubIcon,
  InformationCircleIcon,
  RefreshIcon,
  TranslateIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { languageState, type ListingText } from '@shared/market-listing-text'
import type { ListingOrigin } from '@shared/market-inspect'
import { lineLength } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { currentLocale } from '@renderer/lib/i18n'
import { cn } from '@renderer/lib/utils'
import { MadeBy } from './market-person'
import type { Maker } from './makers'
import { BackLink, Facts, FilterBar, MarketChoice, MarketPick, type MarketFact } from './market-ui'
import { MarketAway } from './parts'
import { languageName } from './publish-language'
import './market-publish.css'

export type PublishMode = 'edit' | 'preview'

/** Where a text came from, as the word after it says. */
export type SourceKind = 'repository' | 'file' | 'machine' | 'agent' | 'confirmed' | 'computed'

const SOURCE_ICON: Record<SourceKind, IconSvgElement> = {
  repository: GithubIcon,
  file: File01Icon,
  machine: TranslateIcon,
  agent: AiMagicIcon,
  confirmed: UserIcon,
  computed: RefreshIcon,
}

export function SourceTag({ kind, children }: { kind: SourceKind; children: ReactNode }) {
  return (
    <span className="mkt-from">
      <Icon icon={SOURCE_ICON[kind]} size={12} />
      {children}
    </span>
  )
}

/** Which file of a repository, or what GitHub says of it, a text came from. */
export function OriginTag({ origin }: { origin: ListingOrigin }) {
  const { t } = useTranslation('marketplace')
  return (
    <SourceTag kind="repository">
      {'file' in origin
        ? t('publishPage.tag.repositoryFile', { file: origin.file })
        : 'release' in origin
          ? t('publishPage.tag.release', { tag: origin.release })
          : t('publishPage.tag.repositoryInfo')}
    </SourceTag>
  )
}

/** A text changed in Kettu, which the repository no longer sets, with the way back to it. */
export function PinnedTag({ busy, onUnpin }: { busy: boolean; onUnpin: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <SourceTag kind="confirmed">
      {t('publishPage.tag.pinned')}
      <button type="button" disabled={busy} onClick={onUnpin}>
        {t('publishPage.tag.unpin')}
      </button>
    </SourceTag>
  )
}

/** Where in the text a click fell, so writing goes on from there; its end when that is unknown. */
function offsetAt(within: HTMLElement, x: number, y: number): number | null {
  const at = document.caretPositionFromPoint?.(x, y)
  if (!at || !within.contains(at.offsetNode)) return null
  return at.offsetNode.nodeType === Node.TEXT_NODE ? at.offset : null
}

/**
 * A text of the listing written where it stands: read, it is only the text; a click turns it into
 * a field of the same size and letters. Enter and leaving it keep it, Escape puts it back.
 */
export function InPlace({
  mode,
  editing,
  label,
  value,
  children,
  max,
  invalid = false,
  note,
  onOpen,
  onChange,
  onDone,
  onCancel,
}: {
  mode: PublishMode
  editing: boolean
  /** What the field is, for those who cannot see where it stands. */
  label: string
  /** What the field holds, which can be empty while another language's text shows. */
  value: string
  /** The text as it reads. */
  children: ReactNode
  /** The most it may be wide, which counts along while it is written. */
  max?: number
  invalid?: boolean
  /** What helps to write it, under the field. */
  note?: ReactNode
  onOpen: () => void
  onChange: (value: string) => void
  onDone: () => void
  onCancel: () => void
}) {
  const from = useRef<number | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!editing) return
    const area = field.current
    if (!area) return
    const at = from.current ?? area.value.length
    area.focus()
    area.setSelectionRange(at, at)
  }, [editing])
  if (mode === 'preview') return <>{children}</>
  if (!editing) {
    const open = (at: number | null) => {
      from.current = at
      onOpen()
    }
    return (
      <span
        data-edit=""
        role="button"
        tabIndex={0}
        aria-label={label}
        onClick={(event) => open(offsetAt(event.currentTarget, event.clientX, event.clientY))}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          open(null)
        }}
      >
        {children}
      </span>
    )
  }
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      onDone()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
  }
  return (
    <span className="mkt-inplace">
      <textarea
        ref={field}
        data-edit=""
        rows={1}
        value={value}
        aria-label={label}
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/g, ' '))}
        onBlur={onDone}
        onKeyDown={keys}
      />
      {(max !== undefined || note) && (
        <small data-invalid={invalid || undefined}>
          {note && <span>{note}</span>}
          {max !== undefined && (
            <span>
              {lineLength(value.trim())} / {max}
            </span>
          )}
        </small>
      )}
    </span>
  )
}

/** How the thing stands: a draft, refused, in review, or out for the people its publisher chose. */
export function StandingTag({
  tone,
  children,
}: {
  tone?: 'red' | 'green' | 'gray'
  children: ReactNode
}) {
  return (
    <span className="mkt-tag" data-tone={tone}>
      {children}
    </span>
  )
}

/** The bar that stays over a draft, with at most one main step at its end. */
export function DraftBar({
  onBack,
  standing,
  word,
  mode,
  onMode,
  language,
  left,
  children,
}: {
  onBack: () => void
  standing: ReactNode
  /** Something else to know, after how it stands. */
  word?: ReactNode
  mode: PublishMode
  onMode: (mode: PublishMode) => void
  language: ReactNode
  left?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <FilterBar className="mkt-draftbar">
      <BackLink label={t('market.publish.title')} onBack={onBack} />
      {standing}
      {word && <span className="mkt-hint">{word}</span>}
      <span className="flex-1" />
      {mode === 'edit' && <span className="mkt-hint">{t('market.publish.clickToEdit')}</span>}
      <SegmentedControl
        aria-label={t('publishPage.modeLabel')}
        variant="tray"
        value={mode}
        onChange={onMode}
        options={[
          { value: 'edit', label: t('market.publish.edit') },
          { value: 'preview', label: t('market.publish.preview') },
        ]}
      />
      {language}
      {left}
      {children}
    </FilterBar>
  )
}

/**
 * The language the page shows and is written in: the original and every language Kettu speaks, each
 * saying who wrote its text.
 */
export function LanguagePick({
  listing,
  languages,
  current,
  manifest,
  onPick,
}: {
  listing: ListingText
  languages: readonly string[]
  current: string
  /** The file the original was read from; null for a listing, which keeps its own. */
  manifest: string | null
  onPick: (code: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const mine = currentLocale()
  const words = (code: string): string => {
    const state = languageState(listing, code)
    if (state === 'original') {
      return manifest
        ? t('publishPage.lang.originalFrom', { file: manifest })
        : t('publishPage.lang.original')
    }
    if (state === 'machine') {
      return t(code === mine ? 'publishPage.lang.machineYours' : 'publishPage.lang.machine')
    }
    if (state === 'later') return t('publishPage.lang.machineLater')
    return t(state === 'confirmed' ? 'publishPage.lang.confirmed' : 'publishPage.lang.missing')
  }
  return (
    <MarketPick label={languageName(current)} menuLabel={t('publishPage.lang.label')}>
      {(close) => (
        <>
          {languages.map((code) => (
            <MarketChoice
              key={code}
              on={code === current}
              label={languageName(code)}
              line={words(code)}
              onSelect={() => {
                close()
                onPick(code)
              }}
            />
          ))}
          <p className="mkt-menu-note">{t('publishPage.lang.foot')}</p>
        </>
      )}
    </MarketPick>
  )
}

/** One thing that is left, with the way to it. */
export interface LeftRow {
  key: string
  title: string
  why: string
  run: () => void
}

/** How many things still keep it from being published, each with the way to it. */
export function LeftPick({ blocking, suggested }: { blocking: LeftRow[]; suggested: LeftRow[] }) {
  const { t } = useTranslation('marketplace')
  const n = blocking.length
  if (n === 0) return null
  return (
    <MarketPick
      className="mkt-left"
      label={t('market.publish.left', { count: n, value: n })}
      menuLabel={t('publishPage.left.blocking')}
    >
      {(close) =>
        [...blocking, ...suggested].map((row, index) => (
          <MarketChoice
            key={row.key}
            icon={index < n ? Alert02Icon : InformationCircleIcon}
            label={row.title}
            line={row.why}
            onSelect={() => {
              close()
              row.run()
            }}
          />
        ))
      }
    </MarketPick>
  )
}

/** The page of a thing as others will see it, with its facts beside it. */
export function DraftArticle({
  mode,
  tile,
  title,
  maker,
  kindLabel,
  line,
  facts,
  side,
  children,
}: {
  mode: PublishMode
  tile: ReactNode
  title: ReactNode
  maker: Maker | null
  kindLabel: ReactNode
  line: ReactNode
  facts: readonly (MarketFact | null | false | undefined)[]
  side?: ReactNode
  children: ReactNode
}) {
  return (
    <MarketAway>
      <article className={cn('mkt-item', mode === 'edit' && 'mkt-ed')}>
        <div className="mkt-item__top">
          <header className="mkt-hero">
            {tile}
            <div>
              <h1>{title}</h1>
              <div className="mkt-pick__meta">
                {maker && (
                  <>
                    <MadeBy maker={maker} size={18} />
                    <span>·</span>
                  </>
                )}
                <span>{kindLabel}</span>
              </div>
            </div>
          </header>
          {line && <div className="mkt-lede">{line}</div>}
        </div>
        <aside className="mkt-side">
          <div className="mkt-side__a">
            <Facts items={facts} />
          </div>
          {side}
        </aside>
        <div className="mkt-main">{children}</div>
      </article>
    </MarketAway>
  )
}
