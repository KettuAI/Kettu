import { useId, useState } from 'react'
import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_SETTINGS,
  DEFAULT_TRAY_ICON_COLOR,
  normalizeAppIcon,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  resolveTrayIconStyle,
  TRAY_ICON_STYLES,
  type AppIcon,
  type TrayIconStyle,
} from '@shared/settings'
import {
  DARK_TILE_APP_ICONS,
  evaluateTrayContrast,
  LIGHT_TILE_APP_ICONS,
  TRAY_BRAND_LAYERS,
  TRAY_ICON_SWATCHES,
  TRAY_MONO_LAYERS,
  TRAY_MONOCHROME_HEX,
  TRAY_PREVIEW_BAR_HEX,
  type TrayPreviewSceneId,
} from '@shared/tray-icon'
import { Icon } from '@renderer/components/affect/app-shell'
import { appIconUrl } from '@renderer/lib/app-icons'
import { isMac, isWeb, isWindows, platform } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton } from './controls'
import { useApply } from './use-apply'

interface PreviewScene {
  id: TrayPreviewSceneId
  dark: boolean
}

const WINDOWS_SCENES: readonly PreviewScene[] = [
  { id: 'win-navy', dark: true },
  { id: 'win-light', dark: false },
  { id: 'win-dark', dark: true },
  { id: 'win-mica', dark: true },
]

const MAC_SCENES: readonly PreviewScene[] = [
  { id: 'mac-light', dark: false },
  { id: 'mac-dark', dark: true },
  { id: 'mac-color', dark: true },
  { id: 'mac-notch', dark: true },
]

const LINUX_SCENES: readonly PreviewScene[] = [
  { id: 'lin-gnome', dark: true },
  { id: 'lin-kde', dark: false },
]

const FOX_TRANSFORM = 'translate(9 9.1) scale(0.0274) translate(-620 -626.5)'

function LayeredFoxSvg({ fill, size }: { fill: string; size: number }) {
  const maskId = useId()
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 18 18"
      className="k-tray-fox-svg"
      aria-hidden
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="18" height="18">
        <g transform={FOX_TRANSFORM}>
          {TRAY_MONO_LAYERS.map(([d, level], i) => (
            <path key={i} d={d} fill={level} />
          ))}
        </g>
      </mask>
      <rect x="0" y="0" width="18" height="18" fill={fill} mask={`url(#${maskId})`} />
    </svg>
  )
}

function BrandFoxSvg({ size }: { size: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 18 18"
      className="k-tray-fox-svg"
      aria-hidden
    >
      <g transform={FOX_TRANSFORM}>
        {TRAY_BRAND_LAYERS.map(([d, fill], i) => (
          <path key={i} d={d} fill={fill} />
        ))}
      </g>
    </svg>
  )
}

function TrayPreviewGlyph({
  style,
  color,
  appIcon,
  size,
  barDark,
}: {
  style: TrayIconStyle
  color: string
  appIcon: AppIcon
  size: number
  barDark: boolean
}) {
  if (style === 'brand') return <BrandFoxSvg size={size} />
  if (style === 'app-icon') {
    const needsLightEdge = DARK_TILE_APP_ICONS.has(appIcon) && barDark
    const needsDarkEdge = LIGHT_TILE_APP_ICONS.has(appIcon) && !barDark
    return (
      <span
        className="k-tray-app-mini"
        data-edge={needsLightEdge ? 'light' : needsDarkEdge ? 'dark' : undefined}
        style={{ width: size, height: size }}
      >
        <img src={appIconUrl(appIcon)} alt="" width={size} height={size} draggable={false} />
      </span>
    )
  }
  const fill =
    style === 'white'
      ? TRAY_MONOCHROME_HEX.white
      : style === 'black'
        ? TRAY_MONOCHROME_HEX.black
        : style === 'auto'
          ? barDark
            ? TRAY_MONOCHROME_HEX.white
            : TRAY_MONOCHROME_HEX.black
          : color
  return <LayeredFoxSvg fill={fill} size={size} />
}

function SimulatedSystemBar({
  scene,
  sceneLabel,
  style,
  color,
  appIcon,
}: {
  scene: PreviewScene
  sceneLabel: string
  style: TrayIconStyle
  color: string
  appIcon: AppIcon
}) {
  if (isMac) {
    return (
      <div
        className="k-tray-sim k-tray-sim--mac"
        data-scene={scene.id}
        data-dark={scene.dark}
        aria-hidden
      >
        <span className="k-tray-sim__label">{sceneLabel}</span>
        {scene.id === 'mac-notch' && (
          <span className="k-tray-sim__notch">
            <span className="k-tray-sim__cam" />
          </span>
        )}
        <span className="k-tray-sim__group">
          <span className="k-tray-sim__ime-box">A</span>
          <span className="k-tray-sim__slot k-tray-sim__slot--kettu">
            <TrayPreviewGlyph
              style={style}
              color={color}
              appIcon={appIcon}
              size={18}
              barDark={scene.dark}
            />
          </span>
          <span className="k-tray-sim__slot">
            <svg width="15" height="15" viewBox="0 0 18 18" fill="none">
              <path
                d="M2.5 6.8C6.1 3.7 11.9 3.7 15.5 6.8M4.8 9.4C7.2 7.4 10.8 7.4 13.2 9.4M7.2 12C8.2 11.2 9.8 11.2 10.8 12"
                stroke="currentColor"
                strokeWidth="1.55"
                strokeLinecap="round"
              />
              <circle cx="9" cy="14.2" r="1.15" fill="currentColor" />
            </svg>
          </span>
          <span className="k-tray-sim__slot">
            <svg width="20" height="12" viewBox="0 0 22 12" fill="none">
              <rect
                x="0.75"
                y="1.25"
                width="18"
                height="9.5"
                rx="2.4"
                stroke="currentColor"
                strokeWidth="1.2"
                opacity="0.65"
              />
              <rect x="2.4" y="2.9" width="13.5" height="6.2" rx="1.1" fill="currentColor" />
              <path
                d="M20 4.3V7.7"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                opacity="0.65"
              />
            </svg>
          </span>
          <span className="k-tray-sim__clock">14:28</span>
        </span>
      </div>
    )
  }

  if (isWindows) {
    return (
      <div
        className="k-tray-sim k-tray-sim--win"
        data-scene={scene.id}
        data-dark={scene.dark}
        aria-hidden
      >
        <span className="k-tray-sim__label">{sceneLabel}</span>
        <span className="k-tray-sim__group">
          <span className="k-tray-sim__slot">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path
                d="M3 7.5L6 4.5L9 7.5"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="k-tray-sim__slot">
            <svg width="15" height="15" viewBox="0 0 16 16">
              <circle cx="8" cy="8" r="7" className="k-tray-sim__dot-ok" />
              <circle cx="8" cy="8" r="3" className="k-tray-sim__dot-inner" />
            </svg>
          </span>
          <span className="k-tray-sim__slot k-tray-sim__slot--kettu">
            <TrayPreviewGlyph
              style={style}
              color={color}
              appIcon={appIcon}
              size={16}
              barDark={scene.dark}
            />
          </span>
          <span className="k-tray-sim__ime">EN</span>
          <span className="k-tray-sim__slot">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path
                d="M2.5 6.5H5L8.2 3.8V12.2L5 9.5H2.5V6.5Z"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
              />
              <path
                d="M10.8 5.8C11.6 6.5 12 7.2 12 8C12 8.8 11.6 9.5 10.8 10.2"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="k-tray-sim__clock">14:28</span>
        </span>
      </div>
    )
  }

  return (
    <div
      className="k-tray-sim k-tray-sim--linux"
      data-scene={scene.id}
      data-dark={scene.dark}
      aria-hidden
    >
      <span className="k-tray-sim__label">{sceneLabel}</span>
      <span className="k-tray-sim__clock">14:28</span>
      <span className="k-tray-sim__group">
        <span className="k-tray-sim__slot k-tray-sim__slot--kettu">
          <TrayPreviewGlyph
            style={style}
            color={color}
            appIcon={appIcon}
            size={16}
            barDark={scene.dark}
          />
        </span>
        <span className="k-tray-sim__slot">
          <svg width="14" height="14" viewBox="0 0 18 18" fill="none">
            <path
              d="M2.5 6.8C6.1 3.7 11.9 3.7 15.5 6.8M4.8 9.4C7.2 7.4 10.8 7.4 13.2 9.4M7.2 12C8.2 11.2 9.8 11.2 10.8 12"
              stroke="currentColor"
              strokeWidth="1.55"
              strokeLinecap="round"
            />
            <circle cx="9" cy="14.2" r="1.15" fill="currentColor" />
          </svg>
        </span>
      </span>
    </div>
  )
}

/**
 * Tray / menu bar icon style & color selector in Settings › Appearance; hidden on Web.
 * Synchronizes with the selected App icon above and collapses cleanly when `general.trayIcon` is off.
 */
export function TrayIconSection() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const trayVisible = scope.useSettingsStore((s) => s.settings.general.trayIcon)
  const storedStyle = scope.useSettingsStore((s) => s.settings.appearance.trayIconStyle)
  const storedColor = scope.useSettingsStore((s) => s.settings.appearance.trayIconColor)
  const storedAppIcon = scope.useSettingsStore((s) => s.settings.appearance.appIcon)
  const [apply, applyError] = useApply()

  const scenes = isMac ? MAC_SCENES : isWindows ? WINDOWS_SCENES : LINUX_SCENES
  const [sceneIndex, setSceneIndex] = useState(0)
  const [hexDraft, setHexDraft] = useState<string | null>(null)

  if (isWeb) return null

  const activeStyle = resolveTrayIconStyle(storedStyle, platform)
  const activeColor = normalizeTrayIconColor(storedColor) ?? DEFAULT_TRAY_ICON_COLOR
  const activeAppIcon: AppIcon =
    normalizeAppIcon(storedAppIcon) ?? DEFAULT_SETTINGS.appearance.appIcon

  if (!trayVisible) {
    const hiddenTitle = t(
      isMac
        ? 'appearance.trayIcon.hidden.titleMac'
        : isWindows
          ? 'appearance.trayIcon.hidden.titleWindows'
          : 'appearance.trayIcon.hidden.titleLinux',
    )
    return (
      <div className="k-tray-card">
        <div className="k-tray-hidden-card">
          <div className="k-tray-hidden-card__text">
            <b>{hiddenTitle}</b>
            <small>{t('appearance.trayIcon.hidden.description')}</small>
          </div>
          <SetButton
            variant="primary"
            size="sm"
            onClick={() => apply({ general: { trayIcon: true } })}
          >
            {t('appearance.trayIcon.hidden.show')}
          </SetButton>
        </div>
        <ControlError error={applyError} />
      </div>
    )
  }

  const scene = scenes[sceneIndex] ?? scenes[0]!
  const sceneBgHex = TRAY_PREVIEW_BAR_HEX[scene.id]
  const contrast = evaluateTrayContrast(activeStyle, activeColor, sceneBgHex, scene.dark)
  const ratioText = contrast.ratio.toFixed(1)

  const contrastLabel =
    activeStyle === 'brand'
      ? t('appearance.trayIcon.contrast.brand', { ratio: ratioText })
      : activeStyle === 'app-icon'
        ? t('appearance.trayIcon.contrast.appIcon')
        : contrast.low
          ? t('appearance.trayIcon.contrast.low', { ratio: ratioText })
          : t('appearance.trayIcon.contrast.ok', { ratio: ratioText })

  const groupLabel = t(
    isMac
      ? 'appearance.trayIcon.nameMac'
      : isWindows
        ? 'appearance.trayIcon.nameWindows'
        : 'appearance.trayIcon.nameLinux',
  )

  const appIconLabel = t(`appearance.appIcon.options.${activeAppIcon}`)
  const footnote = (() => {
    switch (activeStyle) {
      case 'auto':
        return t(
          isMac
            ? 'appearance.trayIcon.notes.autoMac'
            : isWindows
              ? 'appearance.trayIcon.notes.autoWindows'
              : 'appearance.trayIcon.notes.autoLinux',
        )
      case 'brand':
        return t(
          isMac ? 'appearance.trayIcon.notes.brandMac' : 'appearance.trayIcon.notes.brandOther',
        )
      case 'app-icon':
        return t('appearance.trayIcon.notes.appIcon', { name: appIconLabel })
      case 'white':
        return t('appearance.trayIcon.notes.white')
      case 'black':
        return t('appearance.trayIcon.notes.black')
      case 'color':
        return t('appearance.trayIcon.notes.color', { color: activeColor })
    }
  })()

  const applyColor = (nextHex: string) => {
    const normalized = normalizeTrayIconColor(nextHex)
    if (!normalized) return
    setHexDraft(null)
    if (normalized !== activeColor || activeStyle !== 'color') {
      apply({ appearance: { trayIconStyle: 'color', trayIconColor: normalized } })
    }
  }

  const applySuggestion = () => {
    if (activeStyle === 'color') {
      if (scene.dark) applyColor(DEFAULT_TRAY_ICON_COLOR)
      else apply({ appearance: { trayIconStyle: 'black' } })
      return
    }
    apply({ appearance: { trayIconStyle: scene.dark ? 'white' : 'black' } })
  }

  const suggestionLabel =
    activeStyle === 'color' && scene.dark
      ? t('appearance.trayIcon.contrast.suggestFox')
      : scene.dark
        ? t('appearance.trayIcon.contrast.suggestWhite')
        : t('appearance.trayIcon.contrast.suggestBlack')

  return (
    <div className="k-tray-card">
      <div className="k-tray-preview-box">
        <div className="k-tray-preview-bar">
          <div
            className="k-tray-preview-scenes"
            role="group"
            aria-label={t('appearance.trayIcon.previewGroup')}
          >
            {scenes.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className="k-tray-scene-btn"
                aria-pressed={idx === sceneIndex}
                onClick={() => setSceneIndex(idx)}
              >
                {t(`appearance.trayIcon.scenes.${item.id}`)}
              </button>
            ))}
          </div>
          <span className="k-tray-contrast" data-tone={contrast.low ? 'warn' : 'ok'}>
            {contrastLabel}
          </span>
        </div>

        <SimulatedSystemBar
          scene={scene}
          sceneLabel={t(`appearance.trayIcon.scenes.${scene.id}`)}
          style={activeStyle}
          color={activeColor}
          appIcon={activeAppIcon}
        />

        {contrast.low && (
          <div className="k-tray-warn-banner" role="status">
            <span>
              {t('appearance.trayIcon.contrast.warning', {
                color:
                  activeStyle === 'color'
                    ? activeColor
                    : t(`appearance.trayIcon.options.${activeStyle}`),
                ratio: ratioText,
              })}
            </span>
            <SetButton variant="secondary" size="sm" onClick={applySuggestion}>
              {suggestionLabel}
            </SetButton>
          </div>
        )}
      </div>

      <ToggleGroup
        aria-label={groupLabel}
        value={[activeStyle]}
        onValueChange={(next) => {
          const picked = normalizeTrayIconStyle(next[0])
          if (picked && picked !== activeStyle) {
            apply({ appearance: { trayIconStyle: picked } })
          }
        }}
        className="k-tray-styles"
      >
        {TRAY_ICON_STYLES.map((id) => {
          const selected = id === activeStyle
          const title =
            id === 'auto' && isMac
              ? t('appearance.trayIcon.options.autoMac')
              : t(`appearance.trayIcon.options.${id}`)
          const subtitle =
            id === 'auto'
              ? t(
                  isMac
                    ? 'appearance.trayIcon.subtitles.autoMac'
                    : 'appearance.trayIcon.subtitles.autoOther',
                )
              : t(`appearance.trayIcon.subtitles.${id}`)
          const badge =
            id === 'auto' && !isWindows
              ? t('appearance.trayIcon.defaultBadge')
              : id === 'brand' && isWindows
                ? t('appearance.trayIcon.recommendedBadge')
                : null

          return (
            <Toggle key={id} value={id} data-tray-style={id} className="k-tray-tile">
              {id === 'auto' ? (
                <span className="k-tray-tile__stage k-tray-tile__stage--split" aria-hidden>
                  <span className="k-tray-tile__half k-tray-tile__half--light">
                    <LayeredFoxSvg fill={TRAY_MONOCHROME_HEX.black} size={22} />
                  </span>
                  <span className="k-tray-tile__half k-tray-tile__half--dark">
                    <LayeredFoxSvg fill={TRAY_MONOCHROME_HEX.white} size={22} />
                  </span>
                </span>
              ) : id === 'brand' ? (
                <span className="k-tray-tile__stage k-tray-tile__stage--dark" aria-hidden>
                  <BrandFoxSvg size={24} />
                </span>
              ) : id === 'app-icon' ? (
                <span className="k-tray-tile__stage k-tray-tile__stage--neutral" aria-hidden>
                  <TrayPreviewGlyph
                    style="app-icon"
                    color={activeColor}
                    appIcon={activeAppIcon}
                    size={26}
                    barDark={false}
                  />
                </span>
              ) : id === 'white' ? (
                <span className="k-tray-tile__stage k-tray-tile__stage--dark" aria-hidden>
                  <LayeredFoxSvg fill={TRAY_MONOCHROME_HEX.white} size={24} />
                </span>
              ) : id === 'black' ? (
                <span className="k-tray-tile__stage k-tray-tile__stage--light" aria-hidden>
                  <LayeredFoxSvg fill={TRAY_MONOCHROME_HEX.black} size={24} />
                </span>
              ) : (
                <span className="k-tray-tile__stage k-tray-tile__stage--dark" aria-hidden>
                  <LayeredFoxSvg fill={activeColor} size={24} />
                </span>
              )}

              <span className="k-tray-tile__name">
                {selected && (
                  <span className="k-tray-tile__check" aria-hidden>
                    <Icon icon={Tick02Icon} size={13} />
                  </span>
                )}
                <b>{title}</b>
                {badge && <span className="k-tray-tile__badge">{badge}</span>}
              </span>
              <span className="k-tray-tile__sub">{subtitle}</span>
            </Toggle>
          )
        })}
      </ToggleGroup>

      {activeStyle === 'color' && (
        <div className="k-tray-color-panel">
          <div className="k-tray-color-row">
            <div
              className="k-tray-swatches"
              role="group"
              aria-label={t('appearance.trayIcon.swatches.label')}
            >
              {TRAY_ICON_SWATCHES.map((swatch) => {
                const label = t(`appearance.trayIcon.swatches.${swatch.id}`)
                return (
                  <button
                    key={swatch.id}
                    type="button"
                    className="k-tray-swatch"
                    aria-label={label}
                    title={`${label} ${swatch.hex}`}
                    aria-pressed={swatch.hex === activeColor}
                    style={{ backgroundColor: swatch.hex }}
                    onClick={() => applyColor(swatch.hex)}
                  />
                )
              })}
            </div>
            <div className="k-tray-hex-wrap">
              <input
                type="color"
                className="k-tray-color-wheel"
                value={activeColor}
                aria-label={t('appearance.trayIcon.swatches.wheel')}
                onChange={(event) => applyColor(event.target.value)}
              />
              <input
                type="text"
                className="k-tray-hex-input"
                value={hexDraft ?? activeColor}
                maxLength={7}
                spellCheck={false}
                aria-label={t('appearance.trayIcon.swatches.hex')}
                onChange={(event) => {
                  const raw = event.target.value
                  setHexDraft(raw)
                  const parsed = normalizeTrayIconColor(raw)
                  if (parsed) applyColor(parsed)
                }}
                onBlur={() => setHexDraft(null)}
              />
            </div>
          </div>
        </div>
      )}

      <p className="k-tray-footnote">{footnote}</p>
      <ControlError error={applyError} />
    </div>
  )
}
