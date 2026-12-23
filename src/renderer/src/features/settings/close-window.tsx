// General's choice of what closing the window does, on Windows and Linux.

import { useTranslation } from 'react-i18next'
import {
  CLOSE_BEHAVIORS,
  closeBehavior,
  closeBehaviorAvailable,
  closeBehaviorPatch,
} from '@shared/close-behavior'
import { isWindows } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { ControlError, SettingSelect } from './controls'
import { GroupNote } from './rows'
import { useApply } from './use-apply'

export function CloseWindowChoice() {
  const { t } = useTranslation('settings')
  const settings = useSettingsStore((s) => s.settings)
  const [apply, error] = useApply()
  const labels = {
    quit: t('general.closeWindow.quit'),
    hide: t(isWindows ? 'general.closeWindow.hide' : 'general.closeWindow.hideLinux'),
    minimize: t('general.closeWindow.minimize'),
  }
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('general.closeWindow.name')}
        value={closeBehavior(settings)}
        options={CLOSE_BEHAVIORS.map((value) => ({
          value,
          label: labels[value],
          disabled: !closeBehaviorAvailable(value, settings),
        }))}
        onChange={(value) => apply(closeBehaviorPatch(value))}
      />
    </>
  )
}

/** Why a choice is not available now. */
export function CloseWindowNote() {
  const { t } = useTranslation('settings')
  const settings = useSettingsStore((s) => s.settings)
  return (
    <>
      {!closeBehaviorAvailable('quit', settings) && (
        <GroupNote>{t('general.closeWindow.remoteNote')}</GroupNote>
      )}
      {!closeBehaviorAvailable('hide', settings) && (
        <GroupNote>
          {t(isWindows ? 'general.closeWindow.trayNote' : 'general.closeWindow.trayNoteLinux')}
        </GroupNote>
      )}
    </>
  )
}
