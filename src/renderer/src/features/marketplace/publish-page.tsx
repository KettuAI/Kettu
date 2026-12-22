// The publish page's own parts. The page is the item page itself; these are the only things an
// author sees that others do not: the publish bar, the dashed blocks edited in place, the tags
// that say where a block's text came from, the language menu, what is left, and the panel that
// publishes.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AiMagicIcon,
  Alert02Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  File01Icon,
  GithubIcon,
  Globe02Icon,
  InformationCircleIcon,
  LanguageSkillIcon,
  Link01Icon,
  LockIcon,
  PencilEdit02Icon,
  RefreshIcon,
  Tick02Icon,
  TranslateIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  languageState,
  type LanguageState,
  type LeftItem,
  type ListingText,
} from '@shared/market-listing-text'
import type { ListingOrigin } from '@shared/market-inspect'
import { lineLength, type PublishVisibility } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { languageName } from './publish-language'

const glideOptions = pageGlide('.pp-pop__r:not(:disabled)', '[data-on], :focus-visible')

export type PublishMode = 'edit' | 'preview'

/** Where a block's text came from, as its tag says. */
export type SourceKind = 'repository' | 'file' | 'machine' | 'agent' | 'confirmed' | 'computed'

const SOURCE_ICON: Record<SourceKind, IconSvgElement> = {
  repository: GithubIcon,
  file: File01Icon,
  machine: TranslateIcon,
  agent: AiMagicIcon,
  confirmed: UserIcon,
  computed: RefreshIcon,
}

/** The small tag after a filled block that says where its text came from. */
export function SourceTag({ kind, children }: { kind: SourceKind; children: ReactNode }) {
  return (
    <span className="pp-src" data-k={kind}>
      <Icon icon={SOURCE_ICON[kind]} size={12} />
      {children}
    </span>
  )
}

/** Which file of a repository, or what GitHub says of it, a block came from. */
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

/** A block changed in Kettu, which the repository no longer sets, with the way back to it. */
export function PinnedTag({ busy, onUnpin }: { busy: boolean; onUnpin: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <SourceTag kind="confirmed">
      {t('publishPage.tag.pinned')}
      <button type="button" className="pf-link" disabled={busy} onClick={onUnpin}>
        {t('publishPage.tag.unpin')}
      </button>
    </SourceTag>
  )
}

/**
 * A block an author can change: in Edit it has a dashed frame and, on hover, a pen; a click opens
 * it in place. In Preview it is only its content, as others see it.
 */
export function Editable({
  mode,
  inline,
  label,
  onEdit,
  focus,
  children,
}: {
  mode: PublishMode
  inline?: boolean
  /** What a screen reader hears for the click that edits it. */
  label: string
  onEdit?: () => void
  /** The block is being edited now. */
  focus?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  if (mode === 'preview') return <>{children}</>
  const Tag = inline ? 'span' : 'div'
  return (
    <Tag className="pp-ed" data-inline={inline || undefined} data-focus={focus || undefined}>
      {children}
      {onEdit && !focus && (
        <button type="button" className="pp-ed__hit" aria-label={label} onClick={onEdit}>
          <span className="pp-ed__pen" aria-hidden="true">
            <Icon icon={PencilEdit02Icon} size={11} />
            {t('publishPage.clickToEdit')}
          </span>
        </button>
      )}
    </Tag>
  )
}

/** The publish bar's state: a draft, refused, in review, or listed already. */
export type BarState = 'draft' | 'refused' | 'held' | 'listed'

/** The bar across the top of the page: state, title, where it came from, and the controls. */
export function PublishBar({
  state,
  title,
  sub,
  mode,
  onMode,
  language,
  left,
  primary,
}: {
  state: BarState
  title: ReactNode
  sub: ReactNode
  mode: PublishMode
  onMode: (mode: PublishMode) => void
  language: ReactNode
  left: ReactNode
  primary: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="pp-bar" role="region" aria-label={t('publishPage.barLabel')}>
      <div className="pp-bar__t">
        <b>
          <span className="pp-state" data-k={state}>
            {t(`publishPage.state.${state}`)}
          </span>
          <span className="pp-bar__title">{title}</span>
        </b>
        <small data-selectable="">{sub}</small>
      </div>
      <div className="pp-bar__acts">
        <SegmentedControl
          aria-label={t('publishPage.modeLabel')}
          variant="tray"
          size="sm"
          value={mode}
          onChange={onMode}
          options={[
            { value: 'edit', label: t('publishPage.mode.edit') },
            { value: 'preview', label: t('publishPage.mode.preview') },
          ]}
        />
        {language}
        {left}
        {primary}
      </div>
    </div>
  )
}

function stateTag(
  state: LanguageState,
  manifest: string | null,
  mine: boolean,
  t: TFunction<'marketplace'>,
): ReactNode {
  if (state === 'original') {
    return (
      <SourceTag kind="file">
        {manifest
          ? t('publishPage.lang.originalFrom', { file: manifest })
          : t('publishPage.lang.original')}
      </SourceTag>
    )
  }
  if (state === 'confirmed')
    return <SourceTag kind="confirmed">{t('publishPage.lang.confirmed')}</SourceTag>
  if (state === 'machine') {
    return (
      <SourceTag kind="machine">
        {mine ? t('publishPage.lang.machineYours') : t('publishPage.lang.machine')}
      </SourceTag>
    )
  }
  if (state === 'later') {
    return <SourceTag kind="machine">{t('publishPage.lang.machineLater')}</SourceTag>
  }
  return <span className="pp-lang__none">{t('publishPage.lang.missing')}</span>
}

/**
 * The language menu: the original and every interface language Kettu has, each saying who wrote
 * it; picking one shows the whole page in it.
 */
export function LanguageMenu({
  listing,
  languages,
  current,
  manifest,
  onPick,
}: {
  listing: ListingText
  languages: readonly string[]
  current: string
  manifest: string | null
  onPick: (code: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const mine = currentLocale()
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button type="button" className="pp-chip" aria-label={t('publishPage.lang.label')}>
            <Icon icon={LanguageSkillIcon} size={14} />
            {languageName(current)}
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        }
      />
      <PopoverContent align="end" sideOffset={6} className="pp-pop pp-pop--lang">
        <div className="pp-pop__h">{t('publishPage.lang.title')}</div>
        <div ref={glideOptions} role="listbox" aria-label={t('publishPage.lang.label')}>
          {languages.map((code) => (
            <button
              key={code}
              type="button"
              role="option"
              aria-selected={code === current}
              className="pp-pop__r"
              data-on={code === current || undefined}
              onClick={() => {
                onPick(code)
                setOpen(false)
              }}
            >
              <span>{languageName(code)}</span>
              {stateTag(languageState(listing, code), manifest, code === mine, t)}
            </button>
          ))}
        </div>
        <hr />
        <div className="pp-pop__f">{t('publishPage.lang.foot')}</div>
      </PopoverContent>
    </Popover>
  )
}

/** One row of what is left, with the way to it. */
export interface LeftRow {
  key: string
  item: LeftItem
  title: string
  why: string
  action?: { label: string; run: () => void }
}

/**
 * 还差 N 项: what still blocks publishing and what is only suggested, or 可以发布 when nothing
 * blocks it; the last line says how the automatic checks went.
 */
export function LeftMenu({
  blocking,
  suggested,
  checks,
}: {
  blocking: LeftRow[]
  suggested: LeftRow[]
  checks: { ok: boolean; title: string; line: string }
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const row = (left: LeftRow, kind: 'w' | 'i') => (
    <div key={left.key} className="pp-pop__r" data-static="">
      <span className="pp-pop__ic" data-k={kind}>
        <Icon icon={kind === 'w' ? Alert02Icon : InformationCircleIcon} size={15} />
      </span>
      <span className="pp-pop__text">
        {left.title}
        <small>{left.why}</small>
      </span>
      {left.action && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setOpen(false)
            left.action!.run()
          }}
        >
          {left.action.label}
        </Button>
      )}
    </div>
  )
  const n = blocking.length
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button type="button" className="pp-left" data-ok={n === 0 || undefined}>
            <Icon icon={n === 0 ? Tick02Icon : Alert02Icon} size={14} />
            {n === 0 ? t('publishPage.left.ready') : t('publishPage.left.count', { count: n })}
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        }
      />
      <PopoverContent align="end" sideOffset={6} className="pp-pop pp-pop--left">
        {n > 0 && (
          <>
            <div className="pp-pop__h">{t('publishPage.left.blocking')}</div>
            {blocking.map((left) => row(left, 'w'))}
            <hr />
          </>
        )}
        {suggested.length > 0 && (
          <>
            <div className="pp-pop__h">{t('publishPage.left.suggested')}</div>
            {suggested.map((left) => row(left, 'i'))}
            <hr />
          </>
        )}
        <div className="pp-pop__r" data-static="">
          <span className="pp-pop__ic" data-k={checks.ok ? 'y' : 'w'}>
            <Icon icon={checks.ok ? CheckmarkCircle02Icon : Alert02Icon} size={15} />
          </span>
          <span className="pp-pop__text">
            {checks.title}
            <small>{checks.line}</small>
          </span>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * The one line edited in place: the text, the original under it when this is another language,
 * the count, where it came from, and Confirm.
 */
export function LineEditor({
  value,
  original,
  origin,
  max,
  invalid,
  hint,
  onChange,
  onDone,
  onCancel,
}: {
  value: string
  /** The original language's line, shown under another language's. */
  original: string | null
  origin: SourceKind
  max: number
  invalid: boolean
  hint: string | null
  onChange: (value: string) => void
  onDone: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation('marketplace')
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    input.current?.focus()
  }, [])
  return (
    <div className="pp-ie" data-invalid={invalid || undefined}>
      <textarea
        ref={input}
        className="pp-ie__tx"
        rows={1}
        value={value}
        aria-label={t('publishPage.block.line')}
        aria-invalid={invalid}
        onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/g, ' '))}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter' || event.key === 'Escape') {
            event.preventDefault()
            if (event.key === 'Enter') onDone()
            else onCancel()
          }
        }}
      />
      {original !== null && (
        <div className="pp-ie__orig" data-selectable="">
          {t('publishPage.originalIs', { text: original })}
        </div>
      )}
      {hint && <div className="pp-ie__hint">{hint}</div>}
      <div className="pp-ie__f">
        {origin === 'machine' && (
          <SourceTag kind="machine">{t('publishPage.lang.machineShort')}</SourceTag>
        )}
        <span className="pp-ie__cnt" data-invalid={invalid || undefined}>
          {lineLength(value.trim())} / {max}
        </span>
        <span className="pp-sp" />
        <Button size="sm" variant="primary" disabled={invalid} onClick={onDone}>
          {t('publishPage.confirm')}
        </Button>
      </div>
    </div>
  )
}

/** The three ways a listing can be seen, as the publish panel offers them. */
export interface VisibilityCard {
  value: PublishVisibility
  title: string
  line: string
}

const VIS_ICON: Record<PublishVisibility, IconSvgElement> = {
  public: Globe02Icon,
  link: Link01Icon,
  private: LockIcon,
}

/** The cards to pick who can see it; the picked one is filled light blue, with no check mark. */
export function VisibilityCards({
  cards,
  value,
  onChange,
  label,
}: {
  cards: VisibilityCard[]
  value: PublishVisibility
  onChange: (value: PublishVisibility) => void
  label: string
}) {
  return (
    <div className="pp-vis" role="radiogroup" aria-label={label} data-n={cards.length}>
      {cards.map((card) => (
        <button
          key={card.value}
          type="button"
          role="radio"
          aria-checked={value === card.value}
          className="pp-vis__c"
          data-on={value === card.value || undefined}
          onClick={() => onChange(card.value)}
        >
          <b>
            <Icon icon={VIS_ICON[card.value]} size={14} />
            {card.title}
          </b>
          <small>{card.line}</small>
        </button>
      ))}
    </div>
  )
}
