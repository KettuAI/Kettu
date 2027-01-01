import { Camera01Icon, RecordIcon, StopIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DeviceInfo } from '@shared/device-host'
import { Badge } from '@renderer/components/ui/badge'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { useSeconds } from '@renderer/lib/use-now'
import { useCapture } from './capture'
import { saveScreenshot, startRecording, stopRecording } from './device-capture'

/** Takes a screenshot of the device, or records its screen. */
export function CaptureTools({
  device,
  sessionId,
  narrow = false,
}: {
  device: DeviceInfo
  sessionId: string
  /** No room for Record, which shows only while it can be stopped. */
  narrow?: boolean
}) {
  const { t } = useTranslation('devices')
  const { screenshot, record, since } = useCapture(device)
  return (
    <>
      <PanelButton
        label={t('actions.screenshot')}
        disabled={!screenshot}
        onClick={() => void saveScreenshot(device, sessionId)}
      >
        <PaneIcon icon={Camera01Icon} />
      </PanelButton>
      {since !== null ? (
        <>
          <Elapsed since={since} />
          <PanelButton
            label={t('actions.stopRecording')}
            className="kp-tool--stop"
            onClick={stopRecording}
          >
            <PaneIcon icon={StopIcon} />
          </PanelButton>
        </>
      ) : (
        !narrow && (
          <PanelButton
            label={t('actions.record')}
            disabled={!record}
            onClick={() => startRecording(device)}
          >
            <PaneIcon icon={RecordIcon} />
          </PanelButton>
        )
      )}
    </>
  )
}

/** How long the recording has run, as the red badge before Stop. */
function Elapsed({ since }: { since: number }) {
  const { t } = useTranslation('devices')
  const seconds = Math.max(0, Math.floor((useSeconds() - since) / 1000))
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return (
    <Badge
      variant="error"
      role="timer"
      aria-label={t('capture.recording', { time })}
      className="kp-device-state mx-0.5 tabular-nums"
    >
      <span aria-hidden data-live="" />
      {time}
    </Badge>
  )
}
