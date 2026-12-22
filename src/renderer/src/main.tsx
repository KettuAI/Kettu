import '@shared/url-parse-polyfill'
import './styles/globals.css'

import { bootstrap } from './app/bootstrap'
import { renderApp } from './app/render'
import { loadStartLanguage } from './lib/i18n'

// The strings come before anything that may ask for one. The first render then waits for the
// settings and the themes, an IPC round trip each and side by side, so it already has the user's
// language, text size and colors instead of switching a frame later.
void loadStartLanguage()
  .then(bootstrap)
  .then(() => renderApp(document.getElementById('root')!))
