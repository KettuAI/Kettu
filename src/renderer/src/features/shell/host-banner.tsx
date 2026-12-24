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
import { useOtherHosts } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useWebHostStore } from '@renderer/stores/web-host'
import { useActiveHostId } from '@renderer/stores/window-host'
import { RefreshCacheButton } from '@renderer/web/refresh-cache-action'
import { Glyph } from './glyph'
import { isHostReturning, setHostNoticeRoom, useHostAwaySaid } from './host-notice'
import { usePhoneWindow } from './narrow'

/** What is free above and below the notice, in pixels: it centers one line in the title row. */
const GAP = 9

/**
 * The agent host's state while it is away, and a recording of steps to reproduce: small status
 * pills in the title row. While the host's state shows, the shell starts the main area below it, so
 * it covers none of a page's tabs and buttons, and the window's own buttons and the corner's
 * controls stay where they are, with the pills centered in the row's free part. Where a view says
 * itself that the host is away, as the artifact viewer does while it comes back, that is not said
 * again.
 */
export function HostBanner() {
  const { t } = useTranslation('shell')
  const state = useConnectionStore((s) => s.agentHost)
  // In a browser it is the connection that went, and to which of several computers matters.
  const away = useWebHostStore((s) =>
    isWeb && s.host && s.host.connection.state !== 'online' ? s.host.name : null,
  )
  // While another one is connected and shows, the sidebar says enough: the page goes on.
  const others = useOtherHosts().some((host) => host.connection.state === 'online')
  const elsewhere = useActiveHostId() !== null
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const said = useHostAwaySaid()
  const phone = usePhoneWindow()
  const sidebarStyle = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const waiting = isHostReturning(state)
  const revoked = state === 'revoked'
  const shown =
    state !== 'connected' && !(waiting && (said || (away !== null && others && elsewhere)))
  const root = useRef<HTMLDivElement>(null)
  const pill = useRef<HTMLDivElement>(null)

  // Measured, since the revoked window's words wrap where the window is narrow.
  useLayoutEffect(() => {
    const el = pill.current
    if (!el || !shown) return
    const measure = () => setHostNoticeRoom(el.offsetHeight + 2 * GAP)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
      setHostNoticeRoom(0)
    }
  }, [shown, state])

  // Beside the sidebar and the corner's controls. On a phone the whole workbench moves down.
  useLayoutEffect(() => {
    const row = root.current
    const main = document.querySelector('[data-kettu-region="main"]')
    const corner = document.querySelector('.ui-as-corner')
    if (!row || !main || !corner || !shown || phone) return
    const place = () => {
      // With the sidebar hidden the row's box still reaches where its edge was.
      const controls = Array.from(corner.children, (el) => el.getBoundingClientRect().right)
      const left = Math.max(main.getBoundingClientRect().left, ...controls)
      row.style.left = `${left}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(main)
    observer.observe(corner)
    return () => {
      observer.disconnect()
      row.style.left = ''
    }
  }, [shown, phone, sidebarStyle])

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
      className="pointer-events-none fixed top-[calc(env(safe-area-inset-top,0px)+9px)] right-(--caption-room) left-0 z-[70] flex items-start justify-center gap-2 px-4"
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
              revoked
                ? 'min-h-[calc(26px*var(--ui-scale))] max-w-full flex-wrap justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-border-default py-1 pr-1.5 pl-3'
                : 'min-h-[calc(26px*var(--ui-scale))] gap-1.5 rounded-2xl pr-1 pl-3 phone:flex-wrap phone:justify-center phone:py-1',
            )}
          >
            {waiting ? (
              <>
                <Spinner className="size-3" />
                <span className="pr-2">
                  {away
                    ? t('hostBanner.reconnectingTo', { name: away })
                    : t(state === 'resuming' ? 'hostBanner.reconnecting' : 'hostBanner.restarting')}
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
      <RecordingPill />
    </div>
  )
}
