import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { GraphicsStatus } from '@shared/crashes'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, SetButton, SettingSwitch, Skel } from './controls'

/** Whether Kettu draws with the graphics card, which a restart applies. */
export function HardwareAcceleration({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const [status, setStatus] = useState<GraphicsStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    window.kettu.graphics.get().then(setStatus, (e: unknown) => setError(errorMessage(e)))
  }, [])
  const change = (on: boolean) => {
    setError(null)
    window.kettu.graphics
      .setAcceleration(on)
      .then(setStatus, (e: unknown) => setError(errorMessage(e)))
  }
  const restart = () => {
    setError(null)
    window.kettu.graphics.restart().catch((e: unknown) => setError(errorMessage(e)))
  }
  return (
    <>
      <ControlError error={error} />
      {status && status.acceleration !== status.active && (
        <SetButton onClick={restart}>{t('advanced.hardwareAcceleration.restart')}</SetButton>
      )}
      {status ? (
        <SettingSwitch label={label} checked={status.acceleration} onChange={change} />
      ) : (
        !error && <Skel shape="switch" />
      )}
    </>
  )
}
