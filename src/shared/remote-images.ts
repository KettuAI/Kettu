// The pictures of a reply that lie on the web. The host gets one only when the user asks for it,
// or when the user chose to always load those of its site, and keeps it with the session.

import type { MediaImageType } from './media'
import { classifyHost } from './network-host'

export const REMOTE_IMAGE_BYTES = 20 * 1024 * 1024
export const REMOTE_IMAGE_TIMEOUT_MS = 15_000

/** The most sites whose pictures may load by themselves. */
export const MAX_IMAGE_SITES = 500

/**
 * How far the host may go for a picture: `saved` only looks for the kept copy, `trusted` asks the
 * sites of the list and stops at any other, `click` is the user's own click on this picture.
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

/**
 * The address of a picture the host may ask for, or null: http(s) at the default port, by the name
 * of a public host. SVG is left out by its name, since the host refuses it.
 */
export function remoteImageUrl(src: unknown): URL | null {
  if (typeof src !== 'string' || src.length > 2048) return null
  const url = URL.parse(src)
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  if (url.username !== '' || url.password !== '' || url.port !== '') return null
  const host = classifyHost(url.hostname)
  if (host.kind !== 'hostname') return null
  if (/\.svgz?$/i.test(url.pathname)) return null
  return url
}

// Storage where the name of the bucket is in the path, so anyone can put files under the same host
// and read who asked for them.
const SHARED_STORAGE = [
  /^s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com(?:\.cn)?$/,
  /^s3(?:\.[a-z0-9-]+)?\.(?:wasabisys|backblazeb2)\.com$/,
  /^f\d+\.backblazeb2\.com$/,
  /^[a-z]{3}\d\.digitaloceanspaces\.com$/,
  /^(?:storage|commondatastorage|firebasestorage)\.googleapis\.com$/,
  /^storage\.cloud\.google\.com$/,
]

// Services that get any address a link names, so trusting one would trust every site.
const PASSES_ON =
  /^(?:i[0-3]\.wp\.com|wsrv\.nl|images\.weserv\.nl|res\.cloudinary\.com|external-content\.duckduckgo\.com|web\.archive\.org|cdn\.statically\.io|slack-imgs\.com)$/

/** Whether the pictures of a host may be set to always load. */
export function mayTrustImageSite(host: string): boolean {
  return (
    isImageSite(host) &&
    !PASSES_ON.test(host) &&
    !SHARED_STORAGE.some((shared) => shared.test(host))
  )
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
