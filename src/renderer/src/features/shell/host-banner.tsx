import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Alert02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { RecordingPill } from '@renderer/features/report/report-status'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { errorMessage } from '@renderer/lib/host'
import { fadeExit } from '@renderer/lib/motion'
import { hasBand, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useConnectionStore } from '@renderer/stores/connection'
import { openReport } from '@renderer/stores/report'
import { RefreshCacheButton } from '@renderer/web/refresh-cache-action'
import { Glyph } from './glyph'
import { useHostAwaySaid } from './host-notice'

/**
 * The agent host's state while it is away, and a recording of steps to reproduce: small status
 * pills centred over the top bar, or on Windows and Linux in the band above it. They float instead
 * of pushing the window down, so the macOS traffic lights never sit on them. Where a view says
 * itself that the host is away, as the artifact viewer does in its bar's own place, the restart is
 * not said again over that bar, and the stopped host's actions go under it.
 */
export function HostBanner() {
  const { t } = useTranslation('shell')
  const state = useConnectionStore((s) => s.agentHost)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const said = useHostAwaySaid()
  const waiting = state === 'reconnecting' || state === 'resuming'
  const revoked = state === 'revoked'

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
      className={cn(
        'pointer-events-none absolute inset-x-0 z-50 flex justify-center gap-2',
        said && !hasBand
          ? 'top-[calc(var(--sheet-gap)+var(--top-bar)+8px)]'
          : hasBand
            ? 'top-[calc((var(--title-bar)-26px)/2)]'
            : 'top-[calc(var(--sheet-gap)+(var(--top-bar)-26px)/2)]',
      )}
    >
      <AnimatePresence initial={false}>
        {state !== 'connected' && !(waiting && said) && (
          <motion.div
            key={state}
            role="status"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2 } }}
            exit={fadeExit}
            className="app-region-no-drag pointer-events-auto flex h-[26px] items-center gap-1.5 rounded-full bg-popover pr-1 pl-3 text-xs text-secondary shadow-menu"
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
                <Glyph icon={Alert02Icon} size={14} className="text-danger" />
                <span>{t('hostBanner.windowRevoked')}</span>
                <Button
                  variant="quiet"
                  size="xs"
                  className="rounded-full"
                  onClick={() => window.location.reload()}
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
