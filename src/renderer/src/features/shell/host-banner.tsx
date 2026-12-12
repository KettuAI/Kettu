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

  const reloadWindow = (): void => {
    if (!isWeb && typeof window.kettu?.app?.reloadWindow === 'function') {
      try {
        window.kettu.app.reloadWindow()
        return
      } catch {
        // Fall through to a renderer-side reload if the preload bridge is unavailable.
      }
    }
    window.location.reload()
  }

  return (
    <div
      className={cn(
        'pointer-events-none fixed inset-x-0 z-[70] flex justify-center gap-2 px-4',
        revoked
          ? hasBand
            ? 'top-[calc(var(--title-bar)+8px)]'
            : 'top-[calc(var(--sheet-gap)+var(--top-bar)+8px)]'
          : said && !hasBand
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
            data-overlay-layer=""
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2 } }}
            exit={fadeExit}
            className={cn(
              'app-region-no-drag pointer-events-auto flex items-center bg-popover text-xs text-secondary shadow-menu',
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
                  variant="quiet"
                  size="xs"
                  className="app-region-no-drag shrink-0 rounded-full"
                  onClick={reloadWindow}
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
