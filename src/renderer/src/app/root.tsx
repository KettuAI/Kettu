import { MotionConfig } from 'motion/react'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { App } from './app'

/** Every Motion animation honors Reduce motion, the OS setting under System, and theme no-motion. */
export function Root() {
  const reduceMotion = useSettingsStore((s) => s.settings.appearance.reduceMotion)
  const shownTheme = useThemesStore((s) => s.shown)
  // Re-read the computed token whenever the active theme changes; OS reduce-motion always wins.
  const themeNoMotion =
    shownTheme !== null &&
    typeof document !== 'undefined' &&
    getComputedStyle(document.documentElement).getPropertyValue('--motion-none').trim() === 'on'
  return (
    <MotionConfig reducedMotion={reduceMotion === 'always' || themeNoMotion ? 'always' : 'user'}>
      <ErrorBoundary label="root" reload className="h-svh bg-(--bg-app)">
        <App />
      </ErrorBoundary>
    </MotionConfig>
  )
}
