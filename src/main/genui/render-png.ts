// Offscreen sandboxed PNG renderer for `request_decision` HTML previews.
// Renders each HTML fragment in an isolated, offline Electron session with the same strict CSP
// as `render_ui` HTML cards and encodes the captured surface to PNG.

import { BrowserWindow, session, type Session } from 'electron'
import { GENUI_LIMITS, GENUI_SANDBOX_CSP } from '@shared/genui'
import { encodeNativeImageToPng } from '../browser/png-encoder'
import { limitBroadcasts } from '../events'
import { restrictPermissions } from '../permissions'

const PARTITION = 'kettu-decision-render'
const LOAD_TIMEOUT_MS = 5_000
const SETTLE_MS = 250
const MIN_DIM = 120
const MAX_DIM = 1_600

let renderSession: Session | null = null
let queue: Promise<unknown> = Promise.resolve()

function clampDim(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(MIN_DIM, Math.min(MAX_DIM, Math.round(value)))
}

function getRenderSession(): Session {
  if (renderSession) return renderSession
  const ses = session.fromPartition(PARTITION, { cache: false })
  restrictPermissions(
    ses,
    () => false,
    () => true,
  )
  ses.on('will-download', (_, item) => item.cancel())
  // Block every network request: only inline data:/blob: resources inside the HTML are allowed.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url.startsWith('data:') || details.url.startsWith('blob:')
    callback({ cancel: !allowed })
  })
  renderSession = ses
  return ses
}

function wrapHtmlForCapture(html: string): string {
  const headInject =
    `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}">` +
    '<style>html,body{margin:0;padding:0;background:#ffffff;color:#1f1f1f;font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif}*,*::before,*::after{box-sizing:border-box;scrollbar-width:none !important}</style>'
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${headInject}`)
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${headInject}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headInject}</head><body>${html}</body></html>`
}

async function captureHtml(
  html: string,
  width: number,
  height: number,
): Promise<{ png: Buffer; width: number; height: number } | null> {
  if (Buffer.byteLength(html, 'utf8') > GENUI_LIMITS.maxHtmlBytes) return null
  const w = clampDim(width, 720)
  const h = clampDim(height, 480)
  const win = new BrowserWindow({
    show: false,
    width: w,
    height: h,
    useContentSize: true,
    frame: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      offscreen: true,
      session: getRenderSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  })
  try {
    const contents = win.webContents
    limitBroadcasts(contents, [])
    contents.setAudioMuted(true)
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())

    const doc = wrapHtmlForCapture(html)
    let timer: ReturnType<typeof setTimeout> | undefined
    const loaded = await Promise.race([
      contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(doc)}`).then(
        () => 'loaded' as const,
        () => 'failed' as const,
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), LOAD_TIMEOUT_MS)
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (loaded === 'failed' || win.isDestroyed()) return null
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
    if (win.isDestroyed()) return null
    const captured = await contents.capturePage()
    if (captured.isEmpty()) return null
    const png = await encodeNativeImageToPng(captured)
    const size = captured.getSize()
    return { png, width: size.width, height: size.height }
  } catch {
    return null
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

/** Serializes offscreen HTML-to-PNG renders to avoid memory spikes on constrained hosts. */
export function renderDecisionHtmlPng(
  html: string,
  width: number,
  height: number,
): Promise<{ png: Buffer; width: number; height: number } | null> {
  const run = queue.then(() => captureHtml(html, width, height))
  queue = run.catch(() => {})
  return run
}
