// The scheme the main window's page loads over in a built app. Chromium keeps the compiled code of
// scripts for it, which it does not for `file:`, so a start no longer compiles all of them again.

import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { CustomScheme, OnBeforeRequestListenerDetails, Session } from 'electron'
import { APP_HOST, APP_SCHEME } from '@shared/app-scheme'
import { refuseRequests } from './request-filter'

export const appScheme: CustomScheme = {
  scheme: APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true },
}

/** The address of one of the built renderer's files. */
export const appPageUrl = (file: string): string => `${APP_SCHEME}://${APP_HOST}/${file}`

// What the build writes. No segment starts with a dot, and nothing is percent-encoded.
const FILE_PATH = /^(?:\/[\w@~+-][\w.@~+-]*)+$/

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

/** Answers one request with a file of the built renderer in `root`, and nothing outside it. */
export async function respondAppFile(
  request: Pick<Request, 'method' | 'url'>,
  root: string,
): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405 })
  const url = URL.parse(request.url)
  if (
    url?.protocol !== `${APP_SCHEME}:` ||
    url.host !== APP_HOST ||
    !FILE_PATH.test(url.pathname)
  ) {
    return new Response(null, { status: 404 })
  }
  try {
    const data = await readFile(join(root, url.pathname))
    return new Response(data, {
      headers: {
        'Content-Type': TYPES[extname(url.pathname)] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'none'",
      },
    })
  } catch {
    // A failed load, not an empty page: the window then opens the page from its file.
    return Response.error()
  }
}

/** Whether a request comes from a frame that is not the app's own page, such as an artifact's. */
export function isForeignAppRequest(
  details: Pick<OnBeforeRequestListenerDetails, 'url' | 'resourceType' | 'frame'>,
  isOwnPage: (url: string | undefined) => boolean,
): boolean {
  if (!details.url.startsWith(`${APP_SCHEME}:`) || details.resourceType === 'mainFrame') {
    return false
  }
  // A worker's requests name no frame.
  if (!details.frame) return false
  try {
    return details.frame.parent !== null || !isOwnPage(details.frame.url)
  } catch {
    // A frame whose document went away.
    return true
  }
}

/** Serves the scheme on the session, for the app's own page alone. */
export function serveAppPage(
  session: Session,
  root: string,
  isOwnPage: (url: string | undefined) => boolean,
): void {
  session.protocol.handle(APP_SCHEME, (request) => respondAppFile(request, root))
  refuseRequests(session, (details) => isForeignAppRequest(details, isOwnPage))
}
