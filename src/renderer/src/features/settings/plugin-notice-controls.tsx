// What the user chooses for one kind of a plugin's notifications: whether it shows, as on the
// plugin's page, and as for Kettu's own its sound and whether it shows while Kettu is in front.

import { useTranslation } from 'react-i18next'
import {
  PLAYABLE_NOTIFICATION_SOUND_PRESETS,
  type NotificationSoundPreset,
} from '@shared/notification-sounds'
import { readPluginNoticeChoices, type PluginNoticeChoice } from '@shared/plugin-notice-choices'
import { Dropdown, type MenuItem } from '@renderer/components/affect/app-shell'
import {
  entryShown,
  showEntryPatch,
  sourceKey,
  type ChosenEntry,
} from '@renderer/features/slots/choices'
import { ControlError, SelectFace, SettingSwitch } from './controls'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

/** Undefined for the one a finished turn has. */
const SOUNDS: readonly (NotificationSoundPreset | undefined)[] = [
  undefined,
  ...PLAYABLE_NOTIFICATION_SOUND_PRESETS,
  'none',
]

export function PluginNoticeControls({ entry, name }: { entry: ChosenEntry; name: string }) {
  const { t } = useTranslation('settings')
  const { appearance, notifications } = useSettings()
  const [apply, error] = useApply()
  const key = sourceKey(entry)
  const { slot } = entry.decl
  const shown = entryShown(appearance, slot, key, entry.offered)
  const { sound, when } = notifications.pluginKinds[key] ?? {}

  const choose = (choice: PluginNoticeChoice): void => {
    const pluginKinds = readPluginNoticeChoices({ ...notifications.pluginKinds, [key]: choice })
    void apply({ notifications: { pluginKinds } })
  }
  const pickSound = (picked: NotificationSoundPreset | undefined): void => {
    choose({ sound: picked, when })
    const played = picked ?? notifications.sounds.turnEnded
    const scenario = picked === undefined ? 'turnEnded' : undefined
    window.kettu.notifications.previewSound(played, scenario).catch(() => false)
  }

  const times: MenuItem[] = [undefined, 'background' as const].map((time) => ({
    label: t(`notifications.pluginKinds.when.${time ?? 'always'}`),
    description: t(`notifications.pluginKinds.when.${time ?? 'always'}Hint`),
    checked: when === time,
    onSelect: () => choose({ sound, when: time }),
  }))
  const sounds: MenuItem[] = SOUNDS.map((preset) => ({
    label: t(
      preset ? `notifications.sound.presets.${preset}` : 'notifications.pluginKinds.sameSound',
    ),
    checked: sound === preset,
    onSelect: () => pickSound(preset),
  }))
  return (
    <>
      <ControlError error={error} />
      <Dropdown
        align="end"
        items={
          notifications.sound
            ? [
                ...times,
                { label: t('notifications.pluginKinds.sound'), heading: true, divider: true },
                ...sounds,
              ]
            : times
        }
        trigger={({ open, toggle }) => (
          <button
            type="button"
            data-kettu-slot="select"
            className="ui-ss-select k-select"
            aria-label={t('notifications.pluginKinds.how', { kind: name })}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={!shown}
            onClick={toggle}
          >
            <SelectFace
              value={t(`notifications.pluginKinds.when.${when ?? 'always'}`)}
              meta={
                notifications.sound && sound ? t(`notifications.sound.presets.${sound}`) : undefined
              }
            />
          </button>
        )}
      />
      <SettingSwitch
        label={name}
        checked={shown}
        onChange={(on) => void apply(showEntryPatch(appearance, slot, key, on, entry.offered))}
      />
    </>
  )
}
