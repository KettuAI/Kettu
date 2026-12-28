import { MotionConfig } from 'motion/react'
import { shownReduceMotion } from '@shared/settings'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { themeNoMotion } from '@renderer/lib/theme-no-motion'
import { ThemeUiIconsProvider } from '@renderer/lib/themed-hugeicons'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { App } from './app'

/** Every Motion animation honors Reduce motion, the OS setting under System, and theme no-motion. */
export function Root() {
  const reduceMotion = useSettingsStore((s) => shownReduceMotion(s.settings.appearance))
  const shownTheme = useThemesStore((s) => s.shown)
  // Re-read the cached token whenever the active theme changes; OS reduce-motion always wins.
  const noMotion = shownTheme !== null && themeNoMotion()
  return (
    <MotionConfig reducedMotion={reduceMotion === 'always' || noMotion ? 'always' : 'user'}>
      <ThemeUiIconsProvider>
        <ErrorBoundary label="root" reload className="h-svh bg-(--bg-app)">
          <App />
        </ErrorBoundary>
      </ThemeUiIconsProvider>
    </MotionConfig>
  )
}
