// Read-only `kettu-theme` protocol: serves only the chosen theme's (and active mix themes')
// validated package assets, and other installed themes' declared preview images, to the app's own
// page, with strict path and symlink checks.

import { open, realpath } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { CustomScheme, Session, WebFrameMain } from 'electron'
import { parseRange } from '@shared/media'
import { parseThemeAssetUrl, THEME_SCHEME } from '@shared/theme-protocol'
import type { RendererPage } from './renderer'
import { refuseRequests } from './request-filter'

/** Stream- and CORS-enabled so video backgrounds and @font-face rules load cleanly. */
export const themeScheme: CustomScheme = {
  scheme: THEME_SCHEME,
  privileges: { standard: true, secure: true, stream: true, corsEnabled: true },
}

export interface ThemeAssetSource {
  /** Installed theme ids currently permitted to serve assets (empty in safe mode). */
  allowedThemeIds(): ReadonlySet<string>
  /** Whether an installed theme's manifest names the asset as a preview (never in safe mode). */
  isPreviewAsset(themeId: string, assetPath: string): boolean
  /** Resolves a validated package asset to its real on-disk file path, or null. */
  resolveAssetPath(themeId: string, assetPath: string): Promise<string | null>
}

const SVG_CSP = "default-src 'none'; img-src data:; sandbox"

const HEADERS = {
  'Accept-Ranges': 'bytes',
  // Request filter restricts access to the app's main frame; fonts require CORS header.
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; sandbox",
}

function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...HEADERS, ...headers } })
}

/** Answers one read-only request on `kettu-theme://`. */
export async function respondThemeAsset(
  request: Request,
  source: ThemeAssetSource,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return emptyResponse(405, { Allow: 'GET, HEAD' })
  }
  const parsed = parseThemeAssetUrl(request.url)
  if (!parsed) return emptyResponse(404)
  if (
    !source.allowedThemeIds().has(parsed.themeId) &&
    !source.isPreviewAsset(parsed.themeId, parsed.assetPath)
  ) {
    return emptyResponse(404)
  }

  const resolvedPath = await source.resolveAssetPath(parsed.themeId, parsed.assetPath)
  if (!resolvedPath) return emptyResponse(404)

  try {
    // Recheck realpath right before open so a swapped symlink cannot escape the package.
    if ((await realpath(resolvedPath)) !== resolvedPath) return emptyResponse(404)
    const file = await open(resolvedPath, 'r')
    let streamed = false
    try {
      const info = await file.stat()
      if (!info.isFile()) return emptyResponse(404)
      const range = parseRange(request.headers.get('range'), info.size)
      if (range === 'unsatisfiable') {
        return emptyResponse(416, { 'Content-Range': `bytes */${info.size}` })
      }
      const { start, end } = range ?? { start: 0, end: info.size - 1 }
      const status = range ? 206 : 200
      const headers: Record<string, string> = {
        ...HEADERS,
        ...(parsed.mimeType === 'image/svg+xml' ? { 'Content-Security-Policy': SVG_CSP } : {}),
        'Content-Type': parsed.mimeType,
        'Content-Length': String(info.size === 0 ? 0 : end - start + 1),
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {}),
      }
      if (request.method === 'HEAD' || info.size === 0) {
        return new Response(null, { status, headers })
      }
      const stream = file.createReadStream({ start, end })
      streamed = true
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        status,
        headers,
      })
    } finally {
      if (!streamed) await file.close()
    }
  } catch {
    return emptyResponse(404)
  }
}

/** The window's page and the menu bar panel's, whose parts a theme can draw. */
export const drawsThemes = (page: RendererPage | null): boolean =>
  page === 'index' || page === 'tray'

/** Only the app's main frame may load theme assets; iframes and external pages are blocked. */
export function mayRequestThemeAsset(
  frame: WebFrameMain | null | undefined,
  isRendererUrl: (url: string | undefined) => boolean,
): boolean {
  try {
    return !!frame && frame.parent === null && isRendererUrl(frame.url)
  } catch {
    return false
  }
}

/** Registers the `kettu-theme:` handler and request filter on `session`. */
export function serveThemeAssets(
  session: Session,
  source: ThemeAssetSource,
  isRendererUrl: (url: string | undefined) => boolean,
): void {
  session.protocol.handle(THEME_SCHEME, (request) => respondThemeAsset(request, source))
  refuseRequests(
    session,
    (details) =>
      details.url.startsWith(`${THEME_SCHEME}:`) &&
      !mayRequestThemeAsset(details.frame, isRendererUrl),
  )
}
