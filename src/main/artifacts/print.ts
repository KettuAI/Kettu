// A typed artifact's PDF: its viewer laid out for print, every page on a sheet of the page's own
// size, printed by Chromium in a hidden window of the thumbnails' session.

import { BrowserWindow, type Session, type WebContents } from 'electron'
import { limitBroadcasts } from '../events'
import { t } from '../i18n'
import { createLogger } from '../log'

const log = createLogger('artifacts')

/** How long the viewer has to lay out its pages and load their pictures. */
const READY_WAIT_MS = 20_000
const POLL_MS = 150

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The most characters of formula results a workbook's viewer hands over for an export. */
const MAX_RESULTS_CHARS = 16_000_000

/** The viewer at `page` (a version's entry URL) printed as a PDF. */
export function printViewer(session: Session, page: string): Promise<Buffer> {
  return withPrintView(session, page, (contents) =>
    contents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    }),
  )
}

/**
 * The formula results a workbook's viewer worked out once laid out for print, as it left them on
 * its root; null when it left none. Only data: the export checks them against the version.
 */
export function viewerResults(session: Session, page: string): Promise<unknown> {
  return withPrintView(session, page, async (contents) => {
    const text: unknown = await contents.executeJavaScript(
      'document.documentElement.dataset.results ?? null',
      true,
    )
    if (typeof text !== 'string' || text.length > MAX_RESULTS_CHARS) return null
    try {
      return JSON.parse(text) as unknown
    } catch {
      return null
    }
  })
}

/** The viewer at `page` laid out for print in a hidden window, read once it is ready. */
async function withPrintView<T>(
  session: Session,
  page: string,
  read: (contents: WebContents) => Promise<T>,
): Promise<T> {
  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: {
      session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  })
  try {
    const contents = window.webContents
    limitBroadcasts(contents, [])
    contents.setAudioMuted(true)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    await contents.loadURL(`${page}?view=print`)
    // The viewer marks its root once its pages and pictures are in; what it says only decides
    // when its own PDF is taken.
    const until = Date.now() + READY_WAIT_MS
    for (;;) {
      if (window.isDestroyed()) throw new Error(t('artifacts.printClosed'))
      const ready = await Promise.race([
        contents.executeJavaScript("document.documentElement.dataset.ready === 'true'", true).then(
          (value: unknown) => value === true,
          () => false,
        ),
        delay(1_000).then(() => false),
      ])
      if (ready) break
      if (Date.now() > until) {
        log.warn('The viewer did not say it was ready to print; printing what it shows')
        break
      }
      await delay(POLL_MS)
    }
    return await read(contents)
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}
