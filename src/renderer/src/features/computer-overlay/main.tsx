import './computer-overlay.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ComputerOverlayApi } from '@shared/computer-overlay'
import { initOverlayRuntime } from '@renderer/components/control/overlay-runtime'
import { OverlayRoot } from './overlay-root'

const api = window.kettu as unknown as ComputerOverlayApi
document.documentElement.dataset.overlay = api.part

// Only the floating label renders localized strings; the border-light window skips i18n entirely.
const languageSync =
  api.part === 'label'
    ? import('./label-i18n').then(({ applyLabelLanguage }) => applyLabelLanguage)
    : Promise.resolve(undefined)

// As the window does, the first render waits for the language, the text size and the colors.
languageSync
  .then((onLanguage) => initOverlayRuntime(onLanguage))
  .then(() =>
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <OverlayRoot />
      </StrictMode>,
    ),
  )
  .catch((error: unknown) => console.error('The computer overlay could not start', error))
