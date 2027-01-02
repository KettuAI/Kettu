// The pictures of a reply that lie on the web. The host gets them and keeps them with the session;
// the client asks for one by itself unless its address seems to carry something (`addressRisk`).

import type { MediaImageType } from './media'
import { classifyHost } from './network-host'

export const REMOTE_IMAGE_BYTES = 20 * 1024 * 1024
export const REMOTE_IMAGE_TIMEOUT_MS = 15_000

/** The most sites the user's list of trusted ones holds. */
export const MAX_IMAGE_SITES = 500

/**
 * The most pictures of one reply that load by themselves. Many of them can spell a text with what
 * is asked for, one character each, which no single address shows.
 */
export const MAX_IMAGES_PER_REPLY = 20

/**
 * How far the host may go for a picture: `saved` only looks for the kept copy, and `click` gets
 * it. `trusted` asks the sites of the list and stops at any other, as clients up to 0.2.4 do.
 */
export type RemoteImageAsk =
  { how: 'saved' } | { how: 'trusted'; sites: string[] } | { how: 'click' }

/** Why a picture did not come. */
export type RemoteImageFailure =
  /** The site answered with an error, `status`. */
  | 'status'
  | 'timeout'
  | 'too_large'
  /** What came is no picture Kettu shows. */
  | 'unsupported'
  | 'unreachable'
  /** The address, or one it leads to, is not on the public web. */
  | 'refused'
  /** It came, but could not be written to the disk. */
  | 'storage'

export type RemoteImageResult =
  | {
      state: 'saved'
      /** Names the kept copy for `sessions.blob`. */
      hash: string
      mimeType: MediaImageType
      bytes: number
      /** Null for a format whose header does not tell. */
      width: number | null
      height: number | null
    }
  /** No kept copy, and nothing more was asked for; or the user cancelled. */
  | { state: 'unloaded' }
  /** The address leads on to `site`, which is not trusted, and was not asked. */
  | { state: 'redirected'; site: string }
  | { state: 'failed'; reason: RemoteImageFailure; status?: number }

function publicWebUrl(address: string): URL | null {
  if (address.length > 2048) return null
  const url = URL.parse(address)
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  if (url.username !== '' || url.password !== '' || url.port !== '') return null
  return classifyHost(url.hostname).kind === 'hostname' ? url : null
}

/** Whether the host may ask for an address: http(s) at the default port, by a host's name. */
export const isPublicWebUrl = (address: string): boolean => publicWebUrl(address) !== null

/**
 * The address of a picture the host may ask for, or null. SVG is left out by its name, since the
 * host refuses it.
 */
export function remoteImageUrl(src: unknown): URL | null {
  const url = typeof src === 'string' ? publicWebUrl(src) : null
  return url === null || /\.svgz?$/i.test(url.pathname) ? null : url
}

const LABELS = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/

/** Whether a value is a host as the URL parser writes it. */
export function isImageSite(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 253 && LABELS.test(value)
}

/** What is wrong with a stored list of trusted sites; null when it is fine. */
export function imageSitesProblem(value: unknown, path: string): string | null {
  if (!Array.isArray(value)) return `"${path}" must be a list`
  if (value.length > MAX_IMAGE_SITES) return `"${path}" may hold at most ${MAX_IMAGE_SITES} sites`
  return value.every(isImageSite) ? null : `"${path}" names a site that is not a host`
}
