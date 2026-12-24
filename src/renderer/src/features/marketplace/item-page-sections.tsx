// The one-column item page's shared sections: screenshots, what happens after you install
// (worked out from the files) and the description in the interface language.

import { useState, type ReactNode } from 'react'
import { ArrowDown01Icon, LanguageSquareIcon, TranslateIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { languageTag, pickLocalized } from '@shared/listing-locale'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Markdown } from '@renderer/features/session/markdown'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { languageName, type ReadmeVersion } from './item-page-facts'
import type { NeedGroup, NeedItem } from './item-page-model'

/** The listing's screenshots, in order; nothing when it has none. */
export function ScreenshotsSection({
  images,
}: {
  images: readonly { src: string; alt: string }[]
}) {
  const { t } = useTranslation('marketplace')
  if (images.length === 0) return null
  return (
    <section>
      <h2>{t('itemPage.v5.screenshots')}</h2>
      <div className="mx-shots" data-count={Math.min(images.length, 3)}>
        {images.map((image) => (
          <img key={image.src} className="mx-shots__img" src={image.src} alt={image.alt} />
        ))}
      </div>
    </section>
  )
}

const GROUP_ORDER: readonly NeedGroup[] = ['adds', 'prepare', 'can', 'who']

/**
 * What happens after you install: worked out from the listing's files (what it adds, what you
 * prepare, what it can reach), so its publisher cannot edit it.
 */
export function WhatHappensSection({
  items,
  extra,
}: {
  items: readonly NeedItem[]
  /** Rows of a group the needs do not cover, such as who an installed skill is for. */
  extra?: Partial<Record<NeedGroup, ReactNode>>
}) {
  const { t } = useTranslation('marketplace')
  const groups = GROUP_ORDER.map((group) => ({
    group,
    items: items.filter((item) => (item.group ?? 'can') === group),
    extra: extra?.[group] ?? null,
  })).filter((entry) => entry.items.length > 0 || entry.extra)
  if (groups.length === 0) return null
  return (
    <section>
      <div className="mx-sec-head">
        <h2>{t('itemPage.v5.whatHappens.title')}</h2>
        <span className="mx-sec-head__end">{t('itemPage.v5.whatHappens.computed')}</span>
      </div>
      <div className="mx-happens">
        {groups.map(({ group, items: rows, extra: more }) => (
          <div key={group} className="mx-happens__row">
            <span className="mx-happens__label">{t(`itemPage.v5.whatHappens.${group}`)}</span>
            <div className="mx-happens__items">
              {rows.map((item) => (
                <div key={item.title} className="mx-happens__item" data-tone={item.tone}>
                  <Icon icon={item.icon} size={15} />
                  <span>
                    <b>{item.title}</b>
                    {item.detail && <small>{item.detail}</small>}
                  </span>
                </div>
              ))}
              {more}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

/** The menu key of the publisher's own text, whatever its language; no language tag has a colon. */
const ORIGINAL = ':original'

/**
 * The listing's description, as Markdown: in the interface language when it has one, with a small language
 * button by the heading. With only the original in another language it says so and offers to
 * translate it with the local model, for this page only.
 */
export function ListingReadme({
  heading,
  original,
  versions = [],
  foot,
}: {
  heading?: string
  /** The text as its publisher wrote it; `lang` null when the listing does not say. */
  original: { lang: string | null; text: string }
  /** The same text in other languages. */
  versions?: readonly ReadmeVersion[]
  foot?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const ui = currentLocale()
  const originalVersion: ReadmeVersion = { lang: original.lang ?? '', text: original.text }
  const others = versions.filter(
    (version) => !original.lang || languageTag(version.lang) !== languageTag(original.lang),
  )
  // The menu's entries by key: the original under its own key, translations by their tag.
  const all: { key: string; version: ReadmeVersion; original: boolean }[] = [
    { key: ORIGINAL, version: originalVersion, original: true },
    ...others.map((version) => ({ key: version.lang, version, original: false })),
  ].filter((entry) => entry.version.text.trim() !== '')
  const picked = pickLocalized(
    Object.fromEntries(others.map((version) => [version.lang, version])),
    ui,
    {
      original: originalVersion,
      originalLanguage: original.lang,
      usable: (version) => version.text.trim() !== '',
    },
  )
  const pickedKey = !picked || picked.original ? ORIGINAL : picked.value.lang
  const [chosen, setChosen] = useState<string | null>(null)
  const [translation, setTranslation] = useState<{
    state: 'idle' | 'busy' | 'done' | 'failed'
    text?: string
    error?: string
    /** No agent or model can translate, so Settings has the way out. */
    noModel?: boolean
    showOriginal?: boolean
  }>({ state: 'idle' })

  const shownKey = chosen ?? pickedKey
  const shownEntry = all.find((entry) => entry.key === shownKey) ?? all[0] ?? null
  const shown = shownEntry?.version ?? originalVersion
  const shownText = shown.text
  const isOriginal = !shownEntry || shownEntry.original
  const inUiLanguage =
    shownKey === pickedKey && (picked?.match === 'exact' || picked?.match === 'region')
  // Nothing written in the interface language: offer the local model's translation.
  const canTranslate =
    original.text.trim() !== '' &&
    (!picked || picked.match === 'english' || picked.match === 'original')
  const showingTranslation = translation.state === 'done' && !translation.showOriginal

  const translate = () => {
    setTranslation({ state: 'busy' })
    scope
      .request('market.translateListing', { text: original.text, language: ui })
      .then((result) => setTranslation({ state: 'done', text: result.translation }))
      .catch((error: unknown) => {
        // The host logs why its translation failed; this covers a request that never got there.
        console.warn(`Could not translate a listing: ${errorCode(error) ?? 'unknown_error'}`)
        setTranslation({
          state: 'failed',
          error: errorMessage(error),
          noModel: errorCode(error) === 'unavailable',
        })
      })
  }

  const languageMenu =
    all.length > 1 ? (
      <Dropdown
        align="end"
        items={all.map((entry) => ({
          label: entry.version.lang
            ? languageName(entry.version.lang)
            : t('itemPage.v5.readme.original'),
          description: entry.original
            ? t('itemPage.v5.readme.original')
            : entry.version.machine
              ? t('itemPage.v5.readme.machine')
              : undefined,
          checked: entry.key === shownKey && !showingTranslation,
          onSelect: () => {
            setChosen(entry.key)
            setTranslation((prev) =>
              prev.state === 'done' ? { ...prev, showOriginal: true } : prev,
            )
          },
        }))}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="mx-lang-btn"
            aria-label={t('itemPage.v5.readme.language')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={LanguageSquareIcon} size={14} />
            <span>{shown.lang ? languageName(shown.lang) : t('itemPage.v5.readme.original')}</span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        )}
      />
    ) : null

  const status = (() => {
    if (showingTranslation) {
      return (
        <div className="mx-readme__status">
          <span className="mx-readme__tag">
            <Icon icon={TranslateIcon} size={13} />
            {t('itemPage.v5.readme.machine')}
          </span>
          <button
            type="button"
            className="mx-inline-link"
            onClick={() => setTranslation((prev) => ({ ...prev, showOriginal: true }))}
          >
            {t('itemPage.v5.readme.showOriginal')}
          </button>
        </div>
      )
    }
    if (shown.machine && inUiLanguage) {
      return (
        <div className="mx-readme__status">
          <span className="mx-readme__tag">
            <Icon icon={TranslateIcon} size={13} />
            {t('itemPage.v5.readme.machine')}
          </span>
          <button type="button" className="mx-inline-link" onClick={() => setChosen(ORIGINAL)}>
            {t('itemPage.v5.readme.showOriginal')}
          </button>
        </div>
      )
    }
    if (!canTranslate || !isOriginal) return null
    return (
      <div className="mx-readme__status">
        {original.lang && (
          <span>
            {t('itemPage.v5.readme.originalIs', { language: languageName(original.lang) })}
          </span>
        )}
        {translation.state === 'done' ? (
          <button
            type="button"
            className="mx-inline-link"
            onClick={() => setTranslation((prev) => ({ ...prev, showOriginal: false }))}
          >
            {t('itemPage.v5.readme.showTranslation')}
          </button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon icon={TranslateIcon} size={13} />}
            loading={translation.state === 'busy'}
            onClick={translate}
          >
            {translation.state === 'busy'
              ? t('itemPage.v5.readme.translating')
              : t('itemPage.v5.readme.translate')}
          </Button>
        )}
        {translation.state === 'failed' && (
          <span className="mx-readme__error" role="alert">
            {t('itemPage.v5.readme.translateFailed', { reason: translation.error })}{' '}
            {translation.noModel && (
              <button
                type="button"
                className="mx-inline-link"
                onClick={() => openHostSettingsRow(scope.hostId, 'agents', null, 'light-model')}
              >
                {t('itemPage.v5.readme.chooseModel')}
              </button>
            )}
          </span>
        )}
      </div>
    )
  })()

  if (!original.text.trim() && all.length === 0) return null
  const text = showingTranslation && translation.text ? translation.text : shownText
  return (
    <section>
      <div className="mx-sec-head">
        <h2>{heading ?? t('itemPage.v5.readme.title')}</h2>
        {languageMenu && <span className="mx-sec-head__end">{languageMenu}</span>}
      </div>
      {status}
      <div className="mx-readme" lang={showingTranslation ? ui : shown.lang || undefined}>
        <Markdown markdown={text} className="markdown-compact" hardBreaks={false} />
        {foot && <div className="mx-readme__foot">{foot}</div>}
      </div>
    </section>
  )
}
