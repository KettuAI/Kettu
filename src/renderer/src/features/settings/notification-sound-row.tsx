import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, PlayIcon, VolumeHighIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isPlayableNotificationSoundPreset,
  NOTIFICATION_SOUND_DURATION_MS,
  NOTIFICATION_SOUND_SCENARIOS,
  NOTIFICATION_SOUND_TIMINGS,
  PLAYABLE_NOTIFICATION_SOUND_PRESETS,
  type NotificationSoundPreset,
  type NotificationSoundScenario,
  type NotificationSoundTiming,
} from '@shared/notification-sounds'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import {
  playWebNotificationSound,
  stopWebNotificationSound,
} from '@renderer/lib/notification-sound'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SettingSwitch } from './controls'
import { BlockLine } from './rows'
import { useApply } from './use-apply'

const PRESET_ORDER: readonly NotificationSoundPreset[] = [
  ...PLAYABLE_NOTIFICATION_SOUND_PRESETS,
  'none',
]

const MIN_PREVIEW_HIGHLIGHT_MS = 360

/**
 * Settings › Notifications › How sound row: keeps the master switch and, when enabled, reveals
 * trigger timing and per-scenario sound selectors with one-click preview inside the same card.
 */
export function NotificationSoundRow({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const notifications = useHostScope().useSettingsStore((s) => s.settings.notifications)
  const [apply, error] = useApply()
  const [playing, setPlaying] = useState<NotificationSoundScenario | null>(null)
  const playSeq = useRef(0)
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearPlayingTimer = (): void => {
    if (clearTimer.current !== null) {
      clearTimeout(clearTimer.current)
      clearTimer.current = null
    }
  }

  useEffect(
    () => () => {
      playSeq.current += 1
      clearPlayingTimer()
      stopWebNotificationSound()
    },
    [],
  )

  const runPreview = useCallback(
    (scenario: NotificationSoundScenario, preset: NotificationSoundPreset): void => {
      if (!isPlayableNotificationSoundPreset(preset)) return
      const seq = (playSeq.current += 1)
      clearPlayingTimer()
      setPlaying(scenario)
      const minHighlightMs = Math.max(
        NOTIFICATION_SOUND_DURATION_MS[preset],
        MIN_PREVIEW_HIGHLIGHT_MS,
      )
      const minDelay = new Promise<void>((resolve) => {
        clearTimer.current = setTimeout(() => {
          clearTimer.current = null
          resolve()
        }, minHighlightMs)
      })
      const playback = Promise.resolve(window.kettu.notifications.previewSound(preset, scenario))
        .catch(() => false)
        .then((played) => (played ? true : playWebNotificationSound(preset)))
        .catch(() => false)

      void Promise.all([playback, minDelay]).finally(() => {
        if (playSeq.current === seq) setPlaying(null)
      })
    },
    [],
  )

  const toggleMaster = (enabled: boolean): void => {
    if (!enabled) {
      playSeq.current += 1
      clearPlayingTimer()
      setPlaying(null)
      stopWebNotificationSound()
    }
    void apply({ notifications: { sound: enabled } })
  }

  const changeTiming = (soundTiming: NotificationSoundTiming): void => {
    if (soundTiming === notifications.soundTiming) return
    void apply({ notifications: { soundTiming } })
  }

  const changeScenarioSound = (
    scenario: NotificationSoundScenario,
    preset: NotificationSoundPreset,
  ): void => {
    if (preset === notifications.sounds[scenario]) return
    void apply({ notifications: { sounds: { [scenario]: preset } } })
    if (preset === 'none') {
      if (playing === scenario) {
        playSeq.current += 1
        clearPlayingTimer()
        setPlaying(null)
        stopWebNotificationSound()
      }
      return
    }
    runPreview(scenario, preset)
  }

  const timingLabel = t(`notifications.sound.timing.${notifications.soundTiming}`)

  return (
    <>
      <BlockLine text={text}>
        <ControlError error={error} />
        {notifications.sound && (
          <Dropdown
            align="end"
            items={NOTIFICATION_SOUND_TIMINGS.map((timing) => ({
              label: t(`notifications.sound.timing.${timing}`),
              description: t(`notifications.sound.timing.${timing}Hint`),
              checked: notifications.soundTiming === timing,
              onSelect: () => changeTiming(timing),
            }))}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="k-sound-timing"
                data-timing={notifications.soundTiming}
                aria-label={t('notifications.sound.timing.name')}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={toggle}
              >
                <span>{timingLabel}</span>
                <Icon icon={ArrowDown01Icon} size={11} />
              </button>
            )}
          />
        )}
        <SettingSwitch
          label={t('notifications.sound.name')}
          checked={notifications.sound}
          onChange={toggleMaster}
        />
      </BlockLine>
      {notifications.sound && (
        <div className="k-sound-list" role="group" aria-label={t('notifications.sound.name')}>
          {NOTIFICATION_SOUND_SCENARIOS.map((scenario) => {
            const preset = notifications.sounds[scenario]
            const muted = preset === 'none'
            const isPlaying = playing === scenario
            const scenarioLabel = t(`notifications.sound.scenarios.${scenario}`)
            const presetLabel = t(`notifications.sound.presets.${preset}`)
            const previewAria = t('notifications.sound.previewAria', { scenario: scenarioLabel })
            const playButton = (
              <button
                type="button"
                className="k-sound-play"
                data-playing={isPlaying ? '' : undefined}
                aria-label={
                  muted ? `${scenarioLabel}: ${t('notifications.sound.muted')}` : previewAria
                }
                aria-pressed={isPlaying}
                disabled={muted}
                title={muted ? t('notifications.sound.muted') : undefined}
                onClick={() => runPreview(scenario, preset)}
              >
                <Icon icon={isPlaying ? VolumeHighIcon : PlayIcon} size={isPlaying ? 12 : 11} />
              </button>
            )
            return (
              <div key={scenario} className="k-sound-row" data-sound-scenario={scenario}>
                <span className="k-sound-row__label">{scenarioLabel}</span>
                <span className="k-sound-row__ctrl">
                  <Dropdown
                    align="end"
                    items={PRESET_ORDER.map((option) => ({
                      label: t(`notifications.sound.presets.${option}`),
                      checked: preset === option,
                      onSelect: () => changeScenarioSound(scenario, option),
                    }))}
                    trigger={({ open, toggle }) => (
                      <button
                        type="button"
                        className="k-sound-select"
                        data-muted={muted ? '' : undefined}
                        aria-label={t('notifications.sound.selectAria', {
                          scenario: scenarioLabel,
                        })}
                        aria-haspopup="menu"
                        aria-expanded={open}
                        onClick={toggle}
                      >
                        <span className="k-sound-select__value">{presetLabel}</span>
                        <Icon icon={ArrowDown01Icon} size={12} />
                      </button>
                    )}
                  />
                  {muted ? (
                    playButton
                  ) : (
                    <Tooltip>
                      <TooltipTrigger render={playButton} />
                      <TooltipContent>{t('notifications.sound.preview')}</TooltipContent>
                    </Tooltip>
                  )}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
