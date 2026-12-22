import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isEpermText, type StartAccessRecovery } from '@shared/file-access'
import { isMac, isWeb } from '@renderer/lib/platform'

/**
 * What fixes a failed start of this Mac's agent that macOS privacy blocked: its line and its
 * button; null for every other failure.
 */
export function useStartAccessFix(
  error: string | null,
  hostId: string | null,
): { note: string; label: string; run: () => void } | null {
  const { t } = useTranslation('session')
  const [found, setFound] = useState<{ error: string; recovery: StartAccessRecovery } | null>(null)
  const blocked = isMac && !isWeb && hostId === null && error !== null && isEpermText(error)

  useEffect(() => {
    if (!blocked) return
    let current = true
    const check = () =>
      void window.kettu.fileAccess
        .startRecovery(error)
        .then((recovery) => {
          if (current) setFound(recovery && { error, recovery })
        })
        .catch(() => {})
    check()
    // Back from System Settings, access granted there takes a restart to reach this run.
    window.addEventListener('focus', check)
    return () => {
      current = false
      window.removeEventListener('focus', check)
    }
  }, [blocked, error])

  if (!blocked || found?.error !== error) return null
  return found.recovery === 'restart'
    ? {
        note: t('failed.accessStale'),
        label: t('failed.restartKettu'),
        run: () => void window.kettu.fileAccess.restart().catch(() => {}),
      }
    : {
        note: t('failed.accessMissing'),
        label: t('failed.openPrivacySettings'),
        run: () => void window.kettu.fileAccess.openSettings().catch(() => {}),
      }
}
