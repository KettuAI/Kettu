import { useEffect } from 'react'
import { InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ClipboardNotice } from '@shared/remote-desktop-viewer-clipboard'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  copyRemoteDesktopText,
  dismissRemoteDesktopClipboardNotice,
} from '@renderer/stores/remote-desktop-sessions'

const LONG_SHOWN_MS = 8_000

/** What became of a text that was copied on one side and could not go to the other by itself. */
export function ClipboardBanner({
  hostId,
  host,
  notice,
}: {
  hostId: string | null
  host: string
  notice: ClipboardNotice
}) {
  const { t } = useTranslation('remoteDesktop')
  useEffect(() => {
    if (notice.kind !== 'long') return
    const timer = setTimeout(() => dismissRemoteDesktopClipboardNotice(hostId), LONG_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [hostId, notice])

  return (
    <div className="k-rd-banner" role="status">
      <span className="k-rd-banner__lead">
        <Icon icon={InformationCircleIcon} size={15} />
        <span>
          {notice.kind === 'long'
            ? t('viewer.clipboard.long')
            : t('viewer.clipboard.blocked', { host })}
        </span>
      </span>
      {notice.kind === 'blocked' && (
        <Button
          size="sm"
          variant="primary"
          onClick={() => copyRemoteDesktopText(hostId, notice.text)}
        >
          {t('viewer.clipboard.copy')}
        </Button>
      )}
    </div>
  )
}
