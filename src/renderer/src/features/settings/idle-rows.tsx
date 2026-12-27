// The Idle sessions group's rows: the warning while a Claude Code version is in fallback, and the
// choice of when idle sessions let their agent go.

import { useEffect, useState, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
  DEFAULT_IDLE_COMPACT_MIN_PERCENT,
  IDLE_COMPACT_LEAD_MINUTES,
  IDLE_COMPACT_MIN_PERCENTS,
  IDLE_LIMITS,
  IDLE_RELEASE_MODES,
  IN_VIEW_MINUTES,
  OUT_OF_VIEW_MINUTES,
  type IdleReleaseState,
  type IdleSessionsSettings,
} from '@shared/idle-release'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useHostScope } from '@renderer/stores/host-scope'
import { readIdleRelease } from '@renderer/stores/idle-release'
import { ControlError, Segmented, SettingSelect, SettingSwitch } from './controls'
import { BlockLine, Notice } from './rows'
import { useApply } from './use-apply'

const NO_LIMIT = 'none'

export function FallbackNotice({ version }: { version: string }) {
  const { t } = useTranslation('settings')
  return (
    <Notice
      variant="warning"
      className="k-notice--row"
      title={t('agents.idle.fallback.title', { version })}
    >
      {t('agents.idle.fallback.body')}
    </Notice>
  )
}

function duration(t: TFunction<'settings'>, minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0
    ? t('agents.idle.hours', { count: minutes / 60 })
    : t('agents.idle.minutes', { count: minutes })
}

/** Auto's line: the memory state and the rule it gives now. */
function autoLine(t: TFunction<'settings'>, { memory, rule }: IdleReleaseState): string | null {
  if (!rule) return null
  if (rule.now) return t('agents.idle.auto.critical')
  const values = {
    outOfView: duration(t, rule.outOfView),
    inView: duration(t, rule.inView),
    limit: rule.limit,
  }
  if (rule.limit === 0) return t('agents.idle.auto.noneKept', values)
  if (memory === 'unknown') return t('agents.idle.auto.unknown', values)
  const level = memory === 'tight' ? 'tight' : 'plenty'
  return rule.limit === null
    ? t(`agents.idle.auto.${level}`, values)
    : t(`agents.idle.auto.${level}Limit`, values)
}

/** Whether idle sessions are compacted before their prompt cache expires, and its parameters. */
export function IdleCompact({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const idle = useSettingsStore((s) => s.settings.idleSessions) ?? DEFAULT_SETTINGS.idleSessions
  const on = idle.compact === true
  const hasMinPercent = typeof idle.compactMinPercent === 'number'
  const hasLeadMinutes = typeof idle.compactLeadMinutes === 'number'
  const hasShortCache = typeof idle.compactShortCache === 'boolean'
  const hasPolicyControls = hasMinPercent || hasLeadMinutes || hasShortCache
  const [apply, error] = useApply()
  const set = (change: Partial<IdleSessionsSettings>) => apply({ idleSessions: change })
  return (
    <>
      <BlockLine text={text}>
        <ControlError error={error} />
        <SettingSwitch
          label={t('agents.idle.compact.name')}
          checked={on}
          onChange={(compact) => set({ compact })}
        />
      </BlockLine>
      {on && hasPolicyControls && (
        <div className="k-subrows ui-ss-rise">
          {hasMinPercent && (
            <div className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('agents.idle.compact.minPercent.name')}</b>
                <small>{t('agents.idle.compact.minPercent.description')}</small>
              </span>
              <SettingSelect
                label={t('agents.idle.compact.minPercent.name')}
                value={String(idle.compactMinPercent ?? DEFAULT_IDLE_COMPACT_MIN_PERCENT)}
                options={IDLE_COMPACT_MIN_PERCENTS.map((percent) => ({
                  value: String(percent),
                  label: `${percent}%`,
                }))}
                onChange={(next) => {
                  const compactMinPercent = IDLE_COMPACT_MIN_PERCENTS.find(
                    (percent) => String(percent) === next,
                  )
                  if (compactMinPercent !== undefined) set({ compactMinPercent })
                }}
              />
            </div>
          )}
          {hasLeadMinutes && (
            <div className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('agents.idle.compact.leadMinutes.name')}</b>
                <small>{t('agents.idle.compact.leadMinutes.description')}</small>
              </span>
              <SettingSelect
                label={t('agents.idle.compact.leadMinutes.name')}
                value={String(idle.compactLeadMinutes ?? DEFAULT_IDLE_COMPACT_LEAD_MINUTES)}
                options={IDLE_COMPACT_LEAD_MINUTES.map((minutes) => ({
                  value: String(minutes),
                  label: t('agents.idle.compact.leadMinutes.option', { minutes }),
                }))}
                onChange={(next) => {
                  const compactLeadMinutes = IDLE_COMPACT_LEAD_MINUTES.find(
                    (minutes) => String(minutes) === next,
                  )
                  if (compactLeadMinutes !== undefined) set({ compactLeadMinutes })
                }}
              />
            </div>
          )}
          {hasShortCache && (
            <div className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('agents.idle.compact.shortCache.name')}</b>
                <small>{t('agents.idle.compact.shortCache.description')}</small>
              </span>
              <SettingSwitch
                label={t('agents.idle.compact.shortCache.name')}
                checked={idle.compactShortCache === true}
                onChange={(compactShortCache) => set({ compactShortCache })}
              />
            </div>
          )}
        </div>
      )}
      <p className="k-block-note">{t('agents.idle.compact.support')}</p>
    </>
  )
}

export function IdleRelease({ text, state }: { text: ReactNode; state: IdleReleaseState | null }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore } = useHostScope()
  // The page's hooks stay mounted while Settings is open; this block mounts each time it is shown.
  useEffect(() => readIdleRelease(hostId), [hostId])
  const idle = useSettingsStore((s) => s.settings.idleSessions) ?? DEFAULT_SETTINGS.idleSessions
  const [apply, error] = useApply()
  const set = (change: Partial<IdleSessionsSettings>) => apply({ idleSessions: change })
  // The host reads its memory on a switch to Auto; until it answers, `state` is the old mode's.
  const [outdated, setOutdated] = useState<IdleReleaseState | null>(null)
  const line = idle.release === 'auto' && state && state !== outdated ? autoLine(t, state) : null
  return (
    <>
      <BlockLine text={text}>
        <ControlError error={error} />
        <Segmented
          label={t('agents.idle.release.name')}
          value={idle.release}
          options={IDLE_RELEASE_MODES.map((mode) => ({
            value: mode,
            label: t(`agents.idle.release.${mode}`),
          }))}
          onChange={(release) => {
            if (release !== idle.release) setOutdated(state)
            set({ release })
          }}
        />
      </BlockLine>
      {line && <p className="k-block-note">{line}</p>}
      {idle.release === 'never' && <p className="k-block-note">{t('agents.idle.never')}</p>}
      {idle.release === 'custom' && (
        <div className="k-subrows ui-ss-rise">
          <div className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('agents.idle.outOfView.name')}</b>
              <small>{t('agents.idle.outOfView.description')}</small>
            </span>
            <SettingSelect
              label={t('agents.idle.outOfView.name')}
              value={String(idle.outOfView)}
              options={OUT_OF_VIEW_MINUTES.map((minutes) => ({
                value: String(minutes),
                label: duration(t, minutes),
              }))}
              onChange={(next) => {
                const outOfView = OUT_OF_VIEW_MINUTES.find((minutes) => String(minutes) === next)
                if (outOfView) set({ outOfView })
              }}
            />
          </div>
          <div className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('agents.idle.inView.name')}</b>
              <small>{t('agents.idle.inView.description')}</small>
            </span>
            <SettingSelect
              label={t('agents.idle.inView.name')}
              value={String(idle.inView)}
              options={IN_VIEW_MINUTES.map((minutes) => ({
                value: String(minutes),
                label: duration(t, minutes),
              }))}
              onChange={(next) => {
                const inView = IN_VIEW_MINUTES.find((minutes) => String(minutes) === next)
                if (inView) set({ inView })
              }}
            />
          </div>
          <div className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('agents.idle.limit.name')}</b>
              <small>{t('agents.idle.limit.description')}</small>
            </span>
            <SettingSelect
              label={t('agents.idle.limit.name')}
              value={idle.limit === null ? NO_LIMIT : String(idle.limit)}
              options={IDLE_LIMITS.map((limit) => ({
                value: limit === null ? NO_LIMIT : String(limit),
                label: limit === null ? t('agents.idle.limit.none') : String(limit),
              }))}
              onChange={(next) => {
                const limit = IDLE_LIMITS.find(
                  (value) => (value === null ? NO_LIMIT : String(value)) === next,
                )
                if (limit !== undefined) set({ limit })
              }}
            />
          </div>
          <p className="k-subnote">{t('agents.idle.cacheNote')}</p>
        </div>
      )}
    </>
  )
}
