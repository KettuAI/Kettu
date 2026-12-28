// How the web client's media worker answers a media URL: the range a player asks for, read from
// the page one part at a time, each part a `media.read` of its own over the channel, so a video of
// any size starts and seeks at once and a response the player drops stops reading.

import { parseRange } from '@shared/media'

/** Where the page's media URLs live: `/media/<token>/<file name>`, `?save` to download it. */
export const MEDIA_PATH = '/media/'

/** The most one part asks of the host, sized to fill the encrypted channel's in-flight window. */
export const PART_BYTES = 4 * 1024 * 1024

/**
 * The most one response to a range carries. A player asks again past it, so no response stays
 * open long enough for the browser to stop the worker under it.
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

/** What the worker asks the page: `length` bytes of the file from `offset`; 0 asks what it is. */
export interface PartAsk {
  type: 'kettu-media'
  token: string
  offset: number
  length: number
  /** True when the worker reports streaming download lifecycle via `kettu-media-transfer`. */
  reportsTransfer?: boolean
}

/** Error reported when the source file changes or truncates during a chunked read or download. */
export const FILE_CHANGED_ERROR = 'The file changed on its host during download. Please retry.'

/** Snapshot of a file's observable identity used to verify chunk consistency across reads. */
export interface FileVersion {
  size: number
  mtimeMs?: number
  version?: string
  etag?: string
}

export function normalizeMtimeMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function optionalVersionString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function fileVersionOf(part: {
  size: number
  mtimeMs?: unknown
  version?: unknown
  etag?: unknown
}): FileVersion {
  const mtimeMs = normalizeMtimeMs(part.mtimeMs)
  const version = optionalVersionString(part.version)
  const etag = optionalVersionString(part.etag)
  return {
    size: part.size,
    ...(mtimeMs === undefined ? {} : { mtimeMs }),
    ...(version === undefined ? {} : { version }),
    ...(etag === undefined ? {} : { etag }),
  }
}

/**
 * Returns true when a subsequent chunk's metadata diverges from the transfer baseline.
 * Tolerates legacy hosts that omit `mtimeMs`, `version`, and `etag` across all chunks.
 */
export function hasFileChanged(baseline: FileVersion, current: FileVersion): boolean {
  if (current.size !== baseline.size) return true
  if (baseline.mtimeMs !== undefined && current.mtimeMs !== baseline.mtimeMs) return true
  if (baseline.version !== undefined && current.version !== baseline.version) return true
  if (baseline.etag !== undefined && current.etag !== baseline.etag) return true
  return false
}

/** The page's answer: the bytes and what the file is now, or why there are none. */
export type Part =
  | {
      kind: 'granted'
      name: string
      mimeType: string
      size: number
      mtimeMs?: number
      version?: string
      etag?: string
      offset: number
      length: number
      bytes: ArrayBuffer
    }
  | { kind: 'not_found' | 'failed' | 'cancelled'; error?: string }

/** Streaming download status reported by the media worker back to the owning page. */
export interface MediaTransferUpdate {
  type: 'kettu-media-transfer'
  token: string
  state: 'running' | 'done' | 'error' | 'cancelled'
  bytesDone: number
  bytesTotal: number
  error?: string
}

export type MediaTransferReport = Omit<MediaTransferUpdate, 'type' | 'token'>

/** Asks the page for a part; `signal` gives it up, and the page cancels it on the host. */
export type AskPart = (offset: number, length: number, signal?: AbortSignal) => Promise<Part>

const HEADERS = {
  'Accept-Ranges': 'bytes',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
}

/** The token a media URL's path names, or null when it is none. */
export function mediaToken(pathname: string): string | null {
  if (!pathname.startsWith(MEDIA_PATH)) return null
  const token = pathname.slice(MEDIA_PATH.length).split('/')[0] ?? ''
  return /^[A-Za-z0-9_-]{16,64}$/.test(token) ? token : null
}

function status(code: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: code, headers: { ...HEADERS, ...headers } })
}

/** `attachment` with the name in both forms, for a browser of any age. */
function attachment(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/**
 * Answers a GET or HEAD on a media URL: the whole file, or the one range its `Range` asks for, at
 * most `MAX_RESPONSE_BYTES` of it; `save` hands it to the browser's downloads. `done` settles once
 * the body is read to its end or given up, for the worker to stay up until then.
 */
export async function respondMedia(
  request: Request,
  ask: AskPart,
  save: boolean,
  onTransfer?: (update: MediaTransferReport) => void,
): Promise<{ response: Response; done: Promise<void> }> {
  let transferSettled = false
  const report = (update: MediaTransferReport): void => {
    if (!onTransfer || transferSettled) return
    if (update.state !== 'running') transferSettled = true
    onTransfer(update)
  }
  const failPart = (
    part: Exclude<Part, { kind: 'granted' }>,
    bytesDone: number,
    bytesTotal: number,
  ): void => {
    if (part.kind === 'cancelled') {
      report({ state: 'cancelled', bytesDone, bytesTotal })
      return
    }
    report({
      state: 'error',
      bytesDone,
      bytesTotal,
      error:
        part.error ??
        (part.kind === 'not_found'
          ? 'File not found on host'
          : 'The file is no longer available on its host'),
    })
  }
  const answered = (response: Response) => ({ response, done: Promise.resolve() })
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    report({ state: 'error', bytesDone: 0, bytesTotal: 0, error: 'Unsupported download method' })
    return answered(status(405))
  }
  const header = request.headers.get('range')
  const about = await ask(0, 0, request.signal)
  if (about.kind !== 'granted') {
    if (request.method === 'GET') failPart(about, 0, 0)
    return answered(status(about.kind === 'not_found' ? 404 : 502))
  }
  const initialVersion = fileVersionOf(about)
  let size = about.size
  // The first part says how large the file is now; a file that changed is read again by it.
  for (let tries = 0; tries < 2; tries++) {
    const range = header === null ? null : parseRange(header, size)
    if (range === 'unsatisfiable') {
      if (request.method === 'GET') {
        report({
          state: 'error',
          bytesDone: 0,
          bytesTotal: size,
          error: 'Requested file range is unsatisfiable',
        })
      }
      return answered(status(416, { 'Content-Range': `bytes */${size}` }))
    }
    const start = range?.start ?? 0
    const end = range ? Math.min(range.end, start + MAX_RESPONSE_BYTES - 1) : size - 1
    const headers: Record<string, string> = {
      ...HEADERS,
      'Content-Type': about.mimeType,
      'Content-Length': String(Math.max(0, end - start + 1)),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      ...(save ? { 'Content-Disposition': attachment(about.name) } : {}),
    }
    const code = range ? 206 : 200
    if (request.method === 'HEAD' || size === 0) {
      if (request.method === 'GET' && size === 0) {
        report({ state: 'done', bytesDone: 0, bytesTotal: 0 })
      }
      return answered(new Response(null, { status: code, headers }))
    }
    const first = await ask(start, Math.min(PART_BYTES, end - start + 1), request.signal)
    if (first.kind !== 'granted') {
      failPart(first, start, size)
      return answered(status(first.kind === 'not_found' ? 404 : 502))
    }
    const firstVersion = fileVersionOf(first)
    if (start > 0 && hasFileChanged(initialVersion, firstVersion)) {
      report({
        state: 'error',
        bytesDone: start,
        bytesTotal: size,
        error: FILE_CHANGED_ERROR,
      })
      return answered(status(502))
    }
    if (first.size !== size) {
      size = first.size
      continue
    }
    if (
      first.length === 0 ||
      first.offset !== start ||
      first.bytes.byteLength !== first.length ||
      start + first.length > end + 1
    ) {
      report({
        state: 'error',
        bytesDone: start,
        bytesTotal: size,
        error: FILE_CHANGED_ERROR,
      })
      return answered(status(502))
    }
    const { body, done } = rest(
      ask,
      first.bytes,
      start + first.length,
      end,
      size,
      firstVersion,
      report,
      save,
    )
    return { response: new Response(body, { status: code, headers }), done }
  }
  report({
    state: 'error',
    bytesDone: 0,
    bytesTotal: size,
    error: FILE_CHANGED_ERROR,
  })
  return answered(status(502))
}

/** The range after its first part, pipelining one part ahead during full-file saves. */
function rest(
  ask: AskPart,
  first: ArrayBuffer,
  from: number,
  end: number,
  totalSize: number,
  baseline: FileVersion,
  report: (update: MediaTransferReport) => void,
  prefetch = false,
): { body: ReadableStream<Uint8Array>; done: Promise<void> } {
  let next = from
  let scheduled = from
  const inflight: Array<{
    offset: number
    length: number
    controller: AbortController
    promise: Promise<Part>
  }> = []
  let finish = () => {}
  const done = new Promise<void>((resolve) => (finish = resolve))
  const abortInflight = (): void => {
    for (const item of inflight.splice(0)) {
      item.controller.abort()
      void item.promise.catch(() => {})
    }
  }
  const fill = (depth: number): void => {
    while (inflight.length < depth && scheduled <= end) {
      const offset = scheduled
      const length = Math.min(PART_BYTES, end - offset + 1)
      scheduled += length
      const controller = new AbortController()
      const promise = ask(offset, length, controller.signal)
      promise.catch(() => {})
      inflight.push({ offset, length, controller, promise })
    }
  }
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new Uint8Array(first))
      const bytesDone = Math.min(totalSize, next)
      if (next > end) {
        controller.close()
        finish()
        report({
          state: next >= totalSize ? 'done' : 'running',
          bytesDone,
          bytesTotal: totalSize,
        })
      } else {
        report({ state: 'running', bytesDone, bytesTotal: totalSize })
      }
    },
    pull: async (controller) => {
      fill(prefetch ? 2 : 1)
      const active = inflight.shift()
      if (!active) return
      const part = await active.promise
      if (part.kind === 'cancelled') {
        if (active.controller.signal.aborted) return
        abortInflight()
        finish()
        report({
          state: 'cancelled',
          bytesDone: Math.min(totalSize, next),
          bytesTotal: totalSize,
        })
        controller.error(new Error('Transfer cancelled'))
        return
      }
      const changed =
        part.kind === 'granted' &&
        (part.length === 0 ||
          part.offset !== next ||
          part.bytes.byteLength !== part.length ||
          hasFileChanged(baseline, fileVersionOf(part)) ||
          next + part.length > end + 1)
      if (part.kind !== 'granted' || changed) {
        const message =
          part.kind === 'granted'
            ? FILE_CHANGED_ERROR
            : (part.error ??
              (part.kind === 'not_found'
                ? 'File not found on host'
                : 'The file is no longer available on its host'))
        abortInflight()
        finish()
        report({
          state: 'error',
          bytesDone: Math.min(totalSize, next),
          bytesTotal: totalSize,
          error: message,
        })
        controller.error(new Error(message))
        return
      }
      if (part.length < active.length && next + part.length <= end) {
        abortInflight()
        scheduled = next + part.length
      }
      controller.enqueue(new Uint8Array(part.bytes))
      next += part.length
      const bytesDone = Math.min(totalSize, next)
      if (next > end) {
        abortInflight()
        controller.close()
        finish()
        report({
          state: next >= totalSize ? 'done' : 'running',
          bytesDone,
          bytesTotal: totalSize,
        })
      } else {
        if (prefetch) fill(2)
        report({ state: 'running', bytesDone, bytesTotal: totalSize })
      }
    },
    cancel: () => {
      abortInflight()
      finish()
      report({
        state: 'cancelled',
        bytesDone: Math.min(totalSize, next),
        bytesTotal: totalSize,
      })
    },
  })
  return { body, done }
}
