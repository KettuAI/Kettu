// Media in the web client. Where a window asks main's media scheme for a grant, the page asks the
// host what the file is with an empty `media.read` and shows it from a URL of its own. Where the
// browser gives the page a service worker, the worker answers that URL with the ranges a player
// asks for, each part read here over the channel. Elsewhere, as over plain http, the page reads a
// file whole into a blob, and offers a larger one than it can hold for saving instead.

import type { BotWorkspaceFileContent, DeviceBotWorkspaceFileContent } from '@shared/bots'
import type { DeviceFileContent, FileContent } from '@shared/files'
import type { MediaGrant, MediaOpenResult } from '@shared/media'
import {
  MAX_MEDIA_STREAMS,
  type FileArchiveParams,
  type FileArchiveResult,
  type FileReadParams,
  type FileReadResult,
  type MediaReadParams,
  type MediaReadResult,
} from '@shared/remote/streams'
import { formatPortErrorMessage } from '@shared/port-rpc'
import type { RemoteTransferItem } from '@shared/remote/transfers'
import type { HostLink } from '@shared/remote/link'
import { blobOf, holdBlob, releaseBlob } from '@renderer/lib/media-blobs'
import {
  FILE_CHANGED_ERROR,
  fileVersionOf,
  hasFileChanged,
  MEDIA_PATH,
  mediaToken,
  normalizeMtimeMs,
  PART_BYTES,
  type FileVersion,
  type MediaTransferUpdate,
  type Part,
  type PartAsk,
} from './media-ranges'

/** Blob URLs kept alive; older ones are revoked, and a view that still shows one asks again. */
const MAX_URLS = 40
/** Total bytes kept across in-memory fallback Blob URLs when the media service worker is absent. */
const MAX_BLOB_CACHE_BYTES = 64 * 1024 * 1024

/** Files the page answers its media URLs for; the oldest are forgotten. */
const MAX_FILES = 1_000

/** Larger media is not read into the page, which would hold it all; nor is a larger picture shown. */
export const MAX_MEDIA_BYTES = 128 * 1024 * 1024

/** How long the worker has to take the page before media is read whole instead. */
const WORKER_WAIT_MS = 3_000

/** How long a save's frame stays; the download goes on without it once it has begun. */
const SAVE_FRAME_MS = 60_000

/** How long a SW-backed save waits for the service worker to start fetching before timing out. */
const SAVE_START_TIMEOUT_MS = 30_000

/** Concurrent in-flight range chunk requests per plain-HTTP web file download (well below MAX_FILE_STREAMS). */
export const FILE_READ_PIPELINE = 3

/**
 * Concurrency cap on `media.read` RPCs per web `HostLink`, kept below `MAX_MEDIA_STREAMS`
 * so multi-image views and viewer probes queue cleanly instead of triggering host `busy` errors.
 */
export const MAX_CONCURRENT_MEDIA_READS = Math.max(1, MAX_MEDIA_STREAMS - 4)

interface MediaReadQueueState {
  active: number
  queue: Array<{ probe: boolean; wake: () => void }>
}

const mediaReadQueues = new WeakMap<HostLink, MediaReadQueueState>()

function mediaReadQueueOf(link: HostLink): MediaReadQueueState {
  let state = mediaReadQueues.get(link)
  if (!state) {
    state = { active: 0, queue: [] }
    mediaReadQueues.set(link, state)
  }
  return state
}

async function requestMediaRead(
  link: HostLink,
  params: MediaReadParams,
  signal?: AbortSignal,
): Promise<ReadResult> {
  if (signal?.aborted) throw new DOMException('The media read was aborted', 'AbortError')
  const state = mediaReadQueueOf(link)
  if (state.active < MAX_CONCURRENT_MEDIA_READS) {
    state.active++
  } else {
    await new Promise<void>((resolve, reject) => {
      const entry = {
        probe: params.length === 0,
        wake: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      const onAbort = () => {
        const index = state.queue.indexOf(entry)
        if (index >= 0) state.queue.splice(index, 1)
        reject(new DOMException('The media read was aborted', 'AbortError'))
      }
      if (entry.probe) {
        let at = state.queue.length
        for (let i = 0; i < state.queue.length; i++) {
          if (!state.queue[i]!.probe) {
            at = i
            break
          }
        }
        state.queue.splice(at, 0, entry)
      } else {
        state.queue.push(entry)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  try {
    if (signal?.aborted) throw new DOMException('The media read was aborted', 'AbortError')
    return (await (signal
      ? link.request('media.read', params, signal)
      : link.request('media.read', params))) as ReadResult
  } finally {
    const next = state.queue.shift()
    if (next) {
      next.wake()
    } else {
      state.active = Math.max(0, state.active - 1)
    }
  }
}

const urls = new Map<string, number>()
let totalBlobBytes = 0

interface CachedBlob {
  url: string
  version: string
  mimeType: string
  size: number
}

const blobsByFile = new Map<string, CachedBlob>()

const linkKeys = new WeakMap<HostLink, number>()
let nextLinkKey = 1

/** Tells the files of one host from another's, which may lie at the same path. */
function linkKey(link: HostLink): number {
  let key = linkKeys.get(link)
  if (key === undefined) linkKeys.set(link, (key = nextLinkKey++))
  return key
}

type ReadResult =
  | (Omit<Extract<MediaReadResult, { kind: 'granted' }>, 'bytes'> & { bytes: ArrayBuffer })
  | Exclude<MediaReadResult, { kind: 'granted' }>

type FileBytesResult =
  | (Omit<Extract<FileReadResult, { kind: 'granted' }>, 'bytes'> & { bytes: ArrayBuffer })
  | Exclude<FileReadResult, { kind: 'granted' }>

type ArchiveBytesResult =
  | (Omit<Extract<FileArchiveResult, { kind: 'granted' }>, 'bytes'> & { bytes: ArrayBuffer })
  | Exclude<FileArchiveResult, { kind: 'granted' }>

type VersionedMeta = { mtimeMs?: unknown; version?: unknown; etag?: unknown }

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Tracks a service-worker-backed remote file download until it completes, fails, or cancels. */
interface WebDownloadTransfer {
  isSettled(): boolean
  markStarted(): void
  trackRead(abort: () => void): () => void
  checkPart(offset: number, length: number, part: Part): Part
  onPartResult(
    offset: number,
    length: number,
    part: Part,
    reportsTransfer: boolean,
    prevSize: number,
  ): void
  onWorkerUpdate(update: MediaTransferUpdate): void
  cancel(): void
}

/** A file a media URL of the page names: where it is on the host, and what it was when granted. */
interface Known {
  /** The connection to the host that has the file. */
  link: HostLink
  kind?: 'media' | 'file'
  params: MediaReadParams
  fileParams?: FileReadParams
  name: string
  mimeType: string
  size: number
  mtimeMs?: number
  version?: string
  etag?: string
  transfer?: WebDownloadTransfer
}

const files = new Map<string, Known>()
let worker: Promise<boolean> = Promise.resolve(false)

function keep(url: string, size: number): void {
  const existing = urls.get(url)
  if (existing !== undefined) {
    totalBlobBytes -= existing
    urls.delete(url)
  }
  urls.set(url, size)
  totalBlobBytes += size
  while ((urls.size > MAX_URLS || totalBlobBytes > MAX_BLOB_CACHE_BYTES) && urls.size > 1) {
    const oldest = urls.keys().next().value
    if (oldest === undefined || oldest === url) break
    const oldestSize = urls.get(oldest) ?? 0
    urls.delete(oldest)
    totalBlobBytes -= oldestSize
    URL.revokeObjectURL(oldest)
    releaseBlob(oldest)
    for (const [key, entry] of blobsByFile) {
      if (entry.url === oldest) blobsByFile.delete(key)
    }
  }
}

function remember(known: Known): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  const token = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
  files.set(token, known)
  for (const [old, entry] of files) {
    if (files.size <= MAX_FILES) break
    if (entry.transfer && !entry.transfer.isSettled()) continue
    files.delete(old)
  }
  return token
}

/** The file one of the page's media URLs names, or null for any other URL. */
function knownOf(url: string): Known | null {
  const parsed = URL.parse(url, location.href)
  if (parsed?.origin !== location.origin) return null
  const token = mediaToken(parsed.pathname)
  return token ? (files.get(token) ?? null) : null
}

/** A part of a file the page knows, read from the host; `signal` cancels it there. */
async function readPart(
  known: Known,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Part> {
  const { link } = known
  if (signal?.aborted) return { kind: 'cancelled' }
  if (length === 0) {
    const { name, mimeType, size, mtimeMs, version, etag } = known
    return {
      kind: 'granted',
      name,
      mimeType,
      size,
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
      ...(version === undefined ? {} : { version }),
      ...(etag === undefined ? {} : { etag }),
      offset,
      length: 0,
      bytes: new ArrayBuffer(0),
    }
  }
  try {
    if (known.kind === 'file' && known.fileParams) {
      const read = (await link.request(
        'file.read',
        { ...known.fileParams, offset, length },
        signal,
      )) as FileBytesResult
      if (signal?.aborted) return { kind: 'cancelled' }
      if (read.kind === 'not_found') return { kind: 'not_found', error: 'File not found on host' }
      if (read.kind === 'forbidden') return { kind: 'failed', error: 'Permission denied' }
      if (read.kind !== 'granted') {
        return { kind: 'failed', error: 'The file is no longer available on its host' }
      }
      if (read.bytes.byteLength !== read.length) {
        return { kind: 'failed', error: 'Incomplete file chunk received from host' }
      }
      const meta = read as VersionedMeta
      const mtimeMs = normalizeMtimeMs(meta.mtimeMs)
      const version = optionalString(meta.version)
      const etag = optionalString(meta.etag)
      if (offset === 0) {
        known.size = read.size
        known.mtimeMs = mtimeMs
        known.version = version
        known.etag = etag
      }
      return {
        kind: 'granted',
        name: known.name,
        mimeType: known.mimeType,
        size: read.size,
        ...(mtimeMs === undefined ? {} : { mtimeMs }),
        ...(version === undefined ? {} : { version }),
        ...(etag === undefined ? {} : { etag }),
        offset: read.offset,
        length: read.length,
        bytes: read.bytes,
      }
    }
    const read = await requestMediaRead(link, { ...known.params, offset, length }, signal)
    if (signal?.aborted) return { kind: 'cancelled' }
    if (read.kind === 'not_found') return { kind: 'not_found', error: 'File not found on host' }
    if (read.kind === 'forbidden') return { kind: 'failed', error: 'Permission denied' }
    if (read.kind !== 'granted') {
      return { kind: 'failed', error: 'The file is no longer available on its host' }
    }
    if (read.bytes.byteLength !== read.length) {
      return { kind: 'failed', error: 'Incomplete file chunk received from host' }
    }
    const meta = read.media as VersionedMeta
    const mtimeMs = normalizeMtimeMs(meta.mtimeMs)
    const version = optionalString(meta.version)
    const etag = optionalString(meta.etag)
    if (offset === 0) {
      known.size = read.media.size
      known.mtimeMs = mtimeMs
      known.version = version
      known.etag = etag
    }
    return {
      kind: 'granted',
      name: known.name,
      mimeType: known.mimeType,
      size: read.media.size,
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
      ...(version === undefined ? {} : { version }),
      ...(etag === undefined ? {} : { etag }),
      offset: read.offset,
      length: read.length,
      bytes: read.bytes,
    }
  } catch (error) {
    if (signal?.aborted) return { kind: 'cancelled' }
    return { kind: 'failed', error: formatPortErrorMessage(error) }
  }
}

/**
 * Starts the media worker where the browser has service workers, and answers its parts. Media
 * waits for it at most a moment, then is read whole as where there is none.
 */
export function startMediaWorker(script: string): void {
  const container = window.isSecureContext ? navigator.serviceWorker : undefined
  if (!container) return
  container.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as Partial<PartAsk | MediaTransferUpdate> | null
    if (data?.type === 'kettu-media-transfer') {
      if (
        typeof data.token !== 'string' ||
        (data.state !== 'running' &&
          data.state !== 'done' &&
          data.state !== 'error' &&
          data.state !== 'cancelled') ||
        !isCount(data.bytesDone) ||
        !isCount(data.bytesTotal)
      ) {
        return
      }
      files.get(data.token)?.transfer?.onWorkerUpdate({
        type: 'kettu-media-transfer',
        token: data.token,
        state: data.state,
        bytesDone: data.bytesDone,
        bytesTotal: data.bytesTotal,
        ...(typeof data.error === 'string' ? { error: data.error } : {}),
      })
      return
    }
    const ask = data as Partial<PartAsk> | null
    const port = event.ports[0]
    if (ask?.type !== 'kettu-media' || !port || typeof ask.token !== 'string') return
    const known = files.get(ask.token)
    const { offset, length } = ask
    if (!known || !isCount(offset) || !isCount(length)) {
      port.postMessage({ kind: 'not_found' } satisfies Part)
      port.close()
      return
    }
    const transfer = known.transfer
    transfer?.markStarted()
    const cancel = new AbortController()
    let cancelledByWorker = false
    port.onmessage = () => {
      cancelledByWorker = true
      cancel.abort()
    }
    const untrack = transfer?.trackRead(() => cancel.abort())
    const prevSize = known.size
    const reportsTransfer = ask.reportsTransfer === true
    void readPart(known, offset, length, cancel.signal).then((part) => {
      untrack?.()
      if (part.kind === 'cancelled') {
        if (!cancelledByWorker) {
          port.postMessage(part)
        }
        port.close()
        if (cancelledByWorker && !reportsTransfer) {
          transfer?.onPartResult(offset, length, part, false, prevSize)
        }
        return
      }
      const checked = transfer ? transfer.checkPart(offset, length, part) : part
      try {
        transfer?.onPartResult(offset, length, checked, reportsTransfer, prevSize)
      } finally {
        port.postMessage(checked, checked.kind === 'granted' ? [checked.bytes] : [])
        port.close()
      }
    })
  })
  container.startMessages()
  worker = (async () => {
    try {
      await container.register(script, { scope: '/' })
    } catch (error) {
      console.warn('Media is read whole: the media worker did not start', error)
      return false
    }
    if (container.controller) return true
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), WORKER_WAIT_MS)
      container.addEventListener(
        'controllerchange',
        () => {
          clearTimeout(timer)
          resolve(true)
        },
        { once: true },
      )
    })
  })()
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** A grant as a window's would be, for a file on the host. */
async function grant(link: HostLink, params: MediaReadParams): Promise<MediaOpenResult> {
  const about = await requestMediaRead(link, { ...params, length: 0 })
  if (about.kind !== 'granted') return about
  const { media } = about
  const mediaMeta = media as VersionedMeta
  const mtimeMs = normalizeMtimeMs(mediaMeta.mtimeMs)
  const version = optionalString(mediaMeta.version)
  const etag = optionalString(mediaMeta.etag)
  const token = remember({
    link,
    params,
    name: media.name,
    mimeType: media.mimeType,
    size: media.size,
    ...(mtimeMs === undefined ? {} : { mtimeMs }),
    ...(version === undefined ? {} : { version }),
    ...(etag === undefined ? {} : { etag }),
  })
  const versionStamp = Math.trunc(media.mtimeMs ?? media.size)
  const shown: MediaGrant = {
    url: `${MEDIA_PATH}${token}/${encodeURIComponent(media.name)}?v=${versionStamp}`,
    kind: media.kind,
    mimeType: media.mimeType,
    size: media.size,
    ...(media.mtimeMs === undefined ? {} : { mtimeMs: media.mtimeMs }),
    ...(media.version === undefined ? {} : { version: media.version }),
    ...(media.width === undefined ? {} : { width: media.width }),
    ...(media.height === undefined ? {} : { height: media.height }),
  }
  const streamed = await worker
  // The worker plays any clip by ranges; a picture still decodes whole.
  const tooLarge = media.size > MAX_MEDIA_BYTES && (!streamed || media.kind === 'image')
  if (tooLarge) return { kind: 'granted', grant: { ...shown, tooLarge: true } }
  if (streamed) return { kind: 'granted', grant: shown }
  // Without a service worker, reuse a still-held Blob URL when the file's version is unchanged
  // so revalidation avoids re-downloading the whole file.
  const blobKey = `${linkKey(link)}\0${params.sessionId ?? ''}\0${params.grantSessionId ?? ''}\0${params.projectPath}\0${params.path}`
  const cachedBlob = blobsByFile.get(blobKey)
  if (
    cachedBlob &&
    blobOf(cachedBlob.url) &&
    media.version !== undefined &&
    cachedBlob.version === media.version &&
    cachedBlob.mimeType === media.mimeType &&
    cachedBlob.size === media.size
  ) {
    keep(cachedBlob.url, cachedBlob.size)
    return { kind: 'granted', grant: { ...shown, url: cachedBlob.url } }
  }
  const read = await requestMediaRead(link, params)
  if (read.kind !== 'granted') return read
  if (read.media.size > MAX_MEDIA_BYTES) {
    return { kind: 'granted', grant: { ...shown, size: read.media.size, tooLarge: true } }
  }
  const blob = new Blob([read.bytes], { type: read.media.mimeType })
  const url = URL.createObjectURL(blob)
  keep(url, blob.size)
  holdBlob(url, blob)
  if (read.media.version !== undefined) {
    blobsByFile.set(blobKey, {
      url,
      version: read.media.version,
      mimeType: read.media.mimeType,
      size: read.media.size,
    })
  } else {
    blobsByFile.delete(blobKey)
  }
  return {
    kind: 'granted',
    grant: {
      ...shown,
      url,
      size: read.media.size,
      ...(read.media.mtimeMs === undefined ? {} : { mtimeMs: read.media.mtimeMs }),
      ...(read.media.version === undefined ? {} : { version: read.media.version }),
    },
  }
}

/**
 * The requests a window answers with main's media scheme, answered over the channel instead; null
 * for every other request, which goes to the host as it is.
 */
export function mediaRequest(
  link: HostLink,
  method: string,
  params: unknown,
): Promise<unknown> | null {
  if (method === 'media.open') return grant(link, params as MediaReadParams)
  if (method === 'bots.workspaceRead') {
    return link.request(method, params).then(async (result) => {
      if (typeof result !== 'object' || result === null) return result
      const content = result as DeviceBotWorkspaceFileContent
      if (!content.mediaFile || !content.workspacePath) return content
      const rest: BotWorkspaceFileContent = {
        path: content.path,
        content: content.content,
        truncated: content.truncated,
        size: content.size,
        binary: content.binary,
        workspacePath: content.workspacePath,
      }
      const opened = await grant(link, { projectPath: content.workspacePath, path: content.path })
      if (opened.kind !== 'granted') return rest
      return { ...rest, media: opened.grant } satisfies BotWorkspaceFileContent
    })
  }
  if (method !== 'files.read') return null
  const { projectPath, sessionId } = params as { projectPath: string; sessionId?: string }
  return link.request(method, params).then(async (result) => {
    const content = result as DeviceFileContent
    if (content.kind !== 'media') return content
    const opened = await grant(link, {
      projectPath,
      path: content.path,
      ...(sessionId ? { grantSessionId: sessionId } : {}),
    })
    if (opened.kind !== 'granted') {
      return { kind: 'binary', path: content.path, size: content.media.size } satisfies FileContent
    }
    return { kind: 'media', path: content.path, grant: opened.grant } satisfies FileContent
  })
}

/** Hands the browser a file to save. */
export function downloadFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** What saving a file the page reads itself shows while it goes. */
export interface SaveProgress {
  /** `done` of `size` bytes so far. */
  update(done: number, size: number): void
  close(): void
}

interface QueuedChunk {
  offset: number
  length: number
  controller: AbortController
  promise: Promise<Part>
}

/**
 * Reads a file in ordered `PART_BYTES` chunks while pipelining up to `FILE_READ_PIPELINE`
 * concurrent range requests so high-RTT links do not stall between chunks.
 */
async function readPipelinedFile(options: {
  known: Known
  initialSize: number
  signal: AbortSignal
  onChunk: (part: Extract<Part, { kind: 'granted' }>, offset: number, total: number) => void
}): Promise<{ cancelled: boolean; offset: number; total: number }> {
  const { known, signal, onChunk } = options
  let offset = 0
  let total = options.initialSize
  let baseline: FileVersion | null = null
  let scheduledOffset = 0
  const queue: QueuedChunk[] = []

  const abortQueued = (): void => {
    for (const item of queue.splice(0)) {
      item.controller.abort()
      void item.promise.catch(() => {})
    }
  }
  const onParentAbort = (): void => {
    abortQueued()
  }
  signal.addEventListener('abort', onParentAbort, { once: true })

  const enqueueOne = (chunkOffset: number, chunkLength: number): void => {
    const controller = new AbortController()
    if (signal.aborted) controller.abort()
    const promise = readPart(known, chunkOffset, chunkLength, controller.signal)
    promise.catch(() => {})
    queue.push({ offset: chunkOffset, length: chunkLength, controller, promise })
  }

  const fill = (): void => {
    while (!signal.aborted && queue.length < FILE_READ_PIPELINE && scheduledOffset < total) {
      const length = Math.min(PART_BYTES, total - scheduledOffset)
      enqueueOne(scheduledOffset, length)
      scheduledOffset += length
    }
  }

  try {
    fill()
    while (offset < total) {
      if (signal.aborted) return { cancelled: true, offset, total }
      if (queue.length === 0) {
        scheduledOffset = offset
        fill()
      }
      const next = queue.shift()
      if (!next) break
      const part = await next.promise
      if (part.kind === 'cancelled' || signal.aborted) {
        abortQueued()
        return { cancelled: true, offset, total }
      }
      if (part.kind !== 'granted') {
        abortQueued()
        throw new Error(part.error ?? 'The file is no longer available on its host')
      }
      if (part.length === 0 || part.offset !== offset) {
        abortQueued()
        throw new Error(FILE_CHANGED_ERROR)
      }
      const currentVersion = fileVersionOf(part)
      if (baseline === null) {
        baseline = currentVersion
        if (part.size !== total) {
          total = part.size
          abortQueued()
          scheduledOffset = offset + part.length
        }
      } else if (hasFileChanged(baseline, currentVersion)) {
        abortQueued()
        throw new Error(FILE_CHANGED_ERROR)
      }
      if (offset + part.length > total) {
        abortQueued()
        throw new Error(FILE_CHANGED_ERROR)
      }
      if (part.length < next.length && offset + part.length < total) {
        abortQueued()
        scheduledOffset = offset + part.length
      }
      offset += part.length
      onChunk(part, offset, total)
      fill()
    }
    if (offset !== total) {
      abortQueued()
      throw new Error(FILE_CHANGED_ERROR)
    }
    return { cancelled: false, offset, total }
  } finally {
    signal.removeEventListener('abort', onParentAbort)
    abortQueued()
  }
}

/**
 * Saves a file one of the page's media URLs names: through the worker straight to the browser's
 * downloads, or read here in pipelined chunks, with its progress, into a file to save. False once
 * the save is cancelled, which `progress` is given the means to do; null for any other URL.
 */
export async function saveMedia(
  url: string,
  progress: (name: string, cancel: () => void) => Promise<SaveProgress>,
): Promise<boolean | null> {
  const known = knownOf(url)
  if (!known) return null
  if (await worker) {
    // A link's download skips the worker; a frame's navigation reaches it, and the answer's
    // Content-Disposition hands it to the downloads.
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.src = `${url}${url.includes('?') ? '&' : '?'}save`
    document.body.append(frame)
    setTimeout(() => frame.remove(), SAVE_FRAME_MS)
    return true
  }
  const cancel = new AbortController()
  const shown = await progress(known.name, () => cancel.abort())
  const parts: Blob[] = []
  try {
    shown.update(0, known.size)
    const outcome = await readPipelinedFile({
      known,
      initialSize: known.size,
      signal: cancel.signal,
      onChunk: (part, offset, total) => {
        // A blob of each part lets the browser keep what came out of the page's memory.
        parts.push(new Blob([part.bytes]))
        shown.update(offset, total)
      },
    })
    if (outcome.cancelled) return false
    const blob = new Blob(parts, { type: known.mimeType })
    parts.length = 0
    downloadFile(blob, known.name)
    return true
  } finally {
    parts.length = 0
    shown.close()
  }
}

const activeWebTransfers = new Map<string, () => void>()

export function cancelWebTransfer(transferId: string): void {
  activeWebTransfers.get(transferId)?.()
}

function createWebDownloadTransfer(options: {
  transferId: string
  hostId: string
  name: string
  size: number
  mtimeMs?: number
  version?: string
  etag?: string
  startedAt: number
  onEvent: (item: RemoteTransferItem) => void
  onCleanup: (removeFrameNow: boolean) => void
}): WebDownloadTransfer {
  let settled = false
  let bytesDone = 0
  let bytesTotal = options.size
  const initialVersion = fileVersionOf(options)
  let baseline: FileVersion | null = null
  const activeReads = new Set<() => void>()

  const emit = (state: RemoteTransferItem['state'], error?: string): void => {
    options.onEvent({
      id: options.transferId,
      hostId: options.hostId,
      direction: 'download',
      kind: 'file',
      name: options.name,
      bytesDone,
      bytesTotal,
      state,
      ...(error ? { error } : {}),
      startedAt: options.startedAt,
      updatedAt: Date.now(),
    })
  }

  let startTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    startTimer = null
    settle('error', 'Download timed out waiting for service worker')
  }, SAVE_START_TIMEOUT_MS)

  const clearStartTimer = (): void => {
    if (startTimer !== null) {
      clearTimeout(startTimer)
      startTimer = null
    }
  }

  const settle = (state: 'done' | 'error' | 'cancelled', error?: string): void => {
    if (settled) return
    settled = true
    clearStartTimer()
    for (const abort of activeReads) abort()
    activeReads.clear()
    options.onCleanup(state !== 'done')
    emit(state, error)
  }

  return {
    isSettled: () => settled,
    markStarted: () => {
      clearStartTimer()
    },
    trackRead: (abort) => {
      if (settled) {
        abort()
        return () => {}
      }
      activeReads.add(abort)
      return () => {
        activeReads.delete(abort)
      }
    },
    checkPart: (offset, length, part) => {
      if (settled || part.kind !== 'granted' || length === 0) return part
      const currentVersion = fileVersionOf(part)
      if (offset === 0) {
        if (part.length === 0) {
          if (part.size === 0) {
            baseline = currentVersion
            return part
          }
          return { kind: 'failed', error: FILE_CHANGED_ERROR }
        }
        if (part.offset !== 0 || part.length > part.size) {
          return { kind: 'failed', error: FILE_CHANGED_ERROR }
        }
        baseline = currentVersion
        return part
      }
      const expected = baseline ?? initialVersion
      if (
        part.length === 0 ||
        part.offset !== offset ||
        hasFileChanged(expected, currentVersion) ||
        offset + part.length > expected.size
      ) {
        return { kind: 'failed', error: FILE_CHANGED_ERROR }
      }
      return part
    },
    onPartResult: (offset, length, part, reportsTransfer, prevSize) => {
      if (settled) return
      if (part.kind === 'cancelled') {
        if (!reportsTransfer) settle('cancelled')
        return
      }
      if (part.kind !== 'granted') {
        settle(
          'error',
          part.error ??
            (part.kind === 'not_found'
              ? 'File not found on host'
              : 'The file is no longer available on its host'),
        )
        return
      }
      if (reportsTransfer) return
      if (length === 0) return
      if (part.length === 0) {
        if (offset === 0 && part.size === 0) {
          bytesDone = 0
          bytesTotal = 0
          settle('done')
        } else {
          settle('error', FILE_CHANGED_ERROR)
        }
        return
      }
      if (offset === 0 && part.size !== prevSize) {
        bytesTotal = part.size
        return
      }
      bytesTotal = part.size
      bytesDone = Math.min(part.size, offset + part.length)
      if (bytesDone >= bytesTotal) {
        settle('done')
      } else {
        emit('running')
      }
    },
    onWorkerUpdate: (update) => {
      clearStartTimer()
      if (settled) return
      if (update.bytesTotal > 0 || update.state === 'done') {
        bytesTotal = update.bytesTotal
      }
      bytesDone = Math.min(bytesTotal, update.bytesDone)
      if (update.state === 'running') {
        emit('running')
      } else if (update.state === 'done') {
        bytesDone = bytesTotal
        settle('done')
      } else if (update.state === 'cancelled') {
        settle('cancelled')
      } else {
        settle('error', update.error ?? 'The file is no longer available on its host')
      }
    },
    cancel: () => {
      settle('cancelled')
    },
  }
}

function remoteArchiveBaseName(raw?: string): string {
  if (!raw) return ''
  const trimmed = raw.trim().replace(/[\\/]+$/, '')
  const last = trimmed.split(/[\\/]/).pop() ?? ''
  return last === '.' || last === '..' ? '' : last
}

/**
 * Streams any remote file to the browser's downloads using `file.read`:
 * - When the target is a directory, automatically delegates to `downloadRemoteArchiveWeb`.
 * - When the Service Worker is active, hands the browser a streaming `/media/<token>/<name>?save`
 *   URL backed by 1 MiB `file.read` range chunks (zero RAM bloat).
 * - Otherwise (e.g. plain HTTP), streams chunks sequentially into a Blob and triggers download.
 */
export async function downloadRemoteFileWeb(
  link: HostLink,
  params: { hostId: string; path: string; projectPath?: string; suggestedName?: string },
  onEvent: (item: RemoteTransferItem) => void,
): Promise<{ transferId: string }> {
  const transferId = `web-dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  const fileParams: FileReadParams = {
    path: params.path,
    ...(params.projectPath ? { projectPath: params.projectPath } : {}),
  }
  const about = (await link.request('file.read', {
    ...fileParams,
    offset: 0,
    length: 0,
  })) as FileBytesResult
  if (about.kind === 'is_directory') {
    const base =
      remoteArchiveBaseName(params.suggestedName) ||
      remoteArchiveBaseName(params.path) ||
      remoteArchiveBaseName(params.projectPath) ||
      'archive'
    const archiveName = base.toLowerCase().endsWith('.zip') ? base : `${base}.zip`
    return downloadRemoteArchiveWeb(
      link,
      {
        hostId: params.hostId,
        paths: [params.path],
        ...(params.projectPath ? { projectPath: params.projectPath } : {}),
        archiveName,
      },
      onEvent,
    )
  }
  if (about.kind !== 'granted') {
    throw new Error(about.kind === 'forbidden' ? 'Permission denied' : 'File not found on host')
  }
  const name = params.suggestedName?.trim() || about.name
  const size = about.size
  const aboutMeta = about as VersionedMeta
  const mtimeMs = normalizeMtimeMs(aboutMeta.mtimeMs)
  const version = optionalString(aboutMeta.version)
  const etag = optionalString(aboutMeta.etag)

  if (await worker) {
    const frame = document.createElement('iframe')
    frame.hidden = true
    let frameTimer: ReturnType<typeof setTimeout> | null = null
    let frameRemoved = false
    const removeFrame = (): void => {
      if (frameTimer !== null) {
        clearTimeout(frameTimer)
        frameTimer = null
      }
      if (!frameRemoved) {
        frameRemoved = true
        frame.remove()
      }
    }
    let token = ''
    const transfer = createWebDownloadTransfer({
      transferId,
      hostId: params.hostId,
      name,
      size,
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
      ...(version === undefined ? {} : { version }),
      ...(etag === undefined ? {} : { etag }),
      startedAt,
      onEvent,
      onCleanup: (removeFrameNow) => {
        if (token) files.delete(token)
        activeWebTransfers.delete(transferId)
        if (removeFrameNow) removeFrame()
      },
    })
    token = remember({
      link,
      kind: 'file',
      params: { projectPath: params.projectPath ?? '', path: params.path },
      fileParams,
      name,
      mimeType: 'application/octet-stream',
      size,
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
      ...(version === undefined ? {} : { version }),
      ...(etag === undefined ? {} : { etag }),
      transfer,
    })
    activeWebTransfers.set(transferId, () => transfer.cancel())
    onEvent({
      id: transferId,
      hostId: params.hostId,
      direction: 'download',
      kind: 'file',
      name,
      bytesDone: 0,
      bytesTotal: size,
      state: 'running',
      startedAt,
      updatedAt: Date.now(),
    })
    if (transfer.isSettled()) return { transferId }
    const url = `${MEDIA_PATH}${token}/${encodeURIComponent(name)}?save`
    frameTimer = setTimeout(removeFrame, SAVE_FRAME_MS)
    frame.src = url
    document.body.append(frame)
    return { transferId }
  }

  const cancel = new AbortController()
  activeWebTransfers.set(transferId, () => cancel.abort())
  const known: Known = {
    link,
    kind: 'file',
    params: { projectPath: params.projectPath ?? '', path: params.path },
    fileParams,
    name,
    mimeType: 'application/octet-stream',
    size,
    ...(mtimeMs === undefined ? {} : { mtimeMs }),
    ...(version === undefined ? {} : { version }),
    ...(etag === undefined ? {} : { etag }),
  }
  onEvent({
    id: transferId,
    hostId: params.hostId,
    direction: 'download',
    kind: 'file',
    name,
    bytesDone: 0,
    bytesTotal: size,
    state: 'running',
    startedAt,
    updatedAt: Date.now(),
  })
  void (async () => {
    let offset = 0
    let total = size
    const parts: Blob[] = []
    try {
      const outcome = await readPipelinedFile({
        known,
        initialSize: size,
        signal: cancel.signal,
        onChunk: (part, nextOffset, nextTotal) => {
          parts.push(new Blob([part.bytes]))
          offset = nextOffset
          total = nextTotal
          onEvent({
            id: transferId,
            hostId: params.hostId,
            direction: 'download',
            kind: 'file',
            name,
            bytesDone: offset,
            bytesTotal: total,
            state: 'running',
            startedAt,
            updatedAt: Date.now(),
          })
        },
      })
      if (outcome.cancelled || cancel.signal.aborted) {
        parts.length = 0
        onEvent({
          id: transferId,
          hostId: params.hostId,
          direction: 'download',
          kind: 'file',
          name,
          bytesDone: offset,
          bytesTotal: total,
          state: 'cancelled',
          startedAt,
          updatedAt: Date.now(),
        })
        return
      }
      const blob = new Blob(parts, { type: 'application/octet-stream' })
      parts.length = 0
      downloadFile(blob, name)
      onEvent({
        id: transferId,
        hostId: params.hostId,
        direction: 'download',
        kind: 'file',
        name,
        bytesDone: total,
        bytesTotal: total,
        state: 'done',
        startedAt,
        updatedAt: Date.now(),
      })
    } catch (error) {
      parts.length = 0
      onEvent({
        id: transferId,
        hostId: params.hostId,
        direction: 'download',
        kind: 'file',
        name,
        bytesDone: offset,
        bytesTotal: total,
        state: cancel.signal.aborted ? 'cancelled' : 'error',
        error: formatPortErrorMessage(error),
        startedAt,
        updatedAt: Date.now(),
      })
    } finally {
      activeWebTransfers.delete(transferId)
    }
  })()
  return { transferId }
}

/** Downloads one or more remote files/directories as a live ZIP archive in the browser. */
export async function downloadRemoteArchiveWeb(
  link: HostLink,
  params: { hostId: string; paths: string[]; projectPath?: string; archiveName?: string },
  onEvent: (item: RemoteTransferItem) => void,
): Promise<{ transferId: string }> {
  const transferId = `web-zip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  const displayName = params.archiveName?.trim() || 'kettu-archive.zip'
  const cancel = new AbortController()
  activeWebTransfers.set(transferId, () => cancel.abort())
  onEvent({
    id: transferId,
    hostId: params.hostId,
    direction: 'download',
    kind: 'archive',
    name: displayName,
    bytesDone: 0,
    bytesTotal: null,
    state: 'running',
    startedAt,
    updatedAt: Date.now(),
  })
  void (async () => {
    try {
      const req: FileArchiveParams = {
        paths: params.paths,
        ...(params.projectPath ? { projectPath: params.projectPath } : {}),
        ...(params.archiveName ? { archiveName: params.archiveName } : {}),
      }
      const res = (await link.request('file.archive', req, cancel.signal)) as ArchiveBytesResult
      if (res.kind !== 'granted') {
        throw new Error(res.kind === 'forbidden' ? 'Permission denied' : 'No readable files found')
      }
      downloadFile(new Blob([res.bytes], { type: 'application/zip' }), res.archiveName)
      onEvent({
        id: transferId,
        hostId: params.hostId,
        direction: 'download',
        kind: 'archive',
        name: res.archiveName,
        bytesDone: res.bytes.byteLength,
        bytesTotal: res.bytes.byteLength,
        state: 'done',
        startedAt,
        updatedAt: Date.now(),
      })
    } catch (error) {
      onEvent({
        id: transferId,
        hostId: params.hostId,
        direction: 'download',
        kind: 'archive',
        name: displayName,
        bytesDone: 0,
        bytesTotal: null,
        state: cancel.signal.aborted ? 'cancelled' : 'error',
        error: formatPortErrorMessage(error),
        startedAt,
        updatedAt: Date.now(),
      })
    } finally {
      activeWebTransfers.delete(transferId)
    }
  })()
  return { transferId }
}
