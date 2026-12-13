import { useMemo, useState } from 'react'
import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { FlashIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_SETTINGS,
  EFFORT_STYLES,
  normalizeEffortStyle,
  type EffortStyle,
} from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  EffortAmbientGlow,
  EffortControl,
  EffortPrismIcon,
  EffortTriggerBars,
} from '@renderer/features/agents/effort-control'
import { effortGlowRank, type EffortItem } from '@renderer/features/agents/effort-rank'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SettingSwitch } from './controls'
import { RowGroup, RowLine, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

function StyleThumbnail({ style }: { style: EffortStyle }) {
  if (style === 'morph') {
    return (
      <div className="k-ef-thumb k-ef-thumb--morph" aria-hidden="true">
        <span className="k-ef-thumb__morph-left">
          <EffortPrismIcon rank={3} size={14} />
          <span className="k-ef-thumb__line" />
        </span>
        <span className="k-ef-thumb__morph-pill">
          <span className="k-ef-thumb__bars">
            <i style={{ height: '4px' }} />
            <i style={{ height: '6px' }} />
            <i style={{ height: '8px' }} />
            <i style={{ height: '10px' }} />
          </span>
          <span className="k-ef-thumb__pill-dot" />
        </span>
      </div>
    )
  }

  if (style === 'vernier') {
    return (
      <svg
        width="108"
        height="30"
        viewBox="0 0 108 30"
        fill="none"
        className="k-ef-thumb-svg"
        aria-hidden="true"
      >
        <rect x="4" y="3" width="100" height="14" rx="4.5" fill="var(--effort-well)" />
        <rect
          x="77"
          y="4.5"
          width="25"
          height="11"
          rx="3.5"
          fill="var(--composer-thumb)"
          stroke="var(--line-strong)"
          strokeWidth="0.6"
        />
        <rect x="85.5" y="15" width="8" height="2" rx="1" fill="var(--effort-accent)" />
        {Array.from({ length: 13 }, (_, idx) => {
          const x = 10 + idx * 7.3
          const major = idx % 4 === 0
          const h = (major ? 5.2 : 3.2) + (idx / 12) * 2.4
          const lit = idx <= 11
          return (
            <line
              key={idx}
              x1={x}
              y1={27}
              x2={x}
              y2={27 - h}
              stroke={lit ? 'var(--effort-accent)' : 'var(--dial-tick)'}
              strokeWidth={major ? '1.4' : '1'}
              strokeLinecap="round"
              opacity={lit ? (major ? 1 : 0.72) : 0.45}
            />
          )
        })}
      </svg>
    )
  }

  if (style === 'spectrum') {
    return (
      <div className="k-ef-thumb k-ef-thumb--spec" aria-hidden="true">
        <span className="k-ef-thumb__spec-trail" />
        <span className="k-ef-thumb__spec-thumb">
          <span className="k-ef-thumb__bars">
            <i style={{ height: '3.5px' }} />
            <i style={{ height: '5px' }} />
            <i style={{ height: '6.5px' }} />
            <i style={{ height: '8px' }} />
          </span>
        </span>
      </div>
    )
  }

  if (style === 'harmonic') {
    return (
      <svg
        width="108"
        height="30"
        viewBox="0 0 108 30"
        fill="none"
        className="k-ef-thumb-svg"
        aria-hidden="true"
      >
        <line x1="8" y1="12" x2="100" y2="12" stroke="var(--line-strong)" strokeWidth="0.8" />
        <path
          d="M8 12 Q 24 12, 38 10 T 68 15 T 88 5 T 100 12"
          stroke="var(--effort-accent)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          d="M8 12 Q 28 12, 46 14 T 74 7 T 90 17 T 100 12"
          stroke="var(--effort-violet)"
          strokeWidth="1.05"
          strokeLinecap="round"
          opacity="0.72"
        />
        <rect x="6" y="19" width="96" height="8" rx="3.5" fill="var(--effort-well)" />
        <rect
          x="76"
          y="20"
          width="24.5"
          height="6"
          rx="2.5"
          fill="var(--composer-thumb)"
          stroke="var(--line-strong)"
          strokeWidth="0.6"
        />
      </svg>
    )
  }

  return (
    <svg
      width="108"
      height="30"
      viewBox="0 0 108 30"
      fill="none"
      className="k-ef-thumb-svg"
      aria-hidden="true"
    >
      <rect x="8" y="5" width="32" height="3" rx="1.5" fill="var(--line-strong)" />
      <rect x="6" y="12" width="96" height="13" rx="4.5" fill="var(--bg-hover)" />
      <rect
        x="76"
        y="13.5"
        width="24"
        height="10"
        rx="3.5"
        fill="var(--composer-thumb)"
        stroke="var(--line-strong)"
        strokeWidth="0.6"
      />
    </svg>
  )
}

export function EffortStyleSection() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const storedStyle = scope.useSettingsStore((s) => s.settings.appearance.effortStyle)
  const effortGlow = scope.useSettingsStore((s) => s.settings.appearance.effortGlow)
  const effortTriggerBars = scope.useSettingsStore((s) => s.settings.appearance.effortTriggerBars)
  const [apply, applyError] = useApply()

  const activeStyle: EffortStyle =
    normalizeEffortStyle(storedStyle) ?? DEFAULT_SETTINGS.appearance.effortStyle

  const previewLevels = useMemo<EffortItem[]>(
    () => [
      { id: 'low', label: t('appearance.effortStyle.previewLevels.low') },
      { id: 'medium', label: t('appearance.effortStyle.previewLevels.medium') },
      { id: 'high', label: t('appearance.effortStyle.previewLevels.high') },
      { id: 'extra', label: t('appearance.effortStyle.previewLevels.extra') },
    ],
    [t],
  )

  const [previewEffort, setPreviewEffort] = useState('extra')
  const [previewFast, setPreviewFast] = useState(false)

  const previewIdx = Math.max(
    0,
    previewLevels.findIndex((lv) => lv.id === previewEffort),
  )
  const previewGlowRank = effortGlow ? effortGlowRank(previewIdx, previewLevels) : 0
  const activeLevelLabel = previewLevels[previewIdx]?.label ?? previewLevels[3]!.label

  return (
    <div className="k-ef-set">
      <div className="k-ef-set__stage">
        <div className="k-ef-set__stage-bar">
          <span className="k-ef-set__stage-tag">{t('appearance.effortStyle.previewBadge')}</span>
        </div>

        <div className="k-ef-set__scene ui-mdpc kettu-model-picker">
          <div className="k-ef-set__card">
            {previewGlowRank > 0 && <EffortAmbientGlow rank={previewGlowRank} />}

            <div className="k-ef-set__card-body">
              <div className="k-ef-set__model-row">
                <span className="k-ef-set__model-mark" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M8 1.6C8.35 5.1 10.9 7.65 14.4 8C10.9 8.35 8.35 10.9 8 14.4C7.65 10.9 5.1 8.35 1.6 8C5.1 7.65 7.65 5.1 8 1.6Z"
                      fill="currentColor"
                    />
                  </svg>
                </span>
                <span className="k-ef-set__model-text">
                  <span className="k-ef-set__model-title">
                    <span>{t('appearance.effortStyle.previewModel')}</span>
                    <span className="k-ef-set__model-check" aria-hidden="true">
                      <Icon icon={Tick02Icon} size={12} />
                    </span>
                  </span>
                  <span className="k-ef-set__model-desc">
                    {t('appearance.effortStyle.previewModelDesc')}
                  </span>
                </span>
                <span className="k-ef-set__meters" aria-hidden="true">
                  {[4, 5, 4].map((filled, col) => (
                    <span key={col} className="k-ef-set__meter">
                      {[0, 1, 2, 3, 4].map((seg) => (
                        <i key={seg} data-on={seg < filled ? '' : undefined} />
                      ))}
                    </span>
                  ))}
                </span>
              </div>

              <div className="k-ef-set__settings">
                <EffortControl
                  levels={previewLevels}
                  value={previewEffort}
                  onChange={setPreviewEffort}
                  label={t('appearance.effortStyle.previewEffortLabel')}
                  style={activeStyle}
                  onStyleChange={(next) => apply({ appearance: { effortStyle: next } })}
                />

                <button
                  type="button"
                  role="switch"
                  aria-checked={previewFast}
                  className="k-ef-set__toggle"
                  onClick={() => setPreviewFast((v) => !v)}
                >
                  <span className="k-ef-set__toggle-icon" aria-hidden="true">
                    <Icon icon={FlashIcon} size={14} />
                  </span>
                  <span className="k-ef-set__toggle-label">
                    {t('appearance.effortStyle.previewFastMode')}
                  </span>
                  <span className="ui-mdpc__switch" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          <div className="k-ef-set__trigger-bar" aria-hidden="true">
            <span className="k-ef-set__trigger-pill">
              <span className="k-ef-set__model-mark">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M8 1.6C8.35 5.1 10.9 7.65 14.4 8C10.9 8.35 8.35 10.9 8 14.4C7.65 10.9 5.1 8.35 1.6 8C5.1 7.65 7.65 5.1 8 1.6Z"
                    fill="currentColor"
                  />
                </svg>
              </span>
              <span className="k-ef-set__trigger-name">
                {t('appearance.effortStyle.previewModel')}
              </span>
              {previewFast && (
                <span className="k-ef-set__trigger-fast">
                  <Icon icon={FlashIcon} size={11} />
                </span>
              )}
              <span className="k-ef-set__trigger-effort k-ef-trig-detail">
                {effortTriggerBars && (
                  <EffortTriggerBars total={previewLevels.length} activeIndex={previewIdx} />
                )}
                <span>{activeLevelLabel}</span>
              </span>
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                className="k-ef-set__trigger-chev"
              >
                <path
                  d="M4.2 6.2L8 10L11.8 6.2"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
          </div>
        </div>
      </div>

      <ToggleGroup
        aria-label={t('appearance.effortStyle.name')}
        value={[activeStyle]}
        onValueChange={(next) => {
          const picked = normalizeEffortStyle(next[0])
          if (picked && picked !== activeStyle) {
            apply({ appearance: { effortStyle: picked } })
          }
        }}
        className="k-ef-set__tiles"
      >
        {EFFORT_STYLES.map((id) => {
          const selected = id === activeStyle
          const isDefault = id === 'morph'
          return (
            <Toggle key={id} value={id} data-effort-style={id} className="k-tray-tile k-ef-tile">
              <span className="k-tray-tile__stage k-tray-tile__stage--neutral k-ef-tile__stage">
                <StyleThumbnail style={id} />
              </span>
              <span className="k-tray-tile__name">
                {selected && (
                  <span className="k-tray-tile__check" aria-hidden="true">
                    <Icon icon={Tick02Icon} size={13} />
                  </span>
                )}
                <b>{t(`appearance.effortStyle.options.${id}`)}</b>
                {isDefault && (
                  <span className="k-tray-tile__badge">
                    {t('appearance.effortStyle.defaultBadge')}
                  </span>
                )}
              </span>
              <span className="k-tray-tile__sub">
                {t(`appearance.effortStyle.subtitles.${id}`)}
              </span>
            </Toggle>
          )
        })}
      </ToggleGroup>

      <RowGroup label={t('appearance.groups.modelPicker')}>
        <RowShell id="effort-glow">
          <RowLine
            text={
              <RowText
                name={t('appearance.effortGlow.name')}
                description={t('appearance.effortGlow.description')}
              />
            }
          >
            <SettingSwitch
              label={t('appearance.effortGlow.name')}
              checked={effortGlow}
              onChange={(checked) => apply({ appearance: { effortGlow: checked } })}
            />
          </RowLine>
        </RowShell>

        <RowShell id="effort-trigger-bars">
          <RowLine
            text={
              <RowText
                name={t('appearance.effortTriggerBars.name')}
                description={t('appearance.effortTriggerBars.description')}
              />
            }
          >
            <SettingSwitch
              label={t('appearance.effortTriggerBars.name')}
              checked={effortTriggerBars}
              onChange={(checked) => apply({ appearance: { effortTriggerBars: checked } })}
            />
          </RowLine>
        </RowShell>
      </RowGroup>

      <ControlError error={applyError} />
    </div>
  )
}
