import { useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Alert02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { RecordingPill } from '@renderer/features/report/report-status'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { errorMessage, reloadAppWindow } from '@renderer/lib/host'
import { fadeExit } from '@renderer/lib/motion'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useConnectionStore } from '@renderer/stores/connection'
import { openReport } from '@renderer/stores/report'
import { RefreshCacheButton } from '@renderer/web/refresh-cache-action'
import { Glyph } from './glyph'
import {
  isHostReturning,
  setHostNoticeRoom,
  useHostAwaySaid,
  useHostNoticeUnder,
} from './host-notice'

/** What the notice keeps free above and below itself under a view's bar, in pixels. */
const GAP = 8

/**
 * The agent host's state while it is away, and a recording of steps to reproduce: small status
 * pills centred on the title row. They float instead of pushing the window down, so the macOS
 * traffic lights never sit on them. Where a view says itself that the host is away, as the
 * artifact viewer does while it comes back, that is not said again. Over a view with controls in
 * the title row, as the viewer in the main area, the host's state goes under the row instead, in
 * room the view leaves for it.
 */
export function HostBanner() {
  const { t } = useTranslation('shell')
  const state = useConnectionStore((s) => s.agentHost)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const said = useHostAwaySaid()
  const under = useHostNoticeUnder()
  const waiting = isHostReturning(state)
  const revoked = state === 'revoked'
  const shown = state !== 'connected' && !(waiting && said)
  const below = revoked || (under && shown)
  const root = useRef<HTMLDivElement>(null)
  const pill = useRef<HTMLDivElement>(null)

  // Measured, since the revoked window's words wrap where the window is narrow.
  useLayoutEffect(() => {
    const row = root.current
    const el = pill.current
    if (!row || !el || !below) return
    const measure = () => {
      const margin = parseFloat(getComputedStyle(row).marginTop) || 0
      setHostNoticeRoom(margin + el.offsetHeight + 2 * GAP)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
      setHostNoticeRoom(0)
    }
  }, [below, state])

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
    <div
      ref={root}
      className="pointer-events-none fixed inset-x-0 top-[calc((var(--head-height)-26px)/2)] z-[70] flex items-start justify-center gap-2 px-4 phone:mt-2"
    >
      <AnimatePresence initial={false}>
        {shown && (
          <motion.div
            key={state}
            ref={pill}
            role="status"
            data-overlay-layer=""
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2 } }}
            exit={fadeExit}
            className={cn(
              'app-region-no-drag pointer-events-auto flex items-center bg-popover text-xs text-secondary shadow-menu',
              // On the pill, not the row, so that one fading out stays where it was.
              below && 'mt-[calc((var(--head-height)+26px)/2+8px)]',
              revoked
                ? 'min-h-[26px] max-w-full flex-wrap justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-border-default py-1 pr-1.5 pl-3'
                : 'h-[26px] gap-1.5 rounded-full pr-1 pl-3',
            )}
          >
            {waiting ? (
              <>
                <Spinner className="size-3" />
                <span className="pr-2">
                  {t(state === 'resuming' ? 'hostBanner.reconnecting' : 'hostBanner.restarting')}
                </span>
              </>
            ) : revoked ? (
              <>
                <Glyph icon={Alert02Icon} size={14} className="shrink-0 text-danger" />
                <span>{t('hostBanner.windowRevoked')}</span>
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
      <RecordingPill />
    </div>
  )
}
