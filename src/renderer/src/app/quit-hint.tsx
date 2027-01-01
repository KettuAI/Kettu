import { useEffect, useId, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { applyHostTopLayerWrapperStyle } from '@renderer/components/ui/top-layer'
import { springs } from '@renderer/lib/motion'
import { platform } from '@renderer/lib/platform'
import { activateQuitHintLayer } from '@renderer/lib/top-layer'
import { useOverlayStore } from '@renderer/stores/overlays'
import { quitHintKeys, useQuitHintStore, type QuitHintShown } from '@renderer/stores/quit-hint'

/** The first Mod+Q's hint in the middle of the window, its Q key running out with the time left. */
export function QuitHint() {
  const { t } = useTranslation('updates')
  const shown = useQuitHintStore((s) => s.shown)
  const id = useId()
  const { caps, label } = quitHintKeys(platform)
  // It can cover the browser pane's native view, as a toast can, without holding sidebar peek.
  useEffect(() => {
    useOverlayStore.getState().set(id, shown !== null, { passive: true })
    return () => useOverlayStore.getState().set(id, false)
  }, [id, shown])
  const visual = (
    <AnimatePresence>
      {shown && (
        <QuitHintLayer key={shown.expiresAt}>
          <motion.div
            data-overlay-layer=""
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.18 } }}
            transition={springs.card}
            className="grid justify-items-center gap-2.5 rounded-2xl bg-hud px-6 pt-4.5 pb-3.5 shadow-hud backdrop-blur-[calc(var(--blur-strong)*4/3)] backdrop-saturate-150"
          >
            <span className="flex gap-1.5">
              {caps.map((cap, index) => (
                <Key
                  key={cap}
                  wide={cap.length > 1}
                  countdown={index === caps.length - 1 ? shown : undefined}
                >
                  {cap}
                </Key>
              ))}
            </span>
            <span className="text-label font-medium text-hud-text">{t('quit.again')}</span>
          </motion.div>
        </QuitHintLayer>
      )}
    </AnimatePresence>
  )
  // Screen readers need the live region to exist before the popover opens.
  return createPortal(
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {shown && t('quit.pressAgain', { shortcut: label })}
      </div>
      {visual}
    </>,
    document.body,
  )
}

function mountQuitHint(element: HTMLDivElement | null) {
  if (!element) return
  applyHostTopLayerWrapperStyle(element)
  return activateQuitHintLayer(element)
}

function QuitHintLayer({ children }: { children: ReactNode }) {
  return (
    <div
      ref={mountQuitHint}
      popover="manual"
      data-kettu-top-layer="quit-hint"
      className="kettu-host-top-layer"
      aria-hidden
    >
      <div className="pointer-events-none fixed inset-0 grid place-items-center">{children}</div>
    </div>
  )
}

function Key({
  children,
  countdown,
  wide = false,
}: {
  children: ReactNode
  countdown?: QuitHintShown
  wide?: boolean
}) {
  return (
    <kbd
      className={`relative isolate grid h-9.5 min-w-9.5 place-items-center overflow-hidden rounded-xl bg-hud-key font-sans font-medium text-hud-ink shadow-hud-key ${wide ? 'px-3 text-base' : 'px-2.5 text-lg'}`}
    >
      {countdown && (
        <span
          className="absolute inset-0 -z-10 origin-right animate-run-out bg-hud-countdown motion-reduce:[animation-timing-function:step-end]"
          style={{
            animationDuration: `${countdown.duration}ms`,
            animationDelay: `${-countdown.elapsed}ms`,
          }}
        />
      )}
      {children}
    </kbd>
  )
}
