// The first screen of a theme's item page: a big preview that switches between light and dark
// and between a few typical views, showing the package's picture for the mode when it has one
// and the interface drawn in the theme's colors otherwise.

import { useState, type CSSProperties } from 'react'
import { Moon02Icon, Sun03Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { THEME_MODES, type ThemeMode } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'

type StageView = 'image' | 'session' | 'files' | 'settings'

function SessionView() {
  const { t } = useTranslation('marketplace')
  return (
    <>
      <div className="mx-tprev__side">
        <span className="mx-tprev__side-lbl">{t('itemPage.theme.previewSessions')}</span>
        <span className="mx-tprev__side-item" data-active="">
          {t('itemPage.theme.previewSession1')}
        </span>
        <span className="mx-tprev__side-item">{t('itemPage.theme.previewSession2')}</span>
        <span className="mx-tprev__side-item">{t('itemPage.theme.previewSession3')}</span>
      </div>
      <div className="mx-tprev__main">
        <div className="mx-tprev__bubble">{t('itemPage.theme.previewUserBubble')}</div>
        <div className="mx-tprev__text">
          {t('itemPage.theme.previewReplyBefore')}
          <code>{t('itemPage.theme.previewReplyCode')}</code>
          {t('itemPage.theme.previewReplyAfter')}
        </div>
        <div className="mx-tprev__code">
          <span className="tok-kw">{t('itemPage.theme.previewCodeCmd')}</span>{' '}
          <span className="tok-cmt">{t('itemPage.theme.previewCodeComment')}</span>
        </div>
        <div className="mx-tprev__composer">
          <span>{t('itemPage.theme.previewComposer')}</span>
          <span className="mx-tprev__send" />
        </div>
      </div>
    </>
  )
}

function FilesView() {
  const { t } = useTranslation('marketplace')
  return (
    <>
      <div className="mx-tprev__side">
        <span className="mx-tprev__side-lbl">{t('themes.preview.mock.explorer')}</span>
        <span className="mx-tprev__side-item">src</span>
        <span className="mx-tprev__side-item" data-active="">
          pricing-card.tsx
        </span>
        <span className="mx-tprev__side-item">theme.json</span>
        <span className="mx-tprev__side-item">README.md</span>
      </div>
      <div className="mx-tprev__main">
        <div className="mx-tprev__file">pricing-card.tsx</div>
        <div className="mx-tprev__code mx-tprev__code--file">
          <span className="tok-kw">export function</span> PricingCard({'{ plan }'}) {'{'}
          {'\n  '}
          <span className="tok-kw">const</span> yearly = plan.price * 10
          {'\n  '}
          <span className="tok-cmt">{'// two months free'}</span>
          {'\n  '}
          <span className="tok-kw">return</span> {'<Card price={yearly} />'}
          {'\n}'}
        </div>
      </div>
    </>
  )
}

function SettingsView() {
  const { t } = useTranslation('marketplace')
  return (
    <>
      <div className="mx-tprev__side">
        <span className="mx-tprev__side-lbl">{t('themes.preview.mock.settings')}</span>
        <span className="mx-tprev__side-item">{t('themes.preview.mock.general')}</span>
        <span className="mx-tprev__side-item" data-active="">
          {t('themes.preview.mock.appearance')}
        </span>
        <span className="mx-tprev__side-item">{t('themes.preview.mock.shortcuts')}</span>
      </div>
      <div className="mx-tprev__main">
        <div className="mx-tprev__setting">
          <span>
            <b>{t('themes.preview.mock.appearance')}</b>
            <small>{t('themes.preview.mock.appearanceSub')}</small>
          </span>
          <i className="mx-tprev__switch" />
        </div>
        <div className="mx-tprev__setting">
          <span>
            <b>{t('themes.preview.mock.accent')}</b>
            <small>{t('themes.preview.mock.accentSub')}</small>
          </span>
          <span className="mx-tprev__button">{t('themes.preview.mock.apply')}</span>
        </div>
      </div>
    </>
  )
}

/**
 * A theme's big preview with light / dark and view switches. `imageFor` gives the package's
 * picture for a mode, null when it has none for it; `colorsFor` the stage's CSS variables.
 */
export function ThemeStage({
  name,
  modes,
  mode,
  onMode,
  imageFor,
  colorsStyle,
}: {
  name: string
  modes: readonly ThemeMode[]
  mode: ThemeMode
  onMode: (mode: ThemeMode) => void
  imageFor: (mode: ThemeMode) => string | null
  colorsStyle: CSSProperties
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const image = imageFor(mode)
  const [picked, setPicked] = useState<StageView | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const hasImage = Boolean(image) && failed !== image
  const view: StageView =
    picked && (picked !== 'image' || hasImage) ? picked : hasImage ? 'image' : 'session'
  const views: StageView[] = [
    ...(hasImage ? (['image'] as const) : []),
    'session',
    'files',
    'settings',
  ]

  return (
    <section className="mx-stage">
      <div className="mx-stage__bar">
        <div
          className="mx-tprev-mode"
          role="group"
          aria-label={t('marketplace:themes.preview.screenLabel')}
        >
          {views.map((item) => (
            <button
              key={item}
              type="button"
              className="mx-tprev-mode__btn"
              aria-pressed={view === item}
              onClick={() => setPicked(item)}
            >
              {t(`marketplace:themes.preview.screens.${item}`)}
            </button>
          ))}
        </div>
        <div
          className="mx-tprev-mode"
          role="group"
          aria-label={t('settings:appearance.colorMode.name')}
        >
          {THEME_MODES.map((item) => (
            <button
              key={item}
              type="button"
              className="mx-tprev-mode__btn"
              disabled={!modes.includes(item)}
              aria-pressed={mode === item}
              onClick={() => onMode(item)}
            >
              <Icon icon={item === 'light' ? Sun03Icon : Moon02Icon} size={13} />
              <span>{t(`settings:appearance.colorMode.${item}`)}</span>
            </button>
          ))}
        </div>
      </div>
      {view === 'image' && image ? (
        <div className="mx-stage__image">
          <img src={image} alt={name} decoding="async" onError={() => setFailed(image)} />
        </div>
      ) : (
        <div className="mx-tprev mx-tprev--stage" data-theme={mode} style={colorsStyle} aria-hidden>
          {view === 'files' ? (
            <FilesView />
          ) : view === 'settings' ? (
            <SettingsView />
          ) : (
            <SessionView />
          )}
        </div>
      )}
    </section>
  )
}
