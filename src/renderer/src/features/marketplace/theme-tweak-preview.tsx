// Sticky live preview beside the Tweak Editor plus amber contrast warning & "Darken overlay" action.

import { memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { Alert02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveThemeFileIcon } from '@shared/theme-icons'
import { isThemeVideoAsset } from '@shared/theme-protocol'
import { THEME_VALUE_TOKENS } from '@shared/theme-tokens'
import type { DarkenOverlayFix } from '@shared/theme-tweaks'
import {
  resolveThemeBackgrounds,
  resolveThemeIcons,
  themeVariant,
  type ContrastIssue,
  type Theme,
  type ThemeBackground,
  type ThemeMode,
} from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { ThemeVideo } from '@renderer/components/theme-video'
import { themeColors } from '@renderer/features/settings/theme-colors'
import { useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { usePrefersReducedMotion } from '@renderer/stores/settings'

type PreviewScreen = 'session' | 'files' | 'settings'

const formatRatio = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2)

function PreviewRegionLayer({
  themeId,
  spec,
  revision,
}: {
  themeId: string
  spec: ThemeBackground | undefined
  revision: number
}) {
  const reducedMotion = usePrefersReducedMotion()
  const url = useThemeAssetUrl(spec ? themeId : null, spec?.src, revision)
  if (!spec || !url) return null

  const fit = spec.fit ?? 'cover'
  const position = spec.position ?? 'center'
  const opacity = spec.opacity ?? 1
  const blurPx = spec.blur ?? 0
  const overlayOpacity = spec.overlay ? (spec.overlayOpacity ?? 0.5) : 0
  const isVideo = isThemeVideoAsset(spec.src)
  const mediaStyle: CSSProperties = {
    opacity,
    ...(blurPx > 0 ? { filter: `blur(${blurPx}px)`, transform: 'scale(1.06)' } : {}),
  }

  return (
    <span className="mx-tweak-bg" aria-hidden>
      {isVideo ? (
        <ThemeVideo
          asset={`${themeId}:${spec.src}`}
          url={url}
          still={reducedMotion}
          className="mx-tweak-bg__media"
          style={{
            ...mediaStyle,
            objectFit: fit === 'contain' ? 'contain' : fit === 'fill' ? 'fill' : 'cover',
            objectPosition: position,
          }}
        />
      ) : fit === 'tile' ? (
        <span
          className="mx-tweak-bg__media"
          style={{
            ...mediaStyle,
            backgroundImage: `url("${url}")`,
            backgroundRepeat: 'repeat',
            backgroundPosition: position,
          }}
        />
      ) : (
        <img
          src={url}
          alt=""
          draggable={false}
          className="mx-tweak-bg__media"
          style={{
            ...mediaStyle,
            objectFit: fit === 'contain' ? 'contain' : fit === 'fill' ? 'fill' : 'cover',
            objectPosition: position,
          }}
        />
      )}
      {spec.overlay && overlayOpacity > 0 && (
        <span
          className="mx-tweak-bg__overlay"
          style={{ backgroundColor: spec.overlay, opacity: overlayOpacity }}
        />
      )}
    </span>
  )
}

function fontStackPreview(
  role: 'ui' | 'prose' | 'code' | 'heading',
  face: string | undefined,
): string {
  if (!face || face === 'system') {
    return role === 'code' ? 'var(--face-system-mono)' : 'var(--face-system)'
  }
  if (face === 'inter') return 'var(--face-inter)'
  if (face === 'source-serif-4') return 'var(--face-source-serif-4)'
  if (face === 'jetbrains-mono') return 'var(--face-jetbrains-mono)'
  const quoted = `'${face.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  return role === 'code' ? `${quoted}, var(--face-jetbrains-mono)` : `${quoted}, var(--face-inter)`
}

export const ThemeTweakPreview = memo(function ThemeTweakPreview({
  themeId,
  effectiveTheme,
  editMode,
  modeColors,
  revision,
  contrastIssues,
  otherMode,
  otherModeIssueCount,
  darkenFixes,
  onDarkenOverlay,
  headerExtra,
  quietOk = false,
  className,
}: {
  themeId: string
  effectiveTheme: Theme | null
  editMode: ThemeMode
  modeColors?: Readonly<Record<string, string>>
  revision: number
  contrastIssues: ContrastIssue[]
  otherMode: ThemeMode | null
  otherModeIssueCount: number
  darkenFixes: DarkenOverlayFix[]
  onDarkenOverlay: () => void
  headerExtra?: ReactNode
  /** When true, hide the passing-contrast banner so clean themes stay quiet. */
  quietOk?: boolean
  className?: string
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const [screen, setScreen] = useState<PreviewScreen>('session')

  const variant = useMemo(
    () => (effectiveTheme ? themeVariant(effectiveTheme, editMode) : undefined),
    [effectiveTheme, editMode],
  )
  const backgrounds = useMemo(
    () => resolveThemeBackgrounds(effectiveTheme, editMode),
    [effectiveTheme, editMode],
  )
  const icons = useMemo(
    () => resolveThemeIcons(effectiveTheme, editMode),
    [effectiveTheme, editMode],
  )

  const mergedValueTokens = useMemo(() => {
    const out: Record<string, number | string> = {}
    for (const [token, spec] of Object.entries(THEME_VALUE_TOKENS)) {
      out[token] = spec.default
    }
    if (effectiveTheme?.tokens) Object.assign(out, effectiveTheme.tokens)
    if (variant?.tokens) Object.assign(out, variant.tokens)
    return out
  }, [effectiveTheme, variant])

  const stageStyle = useMemo(() => {
    const resolvedColors = modeColors ?? themeColors(effectiveTheme, editMode)
    const vars: Record<string, string> = {}
    for (const [token, val] of Object.entries(resolvedColors)) {
      vars[`--${token}`] = val
    }
    for (const [token, spec] of Object.entries(THEME_VALUE_TOKENS)) {
      const raw = mergedValueTokens[token]
      if (spec.kind === 'length' && typeof raw === 'number') {
        vars[`--${token}`] = `${raw}px`
      } else if (spec.kind === 'number' && typeof raw === 'number') {
        vars[`--${token}`] = String(raw)
      } else if (typeof raw === 'string') {
        vars[`--${token}`] = raw
      }
    }
    vars['--preview-ui-font'] = fontStackPreview('ui', effectiveTheme?.fonts?.ui)
    vars['--preview-prose-font'] = fontStackPreview('prose', effectiveTheme?.fonts?.prose)
    vars['--preview-code-font'] = fontStackPreview('code', effectiveTheme?.fonts?.code)
    vars['--preview-heading-font'] = fontStackPreview(
      'heading',
      effectiveTheme?.fonts?.heading ?? effectiveTheme?.fonts?.ui,
    )
    return vars as CSSProperties
  }, [effectiveTheme, editMode, mergedValueTokens, modeColors])

  const cursorStyle = String(mergedValueTokens['terminal-cursor-style'] ?? 'bar')
  const fileIconAsset = resolveThemeFileIcon(icons, 'theme.json', 'file', false)
  const folderIconAsset = resolveThemeFileIcon(icons, 'src', 'folder', true)
  const fileIconUrl = useThemeAssetUrl(fileIconAsset ? themeId : null, fileIconAsset, revision)
  const folderIconUrl = useThemeAssetUrl(
    folderIconAsset ? themeId : null,
    folderIconAsset,
    revision,
  )

  const sortedIssues = useMemo(
    () => [...contrastIssues].sort((a, b) => a.ratio - b.ratio),
    [contrastIssues],
  )

  return (
    <aside
      className={className ? `mx-tweak-preview ${className}` : 'mx-tweak-preview'}
      aria-label={t('marketplace:themes.tweaks.livePreview')}
    >
      <div className="mx-tweak-preview__head">
        <span className="mx-tweak-preview__title">
          {t('marketplace:themes.tweaks.livePreview')}
        </span>
        <div className="mx-tweak-preview__controls">
          <SegmentedControl
            kind="tabs"
            variant="tray"
            size="sm"
            className="ui-segc--row"
            aria-label={t('marketplace:themes.preview.screenLabel')}
            value={screen}
            onChange={setScreen}
            options={(['session', 'files', 'settings'] as const).map((item) => ({
              value: item,
              label: t(`marketplace:themes.preview.screens.${item}`),
            }))}
          />
          {headerExtra}
        </div>
      </div>

      <div className="mx-tweak-stage" data-theme={editMode} style={stageStyle}>
        <PreviewRegionLayer themeId={themeId} spec={backgrounds?.window} revision={revision} />
        <div className="mx-tweak-mock" aria-hidden>
          <div className="mx-tweak-mock__sidebar">
            <PreviewRegionLayer themeId={themeId} spec={backgrounds?.sidebar} revision={revision} />
            <div className="mx-tweak-mock__layer">
              {screen === 'files' ? (
                <>
                  <div className="mx-tweak-mock__sb-title">
                    {t('marketplace:themes.preview.mock.explorer')}
                  </div>
                  <div className="mx-tweak-mock__sb-item">
                    {folderIconUrl && (
                      <img src={folderIconUrl} alt="" className="mx-tweak-mock__file-icon" />
                    )}
                    <span>src</span>
                  </div>
                  <div className="mx-tweak-mock__sb-item mx-tweak-mock__sb-item--active">
                    {fileIconUrl && (
                      <img src={fileIconUrl} alt="" className="mx-tweak-mock__file-icon" />
                    )}
                    <span>theme.json</span>
                  </div>
                  <div className="mx-tweak-mock__sb-item">tokens.css</div>
                </>
              ) : screen === 'settings' ? (
                <>
                  <div className="mx-tweak-mock__sb-title">
                    {t('marketplace:themes.preview.mock.settings')}
                  </div>
                  <div className="mx-tweak-mock__sb-item">
                    {t('marketplace:themes.preview.mock.general')}
                  </div>
                  <div className="mx-tweak-mock__sb-item mx-tweak-mock__sb-item--active">
                    {t('marketplace:themes.preview.mock.appearance')}
                  </div>
                  <div className="mx-tweak-mock__sb-item">
                    {t('marketplace:themes.preview.mock.shortcuts')}
                  </div>
                </>
              ) : (
                <>
                  <div className="mx-tweak-mock__sb-title">
                    {t('marketplace:themes.preview.mock.sessions')}
                  </div>
                  <div className="mx-tweak-mock__sb-item mx-tweak-mock__sb-item--active">
                    <span className="mx-tweak-mock__dot mx-tweak-mock__dot--running" />
                    <span>{t('marketplace:themes.preview.mock.sessionOne')}</span>
                  </div>
                  <div className="mx-tweak-mock__sb-item">
                    <span className="mx-tweak-mock__dot mx-tweak-mock__dot--done" />
                    <span>{t('marketplace:themes.preview.mock.sessionTwo')}</span>
                  </div>
                  <div className="mx-tweak-mock__sb-item">
                    <span className="mx-tweak-mock__dot mx-tweak-mock__dot--waiting" />
                    <span>{t('marketplace:themes.preview.mock.sessionThree')}</span>
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="mx-tweak-mock__main">
            <PreviewRegionLayer themeId={themeId} spec={backgrounds?.thread} revision={revision} />
            <div className="mx-tweak-mock__layer mx-tweak-mock__main-inner">
              {screen === 'files' ? (
                <>
                  <div className="mx-tweak-mock__topbar">
                    <span className="mx-tweak-mock__tab mx-tweak-mock__tab--active">
                      theme.json
                    </span>
                    <span className="mx-tweak-mock__tab">theme.css</span>
                    {variant?.code && (
                      <span className="mx-tweak-mock__code-pill">{variant.code}</span>
                    )}
                  </div>
                  <div className="mx-tweak-mock__code-block">
                    <div className="mx-tweak-mock__code-head">
                      <span>theme.json</span>
                      <span>JSON</span>
                    </div>
                    <div className="mx-tweak-mock__code-body">
                      <div>
                        <span className="mx-tweak-mock__tok-kw">&quot;kettuTheme&quot;</span>:{' '}
                        <span className="mx-tweak-mock__tok-num">2</span>,
                      </div>
                      <div>
                        <span className="mx-tweak-mock__tok-kw">&quot;name&quot;</span>:{' '}
                        <span className="mx-tweak-mock__tok-str">
                          &quot;{effectiveTheme?.name ?? 'Kettu'}&quot;
                        </span>
                      </div>
                      <div className="mx-tweak-mock__tok-comment">{'// Live syntax tokens'}</div>
                    </div>
                  </div>
                  <div className="mx-tweak-mock__terminal">
                    <span className="mx-tweak-mock__term-prompt">$ pnpm test</span>
                    <span className="mx-tweak-mock__cursor" data-cursor-style={cursorStyle} />
                  </div>
                </>
              ) : screen === 'settings' ? (
                <div className="mx-tweak-mock__card">
                  <div className="mx-tweak-mock__row">
                    <div>
                      <div className="mx-tweak-mock__row-title">
                        {t('marketplace:themes.preview.mock.appearance')}
                      </div>
                      <div className="mx-tweak-mock__row-sub">
                        {t('marketplace:themes.preview.mock.appearanceSub')}
                      </div>
                    </div>
                    <span className="mx-tweak-mock__switch">
                      <span className="mx-tweak-mock__switch-thumb" />
                    </span>
                  </div>
                  <div className="mx-tweak-mock__row">
                    <div>
                      <div className="mx-tweak-mock__row-title">
                        {t('marketplace:themes.preview.mock.accent')}
                      </div>
                      <div className="mx-tweak-mock__row-sub">
                        {t('marketplace:themes.preview.mock.accentSub')}
                      </div>
                    </div>
                    <div className="mx-tweak-mock__btn-row">
                      <span className="mx-tweak-mock__btn-sec">Reset</span>
                      <span className="mx-tweak-mock__btn-pri">
                        {t('marketplace:themes.preview.mock.apply')}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="mx-tweak-mock__bubble-user">
                    {t('marketplace:themes.preview.mock.userMsg')}
                  </div>
                  <div className="mx-tweak-mock__reply">
                    <div className="mx-tweak-mock__reply-head">
                      {t('marketplace:themes.preview.mock.assistantMsg')}
                    </div>
                    <div className="mx-tweak-mock__reply-meta">
                      <span className="mx-tweak-mock__inline-code">pnpm test:unit</span>
                      <span className="mx-tweak-mock__link">theme.json</span>
                    </div>
                    <div className="mx-tweak-mock__subagents">
                      <span className="mx-tweak-mock__subagent mx-tweak-mock__subagent--done">
                        Done
                      </span>
                      <span className="mx-tweak-mock__subagent mx-tweak-mock__subagent--stopped">
                        Stopped
                      </span>
                      <span className="mx-tweak-mock__subagent mx-tweak-mock__subagent--failed">
                        Failed
                      </span>
                    </div>
                  </div>
                  <div className="mx-tweak-mock__composer">
                    <PreviewRegionLayer
                      themeId={themeId}
                      spec={backgrounds?.composer}
                      revision={revision}
                    />
                    <span className="mx-tweak-mock__layer mx-tweak-mock__composer-inner">
                      <span className="mx-tweak-mock__placeholder">
                        {t('marketplace:themes.preview.mock.askPlaceholder')}
                      </span>
                      <span className="mx-tweak-mock__send" />
                    </span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {sortedIssues.length > 0 ? (
        <div className="mx-tweak-contrast mx-tweak-contrast--warn" role="status">
          <div className="mx-tweak-contrast__head">
            <span className="mx-tweak-contrast__title">
              <Icon icon={Alert02Icon} size={15} />
              <span>
                {t('marketplace:themes.contrastCountMode', {
                  mode: t(`settings:appearance.colorMode.${editMode}`),
                  count: sortedIssues.length,
                })}
              </span>
            </span>
            {darkenFixes.length > 0 && (
              <Button size="sm" variant="secondary" onClick={onDarkenOverlay}>
                {t('marketplace:themes.tweaks.darkenOverlay')}
              </Button>
            )}
          </div>
          <ul className="mx-tweak-contrast__list">
            {sortedIssues.slice(0, 6).map((issue) => (
              <li key={`${issue.mode}-${issue.fg}-${issue.bg}`}>
                {t('settings:appearance.theme.contrastPair', {
                  mode: t(`settings:appearance.colorMode.${issue.mode}`),
                  fg: issue.fg,
                  bg: issue.bg,
                  ratio: formatRatio(issue.ratio),
                })}
              </li>
            ))}
            {sortedIssues.length > 6 && (
              <li>
                {t('settings:appearance.theme.contrastMore', {
                  count: sortedIssues.length - 6,
                })}
              </li>
            )}
          </ul>
          {otherMode && otherModeIssueCount > 0 && (
            <p className="mx-tweak-contrast__other">
              {t('marketplace:themes.contrastCountMode', {
                mode: t(`settings:appearance.colorMode.${otherMode}`),
                count: otherModeIssueCount,
              })}
            </p>
          )}
        </div>
      ) : !quietOk || (otherMode && otherModeIssueCount > 0) ? (
        <div className="mx-tweak-contrast mx-tweak-contrast--ok">
          <span className="mx-tweak-contrast__title">
            <Icon icon={Tick02Icon} size={14} />
            <span>{t('marketplace:themes.tweaks.contrastOk')}</span>
          </span>
          {otherMode && otherModeIssueCount > 0 && (
            <p className="mx-tweak-contrast__other">
              {t('marketplace:themes.contrastCountMode', {
                mode: t(`settings:appearance.colorMode.${otherMode}`),
                count: otherModeIssueCount,
              })}
            </p>
          )}
        </div>
      ) : null}
    </aside>
  )
})
