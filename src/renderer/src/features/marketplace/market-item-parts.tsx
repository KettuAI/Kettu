// What the page of a thing is made of, whatever the thing is: sentences to try, its publisher's
// pictures and description, the computers that have it, and the rows of its facts.

import { memo, useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { languageTag, pickLocalized } from '@shared/listing-locale'
import { Markdown } from '@renderer/features/session/markdown'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openViewer } from '@renderer/stores/viewer'
import { ComputerRail } from './computer-rail'
import { languageName, type ReadmeVersion } from './item-page-facts'
import { MarketButton, MarketChoice, MarketPick, Shelf } from './market-ui'
import { tryInNewSession } from './ready'
import './market-item-looks.css'

/** Sentences to say to an agent; once the thing is here each opens a new session with it. */
export function AskShelf({
  prompts,
  installed = false,
  onTry,
}: {
  prompts: readonly string[]
  installed?: boolean
  /** What a sentence does instead of opening a new session. */
  onTry?: (prompt: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  if (prompts.length === 0) return null
  const use = onTry ?? (installed ? (text: string) => tryInNewSession(hostId, text) : null)
  return (
    <Shelf title={t('market.item.tryAsking')}>
      <div className="mkt-ex">
        {prompts.map((prompt) =>
          use ? (
            <button key={prompt} type="button" onClick={() => use(prompt)}>
              <span>{prompt}</span>
              <em>{t('market.do.tryNew')}</em>
            </button>
          ) : (
            <div key={prompt}>
              <span data-selectable="">{prompt}</span>
            </div>
          ),
        )}
      </div>
    </Shelf>
  )
}

const SCREENSHOT_URL = /^data:(image\/(?:png|webp|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/

interface ShotsProps {
  images: readonly { src: string; alt: string }[]
}

// Listing pages rebuild the array for translated captions. Avoid parsing unchanged data URLs.
function sameShots({ images: a }: ShotsProps, { images: b }: ShotsProps) {
  return a.length === b.length && a.every(({ src, alt }, i) => src === b[i].src && alt === b[i].alt)
}

/** The publisher's own pictures, in the order they gave them. */
export const ShotsShelf = memo(function ShotsShelf({ images }: ShotsProps) {
  const id = useId()
  const shots = images.flatMap(({ src, alt }, index) => {
    const [, mimeType, data] = SCREENSHOT_URL.exec(src) ?? []
    if (!mimeType || !data || data.length % 4 !== 0) return []
    const source = { kind: 'bytes', media: 'image', mimeType, data } as const
    return [{ src, item: { key: `market-shot:${id}:${index}`, name: null, alt, source } }]
  })
  if (shots.length === 0) return null
  const items = shots.map(({ item }) => item)
  return (
    <div className="mkt-shots">
      {shots.map(({ src, item }) => (
        <button
          key={item.key}
          data-viewer-key={item.key}
          type="button"
          className="focus-ring"
          onClick={({ currentTarget: from }) =>
            openViewer({ sessionId: null, projectPath: null, draft: null, item, items, from })
          }
        >
          <img src={src} alt={item.alt} draggable={false} />
        </button>
      ))}
    </div>
  )
}, sameShots)

/** The key of the publisher's own text, whatever its language; no language tag has a colon. */
const ORIGINAL = ':original'

/**
 * What the publisher wrote about it, in the interface language when there is such a text. A text a
 * machine translated says so; with only the original in another language, the user's own agent can
 * translate it, for this page only.
 */
export function ReadmeShelf({
  title,
  original,
  versions = [],
  foot,
}: {
  title?: ReactNode
  /** The text as its publisher wrote it; `lang` null when the listing does not say. */
  original: { lang: string | null; text: string }
  /** The same text in other languages. */
  versions?: readonly ReadmeVersion[]
  foot?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const ui = currentLocale()
  const first: ReadmeVersion = { lang: original.lang ?? '', text: original.text }
  const others = versions.filter(
    (version) => !original.lang || languageTag(version.lang) !== languageTag(original.lang),
  )
  const all = [
    { key: ORIGINAL, version: first },
    ...others.map((version) => ({ key: version.lang, version })),
  ].filter((entry) => entry.version.text.trim() !== '')
  const picked = pickLocalized(
    Object.fromEntries(others.map((version) => [version.lang, version])),
    ui,
    {
      original: first,
      originalLanguage: original.lang,
      usable: (version) => version.text.trim() !== '',
    },
  )
  const pickedKey = !picked || picked.original ? ORIGINAL : picked.value.lang
  const [chosen, setChosen] = useState<string | null>(null)
  const [own, setOwn] = useState<{
    state: 'idle' | 'busy' | 'done' | 'failed'
    text?: string
    error?: string
    /** No agent or model can translate, so Settings has the way out. */
    noModel?: boolean
    hidden?: boolean
  }>({ state: 'idle' })

  const shown = all.find((entry) => entry.key === (chosen ?? pickedKey)) ?? all[0]
  if (!shown) return null
  const onOriginal = shown.key === ORIGINAL
  // Nothing is written in the interface language, so a translation is worth offering.
  const lacks =
    original.text.trim() !== '' &&
    (!picked || picked.match === 'english' || picked.match === 'original')
  const showsOwn = own.state === 'done' && !own.hidden && Boolean(own.text)

  const translate = () => {
    setOwn({ state: 'busy' })
    scope
      .request('market.translateListing', { text: original.text, language: ui })
      .then((result) => setOwn({ state: 'done', text: result.translation }))
      .catch((error: unknown) => {
        // The host logs why its translation failed; this covers a request that never got there.
        console.warn(`Could not translate a listing: ${errorCode(error) ?? 'unknown_error'}`)
        setOwn({
          state: 'failed',
          error: errorMessage(error),
          noModel: errorCode(error) === 'unavailable',
        })
      })
  }

  const note = showsOwn || shown.version.machine ? t('market.item.translated') : null
  const button = (label: string, onClick: () => void, busy = false) => (
    <MarketButton look="quiet" busy={busy} onClick={onClick}>
      {label}
    </MarketButton>
  )
  const showOriginal = () => {
    setChosen(ORIGINAL)
    setOwn((was) => ({ ...was, hidden: true }))
  }
  const end =
    all.length > 2 ? (
      <MarketPick
        className="mkt-lang"
        label={shown.version.lang ? languageName(shown.version.lang) : t('market.item.original')}
        menuLabel={t('itemPage.v5.readme.language')}
      >
        {(close) =>
          all.map((entry) => (
            <MarketChoice
              key={entry.key}
              on={entry.key === shown.key}
              label={
                entry.version.lang ? languageName(entry.version.lang) : t('market.item.original')
              }
              line={
                entry.key === ORIGINAL
                  ? t('itemPage.v5.readme.original')
                  : entry.version.machine
                    ? t('market.item.translated')
                    : undefined
              }
              onSelect={() => {
                close()
                setChosen(entry.key)
              }}
            />
          ))
        }
      </MarketPick>
    ) : showsOwn || !onOriginal ? (
      original.text.trim() !== '' && button(t('market.item.original'), showOriginal)
    ) : own.state === 'done' ? (
      button(t('market.item.translation'), () => setOwn((was) => ({ ...was, hidden: false })))
    ) : pickedKey !== ORIGINAL ? (
      button(t('market.item.translation'), () => setChosen(null))
    ) : lacks ? (
      button(
        t(own.state === 'busy' ? 'itemPage.v5.readme.translating' : 'itemPage.v5.readme.translate'),
        translate,
        own.state === 'busy',
      )
    ) : null

  return (
    <Shelf title={title ?? t('market.item.about')} note={note} end={end || undefined}>
      {own.state === 'failed' && (
        <p className="mkt-readme-bad" role="alert">
          {t('itemPage.v5.readme.translateFailed', { reason: own.error })}{' '}
          {own.noModel && (
            <button
              type="button"
              onClick={() => openHostSettingsRow(scope.hostId, 'agents', null, 'light-model')}
            >
              {t('itemPage.v5.readme.chooseModel')}
            </button>
          )}
        </p>
      )}
      <div className="mkt-md" lang={showsOwn ? ui : shown.version.lang || undefined}>
        <Markdown
          markdown={showsOwn ? own.text! : shown.version.text}
          className="markdown-compact"
          hardBreaks={false}
        />
      </div>
      {foot && <div className="mkt-readme-foot">{foot}</div>}
    </Shelf>
  )
}

/** The user's computers, which of them have it, and how it is doing on each. */
export function ComputersShelf(props: Parameters<typeof ComputerRail>[0]) {
  return <ComputerRail {...props} />
}
