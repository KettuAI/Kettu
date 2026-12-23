// The page of a window that shows one computer's screen, with the look and the language of the app.

import '../../styles/globals.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { loadStartLanguage } from '@renderer/lib/i18n'
import { platform } from '@renderer/lib/platform'
import { setWindowFullScreen } from '@renderer/lib/window-fullscreen'
import { initSettings } from '@renderer/stores/settings'
import { initThemes } from '@renderer/stores/themes'
import { screenApi } from './api'
import { ScreenRoot } from './screen-root'

document.documentElement.dataset.platform = platform
document.documentElement.dataset.client = 'desktop'
screenApi.window.onFullScreen(setWindowFullScreen)

async function start(): Promise<void> {
  // Each has something to go on with: the English strings, the default settings, Kettu's theme.
  await loadStartLanguage().catch((error: unknown) =>
    console.error('Could not read the strings to start with', error),
  )
  const [target] = await Promise.all([
    screenApi.screen.target(),
    ...[initSettings(), initThemes()].map((ready) =>
      ready.catch((error: unknown) => console.error('Could not read the look', error)),
    ),
  ])
  if (!target) {
    screenApi.screen.close()
    return
  }
  document.title = target.hostName
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary label="screen-window" reload className="h-svh bg-(--bg-app)">
        <ScreenRoot target={target} />
      </ErrorBoundary>
    </StrictMode>,
  )
}

void start()
