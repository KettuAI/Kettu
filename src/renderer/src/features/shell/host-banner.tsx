import { useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Alert02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { errorMessage, reloadAppWindow } from '@renderer/lib/host'
import { fadeExit } from '@renderer/lib/motion'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { openReport, useReportStore } from '@renderer/stores/report'
import { RefreshCacheButton } from '@renderer/web/refresh-cache-action'
import { Glyph } from './glyph'
import { setHostNoticeRoom } from './host-notice'
import { usePhoneWindow } from './narrow'
import { useHostNotice } from './use-host-notice'

const RecordingPill = lazyPart(() =>
  import('@renderer/features/report/report-status').then((m) => ({ default: m.RecordingPill })),
)

/** What is free above and below the notice, in pixels: it centers one line in the title row. */
const GAP = 9

/**
 * On a phone, whose sidebar is a drawer: the agent host's state while it is away, as a small status
 * pill above the page, which starts below it. Elsewhere the sidebar's foot says it and nothing of
 * the page moves (host-notice-card.tsx). On every window: a recording of steps to reproduce.
 */
export function HostBanner() {
  const { t } = useTranslation('shell')
  const phone = usePhoneWindow()
  const notice = useHostNotice()
  const hasRecording = useReportStore((s) => Boolean(s.recording || s.perfRecording))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A browser is never told of a host that hangs.
  const shown = phone && notice !== null && notice.kind !== 'silent' ? notice : null
  const kind = shown?.kind
  const revoked = kind === 'revoked'
  const pill = useRef<HTMLDivElement>(null)

  // Measured, since the revoked window's words wrap where the window is narrow.
  useLayoutEffect(() => {
    const el = pill.current
    if (!el || !kind) return
    const measure = () => setHostNoticeRoom(el.offsetHeight + 2 * GAP)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
      setHostNoticeRoom(0)
    }
  }, [kind])

  const restart = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.kettu.agents.restart()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pointer-events-none fixed top-[calc(env(safe-area-inset-top,0px)+9px)] right-(--caption-room) left-0 z-[70] flex items-start justify-center gap-2 px-4">
      <AnimatePresence initial={false}>
        {shown && (
          <motion.div
            key={shown.kind}
            ref={pill}
            role="status"
            data-overlay-layer=""
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2 } }}
            exit={fadeExit}
            className={cn(
              'app-region-no-drag pointer-events-auto flex items-center bg-popover text-xs text-secondary shadow-menu',
              revoked
                ? 'min-h-[calc(26px*var(--ui-scale))] max-w-full flex-wrap justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-border-default py-1 pr-1.5 pl-3'
                : 'min-h-[calc(26px*var(--ui-scale))] gap-1.5 rounded-2xl pr-1 pl-3 phone:flex-wrap phone:justify-center phone:py-1',
            )}
          >
            {shown.kind === 'returning' ? (
              <>
                <Spinner className="size-3" />
                <span className="pr-2">
                  {shown.away
                    ? t('hostBanner.reconnectingTo', { name: shown.away })
                    : t(shown.resuming ? 'hostBanner.reconnecting' : 'hostBanner.restarting')}
                </span>
              </>
            ) : revoked ? (
              <>
                <Glyph icon={Alert02Icon} size={14} className="shrink-0 text-danger" />
                <span className="flex-1 basis-48">{t('hostBanner.windowRevoked')}</span>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  className="app-region-no-drag shrink-0 rounded-full"
                  onClick={reloadAppWindow}
                >
                  <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
                  {t('hostBanner.reloadWindow')}
                </Button>
              </>
            ) : (
              <>
                <Glyph icon={Alert02Icon} size={14} className="text-danger" />
                <span className={error ? 'text-danger' : undefined}>
                  {error ?? t('hostBanner.stopped')}
                </span>
                <Button
                  variant="quiet"
                  size="xs"
                  className="rounded-full"
                  disabled={busy}
                  onClick={() => void restart()}
                >
                  {busy ? (
                    <Spinner data-icon="inline-start" className="size-3" />
                  ) : (
                    <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
                  )}
                  {t('hostBanner.restart')}
                </Button>
                {isWeb && <RefreshCacheButton variant="quiet" size="xs" className="rounded-full" />}
                <Button
                  variant="quiet"
                  size="xs"
                  className="rounded-full"
                  onClick={() => void openReport({ origin: 'host' })}
                >
                  {t('hostBanner.reportProblem')}
                </Button>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {hasRecording && (
        <PartBoundary>
          <RecordingPill />
        </PartBoundary>
      )}
    </div>
  )
}
