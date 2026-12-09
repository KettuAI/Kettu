// Previewing a session's HTML file as a page, which this computer's agent host serves on the
// loopback address: in a tab of the session's browser, or in the default browser.

import { isPreviewableHtmlPath } from '@shared/html-preview'
import type { ClientForwardTunnel } from '@shared/remote/transfers'
import { toast } from '@renderer/components/ui/toast'
import { revealSurface } from '@renderer/features/shell/open-surfaces'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { isWeb, platform } from '@renderer/lib/platform'
import { openBotBrowser } from '@renderer/stores/bot-panel'
import { useBrowserStore } from '@renderer/stores/browser'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { hasSessionSidePanel, toggleSidePane } from '@renderer/stores/view'

const previewTunnels = new Map<string, Promise<ClientForwardTunnel>>()

async function ensurePreviewTunnel(
  hostId: string,
  remotePort: number,
): Promise<ClientForwardTunnel> {
  const key = `${hostId}:${remotePort}`
  const existing = previewTunnels.get(key)
  if (existing) {
    try {
      const tunnel = await existing
      const live = await window.kettu.remote.listTunnels(hostId)
      if (live.some((item) => item.id === tunnel.id)) return tunnel
    } catch {
      // Stale or closed tunnel; open a fresh one below.
    }
    previewTunnels.delete(key)
  }
  const opened = window.kettu.remote.openTunnel({ hostId, remotePort }).catch((error) => {
    previewTunnels.delete(key)
    throw error
  })
  previewTunnels.set(key, opened)
  return opened
}

/** Whether `path`, relative to the session's folder, names an HTML file a page can show. */
export function isHtmlFile(path: string): boolean {
  return isPreviewableHtmlPath(path, platform)
}

/**
 * Whether a preview is offered for files of `folder` in the session: in the desktop app, for any
 * active session (local or remote — remote loopback preview ports are auto-forwarded locally).
 */
export function useHtmlPreview(sessionId: string | null, folder: string | null): boolean {
  const open = useSessionsStore((s) => {
    const summary = sessionId ? s.byId[sessionId] : undefined
    return summary !== undefined && summary.archivedAt === null
  })
  return !isWeb && open && folder !== null
}

/** The page's address; `path` is relative to the session's folder. */
async function pageUrl(sessionId: string, path: string, folder?: string | null): Promise<string> {
  const summary = useSessionsStore.getState().byId[sessionId]
  const hostId = folder ? hostOfPath(folder) : summary ? hostOfSession(summary) : null
  const rawUrl = await hostAt(hostId, 'files.preview', { sessionId, path })
  if (hostId === null) return rawUrl
  const parsed = URL.parse(rawUrl)
  if (!parsed) return rawUrl
  const remotePort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  if (!Number.isInteger(remotePort) || remotePort <= 0) return rawUrl
  const tunnel = await ensurePreviewTunnel(hostId, remotePort)
  parsed.hostname = tunnel.localHost
  parsed.port = String(tunnel.localPort)
  return parsed.toString()
}

function samePage(a: string | null, b: string): boolean {
  const left = a ? URL.parse(a) : null
  const right = URL.parse(b)
  return !!left && !!right && left.origin === right.origin && left.pathname === right.pathname
}

/** Shows the file's page in a tab of the session's browser, the one already open on it if any. */
export async function previewHtml(sessionId: string, path: string): Promise<void> {
  try {
    const url = await pageUrl(sessionId, path)
    const tabs = useBrowserStore.getState().bySession[sessionId]?.tabs ?? []
    const open = tabs.find((tab) => samePage(tab.url, url))
    if (open) {
      revealSurface(sessionId, 'page', open.id)
      return
    }
    if (!(await window.kettu.browser.newTab(sessionId))) {
      toast(i18n.t('files:htmlPreview.tooManyTabs'))
      return
    }
    await window.kettu.browser.navigate(sessionId, url)
    if (!hasSessionSidePanel(sessionId)) openBotBrowser(sessionId)
    else toggleSidePane(sessionId, 'browser', true)
  } catch (error) {
    toast(i18n.t('files:htmlPreview.failed', { error: errorMessage(error) }))
  }
}

/** Opens the file's page in the default browser, at the same address. */
export async function openHtmlInBrowser(sessionId: string, path: string): Promise<void> {
  try {
    const url = await pageUrl(sessionId, path)
    // Main hands the address of a window the page opens to the default browser.
    window.open(url, '_blank', 'noreferrer')
  } catch (error) {
    toast(i18n.t('files:htmlPreview.failed', { error: errorMessage(error) }))
  }
}
