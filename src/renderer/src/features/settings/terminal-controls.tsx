// The controls of Terminal.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { errorMessage } from '@renderer/lib/host'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, MiddlePath, SetButton, SettingSwitch } from './controls'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

export function ShellPicker() {
  const { t } = useTranslation('settings')
  const { api } = useHostScope()
  const hostIsWindows = useHostPlatform() === 'win32'
  const shellPath = useSettings().terminal.shellPath
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const choose = async () => {
    setPickError(null)
    try {
      await api.dialogs.chooseShell()
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }
  // A program's name is mono; "Login shell" is a label and stays in the interface font.
  const isProgram = !!shellPath || hostIsWindows
  const program = hostIsWindows ? 'PowerShell' : t('terminal.shell.loginShell')
  return (
    <>
      <ControlError error={error ?? pickError} />
      {shellPath ? (
        <MiddlePath path={shellPath} className="k-value k-mono" />
      ) : (
        <span className={isProgram ? 'k-value k-mono' : 'k-value'}>{program}</span>
      )}
      <SetButton onClick={() => void choose()}>{t('terminal.shell.choose')}</SetButton>
      {shellPath && (
        <SetButton variant="ghost" onClick={() => apply({ terminal: { shellPath: null } })}>
          {t('terminal.shell.reset')}
        </SetButton>
      )}
    </>
  )
}

export function TerminalCtrlCopyPaste({ label }: { label: string }) {
  const checked = useSettings().terminal.ctrlCopyPaste ?? DEFAULT_SETTINGS.terminal.ctrlCopyPaste
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ terminal: { ctrlCopyPaste: v } })}
      />
    </>
  )
}
