import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage, host } from '@renderer/lib/host'
import { clearProjectConfigSkipped } from '@renderer/stores/threads'

/**
 * Takes back the user's no to what the session's folder declares or to trusting it, at their word,
 * and tells what follows. Whether it was taken back.
 */
export async function allowProjectConfig(sessionId: string): Promise<boolean> {
  try {
    const result = await host('sessions.allowProjectConfig', { sessionId })
    clearProjectConfigSkipped(sessionId)
    toast(
      result.pending
        ? i18n.t('session:projectMcp.skippedBanner.allowedPending')
        : i18n.t('session:projectMcp.skippedBanner.allowedReloaded'),
    )
    return true
  } catch (reason) {
    toast(
      i18n.t('session:projectMcp.skippedBanner.allowFailed', { error: errorMessage(reason) }),
      undefined,
      { tone: 'warning' },
    )
    return false
  }
}
