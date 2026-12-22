// Restrained single-line top banner shown only when the current session's project config was
// previously skipped and is not loaded; offers one-click Allow & reload plus per-session dismiss.

import { memo, useEffect, useState } from 'react'
import { Alert02Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  projectConfigSkippedMessageKind,
  type ProjectConfigSkippedView,
} from '@shared/project-config-consent'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { clearProjectConfigSkipped } from '@renderer/stores/threads'

const MESSAGE = {
  both: 'projectMcp.skippedBanner.messageBoth',
  mcp: 'projectMcp.skippedBanner.messageMcp',
  settings: 'projectMcp.skippedBanner.messageSettings',
  instructions: 'projectMcp.skippedBanner.messageInstructions',
  instructionsMcp: 'projectMcp.skippedBanner.messageInstructionsMcp',
} as const satisfies Record<ReturnType<typeof projectConfigSkippedMessageKind>, string>

const MAX_DISMISSED = 200
/** In-memory per-session dismiss state so closing the banner does not nag while switching panes. */
const dismissedSessions = new Set<string>()

function rememberDismissed(sessionId: string): void {
  if (dismissedSessions.size >= MAX_DISMISSED) {
    const oldest = dismissedSessions.values().next().value
    if (oldest !== undefined) dismissedSessions.delete(oldest)
  }
  dismissedSessions.add(sessionId)
}

export const ProjectConfigSkippedBanner = memo(function ProjectConfigSkippedBanner({
  sessionId,
  skipped,
}: {
  sessionId: string
  skipped: ProjectConfigSkippedView | null | undefined
}) {
  const { t } = useTranslation('session')
  const [dismissed, setDismissed] = useState(() => dismissedSessions.has(sessionId))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!skipped) {
      dismissedSessions.delete(sessionId)
      setDismissed(false)
      return
    }
    setDismissed(dismissedSessions.has(sessionId))
  }, [sessionId, skipped])

  if (!skipped || dismissed) return null

  const kind = projectConfigSkippedMessageKind(skipped)
  const message = t(MESSAGE[kind])

  const tooltip =
    skipped.files && skipped.files.length > 0
      ? t('projectMcp.skippedBanner.filesTooltip', { message, files: skipped.files.join(', ') })
      : message

  const allow = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await host('sessions.allowProjectConfig', { sessionId })
      dismissedSessions.delete(sessionId)
      clearProjectConfigSkipped(sessionId)
      toast(
        result.pending
          ? t('projectMcp.skippedBanner.allowedPending')
          : t('projectMcp.skippedBanner.allowedReloaded'),
      )
    } catch (reason) {
      toast(t('projectMcp.skippedBanner.allowFailed', { error: errorMessage(reason) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(false)
    }
  }

  const dismiss = (): void => {
    rememberDismissed(sessionId)
    setDismissed(true)
  }

  return (
    <div className="ks-project-config-banner px-8 pt-2.5">
      <div
        data-thread-column=""
        className="ks-project-config-banner__card mx-auto flex w-full max-w-(--thread-column) items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs"
        role="status"
      >
        <HugeiconsIcon
          icon={Alert02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate" title={tooltip}>
          {message}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="ks-project-config-banner__action"
            disabled={busy}
            onClick={() => void allow()}
          >
            {busy
              ? t('projectMcp.skippedBanner.reloading')
              : t('projectMcp.skippedBanner.allowReload')}
          </button>
          <button
            type="button"
            className="ks-project-config-banner__close"
            aria-label={t('projectMcp.skippedBanner.dismiss')}
            disabled={busy}
            onClick={dismiss}
          >
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} aria-hidden className="size-3" />
          </button>
        </div>
      </div>
    </div>
  )
})
