// An artifact's PDF: a typed viewer laid out for print, or an HTML page rendered at its entry URL,
// printed by Chromium in a hidden window of the thumbnails' session.

import { BrowserWindow, type Session, type WebContents } from 'electron'
import { PortRequestError } from '@shared/port-rpc'
import { limitBroadcasts } from '../events'
import { t } from '../i18n'
import { createLogger } from '../log'
import { mayNavigate } from './guards'
import { artifactHost } from './origins'

const log = createLogger('artifacts')

/** How long a typed viewer has to lay out its pages and load their pictures. */
const READY_WAIT_MS = 20_000
const POLL_MS = 150
/** How long an untyped HTML page's fonts and images may take to settle before printing. */
const PAGE_SETTLE_WAIT_MS = 3_000
/** Brief post-load settle window for untyped HTML pages to finish initial paint. */
const PAGE_SETTLE_MS = 400
/** How long the ready page may take to print or hand over its results before it is given up. */
const READ_WAIT_MS = 60_000
const READ_TIMED_OUT = Symbol('timed out')

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function raceTimeout<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function printClosedError(): PortRequestError {
  return new PortRequestError({
    code: 'unavailable',
    message: t('artifacts.printClosed'),
    log: 'Artifact print window closed before printing',
  })
}

function printTimedOutError(): PortRequestError {
  return new PortRequestError({
    code: 'timeout',
    message: t('artifacts.printTimedOut'),
    log: `Artifact print window did not answer within ${READ_WAIT_MS} ms`,
  })
}

const PAGE_MEDIA_SETTLED_SCRIPT = `
  Promise.all([
    document.fonts ? document.fonts.ready.catch(() => undefined) : Promise.resolve(),
    ...Array.from(document.images, (img) =>
      img.complete
        ? Promise.resolve()
        : new Promise((resolve) => {
            img.addEventListener('load', resolve, { once: true })
            img.addEventListener('error', resolve, { once: true })
          }),
    ),
  ]).then(() => true)
`

/** The most characters of formula results a workbook's viewer hands over for an export. */
const MAX_RESULTS_CHARS = 16_000_000

export interface PrintViewerOptions {
  /**
   * True for built-in typed viewers (`document`, `slides`, `sheet`), which load `?view=print` and
   * mark `document.documentElement.dataset.ready = 'true'`. False for untyped HTML pages, which
   * load their entry URL directly and print once fonts and images settle.
   */
  waitForViewer?: boolean
}

/** The artifact page at `page` (a version's entry URL) printed as a PDF. */
export function printViewer(
  session: Session,
  page: string,
  options: PrintViewerOptions = {},
): Promise<Buffer> {
  return withPrintView(session, page, options.waitForViewer ?? true, (contents) =>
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
  return withPrintView(session, page, true, async (contents) => {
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

/** The artifact page at `page` rendered in a hidden window, read once it is ready to print. */
async function withPrintView<T>(
  session: Session,
  page: string,
  waitForViewer: boolean,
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
    const originHost = artifactHost(page)
    limitBroadcasts(contents, [])
    contents.setAudioMuted(true)
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    contents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame || details.isSameDocument) return
      if (!originHost || !mayNavigate(originHost, details.url, false)) {
        details.preventDefault()
      }
    })
    const targetUrl = waitForViewer ? `${page}?view=print` : page
    let timedOut = false
    const loaded = await raceTimeout(
      contents.loadURL(targetUrl).then(
        () => ({ ok: true as const }),
        (error: unknown) => {
          if (timedOut) return { ok: false as const, error: null }
          return { ok: false as const, error }
        },
      ),
      READY_WAIT_MS,
      'timed_out' as const,
    )
    if (window.isDestroyed()) throw printClosedError()
    if (loaded === 'timed_out') {
      timedOut = true
      contents.stop()
      log.warn('The page did not finish loading in time to print; printing what it shows')
    } else if (!loaded.ok) {
      throw loaded.error
    } else if (waitForViewer) {
      // The viewer marks its root once its pages and pictures are in; what it says only decides
      // when its own PDF is taken.
      const until = Date.now() + READY_WAIT_MS
      for (;;) {
        if (window.isDestroyed()) throw printClosedError()
        const ready = await raceTimeout(
          contents
            .executeJavaScript("document.documentElement.dataset.ready === 'true'", true)
            .then(
              (value: unknown) => value === true,
              () => false,
            ),
          1_000,
          false,
        )
        if (ready) break
        if (Date.now() > until) {
          log.warn('The viewer did not say it was ready to print; printing what it shows')
          break
        }
        await delay(POLL_MS)
      }
    } else {
      await raceTimeout(
        contents.executeJavaScript(PAGE_MEDIA_SETTLED_SCRIPT, false).then(
          () => true,
          () => false,
        ),
        PAGE_SETTLE_WAIT_MS,
        false,
      )
      if (window.isDestroyed()) throw printClosedError()
      await delay(PAGE_SETTLE_MS)
    }
    if (window.isDestroyed()) throw printClosedError()
    // A page that blocks its renderer never answers, and the next export waits for this one.
    const result = await raceTimeout(read(contents), READ_WAIT_MS, READ_TIMED_OUT)
    if (result === READ_TIMED_OUT) throw printTimedOutError()
    return result as T
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}
