import './overlay.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { applyOverlayLanguage, overlayI18n } from '@renderer/components/control/overlay-i18n'
import { initOverlayRuntime } from '@renderer/components/control/overlay-runtime'
import { OverlayRoot } from './overlay-page'

document.documentElement.dataset.platform = window.kettu.platform
document.documentElement.dataset.client = window.kettu.client

// As the window does, the first render waits for the language, the text size and the colors.
initOverlayRuntime(applyOverlayLanguage)
  .then(() =>
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <I18nextProvider i18n={overlayI18n}>
          <OverlayRoot />
        </I18nextProvider>
      </StrictMode>,
    ),
  )
  .catch((error: unknown) => console.error('The page overlay could not start', error))
