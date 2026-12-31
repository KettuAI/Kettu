// Gets the pictures of a reply that lie on the web, and keeps them with the session. The page
// itself loads nothing remote: a site is asked only for a picture the user clicked, or whose site
// the user set to always load, and only once. The same bounds as for link previews hold: public
// hosts at the default ports, checked again at every redirect, no cookies and no referrer. The
// kept files lie in the session's own folder, so they go when the session is deleted.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AttachmentBytes } from '@shared/agent-host'
import {
  REMOTE_IMAGE_BYTES,
  REMOTE_IMAGE_TIMEOUT_MS,
  type RemoteImageAsk,
  type RemoteImageFailure,
  type RemoteImageResult,
} from '@shared/remote-images'
import { toArrayBuffer } from './attachments'
import { invalidParams } from './errors'
import { sessionAttachmentsDir } from './file-access/copy'
import { imageType, pixelSize } from './media'
import { ResponseTooLarge } from './plugin-runtime/http-open'
import type { BinaryHttpTransport } from './plugin-runtime/network'
import { isTimeoutError } from './plugin-runtime/public-address'
import { isPreviewableWebUrl } from './web-preview'

const FOLDER = 'web-images'
const MAX_REDIRECTS = 3
const MAX_CONCURRENT = 4
/** Beyond this a small file can still take gigabytes of memory to draw. */
const MAX_PIXELS = 100_000_000
/** Enough for any signature, and for a JPEG's frame header behind its metadata. */
const HEAD_BYTES = 64 * 1024
const REDIRECTS = new Set([301, 302, 303, 307, 308])

export interface RemoteImagesDeps {
  /** GET to public addresses only, through the user's proxy. */
  transport: BinaryHttpTransport
  userDataPath: string
  hasSession: (sessionId: string) => boolean
  timeoutMs?: number
}

interface Loading {
  result: Promise<RemoteImageResult>
  abort: AbortController
}

class Failure extends Error {
  constructor(
    readonly reason: RemoteImageFailure,
    readonly status?: number,
  ) {
    super(reason)
  }
}

class Untrusted extends Error {
  constructor(readonly site: string) {
    super(site)
  }
}

/** The name of a kept picture. Of the session too, since another may hold a later version. */
function nameOf(sessionId: string, url: string): string {
  const address = URL.parse(url)
  if (address) address.hash = ''
  return createHash('sha256')
    .update(`${sessionId}\n${address?.href ?? url}`)
    .digest('hex')
}

function describe(hash: string, head: Buffer, bytes: number): RemoteImageResult | null {
  const mimeType = imageType(head)
  if (!mimeType) return null
  const size = pixelSize(mimeType, head)
  return {
    state: 'saved',
    hash,
    mimeType,
    bytes,
    width: size?.width ?? null,
    height: size?.height ?? null,
  }
}

export class RemoteImages {
  private readonly loading = new Map<string, Loading>()
  private readonly waiting: (() => void)[] = []
  private active = 0

  constructor(private readonly deps: RemoteImagesDeps) {}

  async load(sessionId: string, url: string, ask: RemoteImageAsk): Promise<RemoteImageResult> {
    if (!this.deps.hasSession(sessionId)) return { state: 'unloaded' }
    const hash = nameOf(sessionId, url)
    const kept = await this.kept(sessionId, hash)
    if (kept) return kept
    const address = isPreviewableWebUrl(url)
    if (ask.how === 'saved') return { state: 'unloaded' }
    if (!address) return { state: 'failed', reason: 'refused' }
    const sites = ask.how === 'trusted' ? new Set(ask.sites) : null
    if (sites && !sites.has(address.hostname)) return { state: 'unloaded' }

    // A click goes further than a trusted site may, so the two do not share a request.
    const key = `${ask.how} ${hash}`
    const running = this.loading.get(key)
    if (running) return running.result
    const abort = new AbortController()
    const result = this.limited(() => this.get(sessionId, hash, address, sites, abort.signal))
      .catch((error: unknown) => this.outcomeOf(error, abort.signal))
      .finally(() => this.loading.delete(key))
    this.loading.set(key, { result, abort })
    return result
  }

  cancel(sessionId: string, url: string): void {
    const hash = nameOf(sessionId, url)
    for (const how of ['click', 'trusted']) this.loading.get(`${how} ${hash}`)?.abort.abort()
  }

  /** The bytes of a kept picture; null when there is none by this name. */
  async read(sessionId: string, hash: string): Promise<AttachmentBytes | null> {
    if (!this.deps.hasSession(sessionId)) return null
    const data = await readFile(this.fileOf(sessionId, hash)).catch(() => null)
    const mimeType = data && imageType(data)
    return mimeType ? { mimeType, bytes: toArrayBuffer(data) } : null
  }

  private fileOf(sessionId: string, hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
    return path.join(sessionAttachmentsDir(this.deps.userDataPath, sessionId), FOLDER, hash)
  }

  private async kept(sessionId: string, hash: string): Promise<RemoteImageResult | null> {
    const file = await open(this.fileOf(sessionId, hash), 'r').catch(() => null)
    if (!file) return null
    try {
      const { size } = await file.stat()
      const head = Buffer.alloc(Math.min(size, HEAD_BYTES))
      await file.read(head, 0, head.length, 0)
      return describe(hash, head, size)
    } finally {
      await file.close()
    }
  }

  private async get(
    sessionId: string,
    hash: string,
    first: URL,
    sites: ReadonlySet<string> | null,
    cancelled: AbortSignal,
  ): Promise<RemoteImageResult> {
    cancelled.throwIfAborted()
    const timeout = AbortSignal.timeout(this.deps.timeoutMs ?? REMOTE_IMAGE_TIMEOUT_MS)
    const data = await this.fetch(first, sites, AbortSignal.any([cancelled, timeout]))
    const found = describe(hash, data, data.length)
    if (found?.state !== 'saved') throw new Failure('unsupported')
    if ((found.width ?? 0) * (found.height ?? 0) > MAX_PIXELS) throw new Failure('too_large')
    cancelled.throwIfAborted()
    await this.keep(sessionId, hash, data)
    return found
  }

  private async fetch(
    first: URL,
    sites: ReadonlySet<string> | null,
    signal: AbortSignal,
  ): Promise<Buffer> {
    let url = first
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const answer = await this.deps.transport({
        url,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; Kettu/1.0; +https://kettu.sh)',
          accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.5',
          'accept-encoding': 'identity',
        },
        maxBytes: REMOTE_IMAGE_BYTES,
        signal,
      })
      const { location } = answer.headers
      if (REDIRECTS.has(answer.status) && location) {
        const next = URL.parse(location, url.href)
        const checked = next && isPreviewableWebUrl(next.href)
        if (!checked || (url.protocol === 'https:' && checked.protocol !== 'https:')) {
          throw new Failure('refused')
        }
        if (sites && !sites.has(checked.hostname)) throw new Untrusted(checked.hostname)
        url = checked
        continue
      }
      if (answer.status < 200 || answer.status >= 300) throw new Failure('status', answer.status)
      const encoding = answer.headers['content-encoding']?.toLowerCase()
      if (encoding && encoding !== 'identity') throw new Failure('unsupported')
      return answer.body
    }
    throw new Failure('refused')
  }

  /** Whole or not at all, so one cut off by a quit is not shown in part. */
  private async keep(sessionId: string, hash: string, data: Buffer): Promise<void> {
    const file = this.fileOf(sessionId, hash)
    const part = `${file}.${randomBytes(6).toString('hex')}.part`
    try {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(part, data, { mode: 0o600 })
      await rename(part, file)
    } catch {
      await rm(part, { force: true }).catch(() => {})
      throw new Failure('storage')
    }
    // Deleted meanwhile, and its folder with it, which this just made again.
    if (!this.deps.hasSession(sessionId)) {
      await rm(path.dirname(file), { recursive: true, force: true }).catch(() => {})
    }
  }

  private outcomeOf(error: unknown, cancelled: AbortSignal): RemoteImageResult {
    if (cancelled.aborted) return { state: 'unloaded' }
    if (error instanceof Untrusted) return { state: 'redirected', site: error.site }
    if (error instanceof Failure) {
      const { reason, status } = error
      return { state: 'failed', reason, ...(status === undefined ? {} : { status }) }
    }
    if (error instanceof ResponseTooLarge) return { state: 'failed', reason: 'too_large' }
    if (isTimeoutError(error)) return { state: 'failed', reason: 'timeout' }
    const cause = error instanceof Error ? (error.cause ?? error) : error
    if (isTimeoutError(cause)) return { state: 'failed', reason: 'timeout' }
    const refused = (cause as NodeJS.ErrnoException | null)?.code === 'EACCES'
    return { state: 'failed', reason: refused ? 'refused' : 'unreachable' }
  }

  private async limited<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_CONCURRENT) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.active++
    }
    try {
      return await task()
    } finally {
      // The place goes to the next one straight away, so none slips in between.
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}
