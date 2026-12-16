// Guards electron-updater's ElectronHttpExecutor against unhandled EventEmitter 'error' events
// from Electron's net.request (ClientRequest / IncomingMessage) and wires CancellationToken
// aborts through to in-flight requests, including differential blockmap range downloads.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, type FileHandle } from 'node:fs/promises'
import type { RequestOptions } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AppUpdater, CancellationToken } from 'electron-updater'
import type { Logger } from './log'
import {
  buildRangeHeaders,
  DEFAULT_PART_TTL_MS,
  ensurePrivateResumeDir,
  evaluateRangeResponse,
  extractVersionHint,
  hashFile,
  moveFile,
  openResumePartForWrite,
  prepareResumePart,
  readPartMeta,
  removePartEntry,
  statSafeResumeFile,
  UnsafeResumePathError,
  writePartMeta,
  type HashAlgorithm,
  type HashEncoding,
  type PartResumeMeta,
} from './update-range-resume'
import { errorMessage } from './update-state'

const DEFAULT_DESKTOP_MAX_BYTES = 2 * 1024 * 1024 * 1024
const DEFAULT_MAX_REDIRECTS = 10

export interface UpdaterResponse extends EventEmitter {
  statusCode?: number
  statusMessage?: string
  headers?: Record<string, string | string[] | undefined>
  pause?(): void
  resume?(): void
  destroy?(error?: Error): void
}

export interface UpdaterDownloadProgress {
  total: number
  delta: number
  transferred: number
  percent: number
  bytesPerSecond: number
}

export interface UpdaterDownloadOptions {
  headers?: Record<string, string | number | string[] | undefined>
  cancellationToken: CancellationToken
  sha2?: string | null
  sha512?: string | null
  onProgress?: (progress: UpdaterDownloadProgress) => void
}

export interface UpdaterHttpGuardOptions {
  /** Directory storing resumable `.part` files and sidecar metadata (outside `pending/`). */
  resumeDir?: string
  /** Retention period for incomplete `.part` files in milliseconds (defaults to 7 days). */
  partTtlMs?: number
  /** Hard package size ceiling in bytes (defaults to 2 GiB). */
  maxBytes?: number
  /** Clock function for deterministic tests. */
  now?: () => number
}

export interface UpdaterRequest extends EventEmitter {
  abort(): void
  end(data?: Buffer): void
}

export interface UpdaterDownloadCallOptions {
  onCancel?: (callback: () => void) => void
  callback: (error: Error | null) => void
  options?: {
    cancellationToken?: CancellationToken
  }
}

export interface UpdaterHttpExecutor {
  maxRedirects?: number
  createRequest(
    options: RequestOptions,
    callback: (response: UpdaterResponse) => void,
  ): UpdaterRequest
  addErrorAndTimeoutHandlers(
    request: UpdaterRequest,
    reject: (error: Error) => void,
    timeout?: number,
  ): void
  addRedirectHandlers?(
    request: UpdaterRequest,
    options: RequestOptions,
    reject: (error: Error) => void,
    redirectCount: number,
    handler: (options: RequestOptions) => void,
  ): void
  download?(url: URL, destination: string, options: UpdaterDownloadOptions): Promise<string>
  doDownload?(
    requestOptions: RequestOptions,
    options: UpdaterDownloadCallOptions,
    redirectCount: number,
  ): void
  doApiRequest?(
    options: RequestOptions,
    cancellationToken: CancellationToken,
    requestProcessor: (request: UpdaterRequest, reject: (error: Error) => void) => void,
    redirectCount?: number,
  ): Promise<string>
}

export interface GuardableUpdater {
  httpExecutor?: UpdaterHttpExecutor | null
  downloadUpdate?: AppUpdater['downloadUpdate']
}

interface RequestState {
  reject: ((error: Error) => void) | null
  requestErrorHandlerAttached: boolean
  pendingError: Error | null
  settled: boolean
  superseded: boolean
  requestClosed: boolean
  response: UpdaterResponse | null
  responseFinished: boolean
  cleanupCancel: (() => void) | null
}

const guardedExecutors = new WeakSet<object>()
const activeCancellation = new AsyncLocalStorage<CancellationToken>()

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function isClosed(state: RequestState): boolean {
  return state.response ? state.responseFinished : state.requestClosed
}

function cleanupCancel(state: RequestState): void {
  const cleanup = state.cleanupCancel
  if (!cleanup) return
  state.cleanupCancel = null
  cleanup()
}

function safeAbort(request: UpdaterRequest, log: Logger): void {
  try {
    request.abort()
  } catch (error) {
    log.debug(`Ignoring updater request abort failure: ${errorMessage(error)}`)
  }
}

function safeDestroy(response: UpdaterResponse, log: Logger): void {
  if (typeof response.destroy !== 'function') return
  try {
    response.destroy()
  } catch (error) {
    log.debug(`Ignoring updater response destroy failure: ${errorMessage(error)}`)
  }
}

/** Intentionally discards a response without triggering guardUpdaterHttpExecutor's aborted fallback. */
function discardResponse(response: UpdaterResponse, log: Logger): void {
  response.on('aborted', () => {})
  response.on('error', () => {})
  safeDestroy(response, log)
}

class CorruptDesktopPartError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'CorruptDesktopPartError'
  }
}

interface ExpectedHashSpec {
  expectedHash: string
  algorithm: HashAlgorithm
  encoding: HashEncoding
}

function resolveExpectedHash(options: UpdaterDownloadOptions): ExpectedHashSpec | null {
  if (typeof options.sha512 === 'string' && options.sha512.length > 0) {
    const isHex =
      options.sha512.length === 128 &&
      !options.sha512.includes('+') &&
      !options.sha512.includes('=') &&
      /^[0-9a-f]{128}$/i.test(options.sha512)
    return {
      expectedHash: isHex ? options.sha512.toLowerCase() : options.sha512,
      algorithm: 'sha512',
      encoding: isHex ? 'hex' : 'base64',
    }
  }
  if (typeof options.sha2 === 'string' && options.sha2.length > 0) {
    return {
      expectedHash: options.sha2.toLowerCase(),
      algorithm: 'sha256',
      encoding: 'hex',
    }
  }
  return null
}

function normalizeArtifactName(destination: string, url: URL): string {
  const fromDest = path
    .basename(destination)
    .replace(/^(?:\d+-)?temp-/, '')
    .replace(/\.part$/, '')
  if (fromDest) return fromDest
  return path.basename(decodeURIComponent(url.pathname)) || 'update.bin'
}

function responseHeader(response: UpdaterResponse, key: string): string | null {
  const headers = response.headers
  if (!headers) return null
  const direct = headers[key] ?? headers[key.toLowerCase()]
  if (direct !== undefined) {
    if (Array.isArray(direct)) return direct.length > 0 ? (direct[direct.length - 1] ?? null) : null
    return direct
  }
  const lower = key.toLowerCase()
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== lower || value === undefined) continue
    if (Array.isArray(value)) return value.length > 0 ? (value[value.length - 1] ?? null) : null
    return value
  }
  return null
}

function stripHeaderInsensitive(headers: Record<string, string>, target: string): void {
  const lower = target.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
}

function cloneRequestHeaders(input: UpdaterDownloadOptions['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (input) {
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue
      out[key] = Array.isArray(value) ? value.join(', ') : String(value)
    }
  }
  stripHeaderInsensitive(out, 'range')
  stripHeaderInsensitive(out, 'if-range')
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'user-agent')) {
    out['User-Agent'] = 'electron-builder'
  }
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'cache-control')) {
    out['Cache-Control'] = 'no-cache'
  }
  return out
}

function requestOptionsForUrl(url: URL, headers: Record<string, string>): RequestOptions {
  const options: RequestOptions = {
    method: 'GET',
    protocol: url.protocol,
    hostname: url.hostname,
    path: `${url.pathname}${url.search}`,
    headers: { ...headers },
  }
  if (url.port) options.port = url.port
  return options
}

async function readCurrentDesktopResume(
  partPath: string,
  metaPath: string,
  spec: { version: string; fileName: string; expectedHash: string; maxBytes: number },
): Promise<{ offset: number; meta: PartResumeMeta | null }> {
  const meta = await readPartMeta(metaPath)
  const st = await statSafeResumeFile(partPath)
  if (
    !meta ||
    !st ||
    st.size <= 0 ||
    st.size > spec.maxBytes ||
    meta.version !== spec.version ||
    meta.fileName !== spec.fileName ||
    meta.expectedHash !== spec.expectedHash ||
    (meta.totalLength !== null && st.size >= meta.totalLength)
  ) {
    return { offset: 0, meta: null }
  }
  return { offset: st.size, meta }
}

type DesktopPassOutcome = { kind: 'done' } | { kind: 'retry_from_zero'; reason: string }

async function resumableExecutorDownload(params: {
  executor: UpdaterHttpExecutor
  url: URL
  destination: string
  options: UpdaterDownloadOptions
  hashSpec: ExpectedHashSpec
  resumeDir: string
  partTtlMs: number
  maxBytes: number
  now: () => number
  log: Logger
}): Promise<string> {
  const {
    executor,
    url,
    destination,
    options,
    hashSpec,
    resumeDir,
    partTtlMs,
    maxBytes,
    now,
    log,
  } = params
  const token = options.cancellationToken
  if (token.cancelled) throw new Error('Download cancelled')

  const fileName = normalizeArtifactName(destination, url)
  const version = extractVersionHint(fileName, url.href)

  let activeResumeDir = resumeDir
  let ephemeralResumeDir = false
  try {
    await ensurePrivateResumeDir(activeResumeDir)
  } catch (error) {
    log.warn(
      `Refusing unsafe desktop resume directory ${activeResumeDir} (${errorMessage(error)}); using isolated fallback`,
    )
    activeResumeDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-desktop-resume-'))
    if (process.platform !== 'win32') {
      await chmod(activeResumeDir, 0o700)
    }
    await ensurePrivateResumeDir(activeResumeDir)
    ephemeralResumeDir = true
  }

  try {
    const prepared = await prepareResumePart(activeResumeDir, {
      version,
      fileName,
      expectedHash: hashSpec.expectedHash,
      hashAlgorithm: hashSpec.algorithm,
      hashEncoding: hashSpec.encoding,
      maxBytes,
      now: now(),
      ttlMs: partTtlMs,
    })

    if (prepared.alreadyVerified) {
      await mkdir(path.dirname(destination), { recursive: true })
      await moveFile(prepared.partPath, destination)
      await rm(prepared.metaPath, { force: true }).catch(() => undefined)
      options.onProgress?.({
        total: prepared.offset,
        delta: prepared.offset,
        transferred: prepared.offset,
        percent: 100,
        bytesPerSecond: 0,
      })
      return destination
    }

    const maxRedirects = executor.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    let forceFullRestart = false

    for (let pass = 0; pass < 2; pass++) {
      if (token.cancelled) throw new Error('Download cancelled')

      const existing = forceFullRestart
        ? { offset: 0, meta: null }
        : await readCurrentDesktopResume(prepared.partPath, prepared.metaPath, {
            version,
            fileName,
            expectedHash: hashSpec.expectedHash,
            maxBytes,
          })
      const sentRange = existing.offset > 0
      const baseHeaders = {
        ...cloneRequestHeaders(options.headers),
        ...buildRangeHeaders({ offset: existing.offset, meta: existing.meta, url: url.href }),
      }

      const outcome = await activeCancellation.run(token, () =>
        runDesktopRangePass({
          executor,
          url,
          baseHeaders,
          existing,
          sentRange,
          version,
          fileName,
          partPath: prepared.partPath,
          metaPath: prepared.metaPath,
          destination,
          hashSpec,
          token,
          onProgress: options.onProgress,
          maxRedirects,
          maxBytes,
          forceFullRestart,
          now,
          log,
        }),
      )

      if (outcome.kind === 'done') {
        return destination
      }
      if (!forceFullRestart) {
        log.warn(`Desktop updater Range resume reset (${outcome.reason}); restarting from byte 0`)
        forceFullRestart = true
        continue
      }
      throw new Error(`Cannot download "${url.href}": range resume failed (${outcome.reason})`)
    }

    throw new Error(`Cannot download "${url.href}"`)
  } finally {
    if (ephemeralResumeDir) {
      await rm(activeResumeDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function runDesktopRangePass(params: {
  executor: UpdaterHttpExecutor
  url: URL
  baseHeaders: Record<string, string>
  existing: { offset: number; meta: PartResumeMeta | null }
  sentRange: boolean
  version: string
  fileName: string
  partPath: string
  metaPath: string
  destination: string
  hashSpec: ExpectedHashSpec
  token: CancellationToken
  onProgress?: UpdaterDownloadOptions['onProgress']
  maxRedirects: number
  maxBytes: number
  forceFullRestart: boolean
  now: () => number
  log: Logger
}): Promise<DesktopPassOutcome> {
  const {
    executor,
    url,
    baseHeaders,
    existing,
    sentRange,
    version,
    fileName,
    partPath,
    metaPath,
    destination,
    hashSpec,
    token,
    onProgress,
    maxRedirects,
    maxBytes,
    forceFullRestart,
    now,
    log,
  } = params

  return new Promise<DesktopPassOutcome>((resolve, reject) => {
    let settled = false
    let handle: FileHandle | null = null
    let writeChain: Promise<void> = Promise.resolve()
    let activeMeta: PartResumeMeta | null = existing.meta
    let wroteBytes = existing.offset
    let activeResponse: UpdaterResponse | null = null

    const closeHandle = async (): Promise<void> => {
      const current = handle
      handle = null
      if (current) {
        await current.close().catch(() => undefined)
      }
    }

    const settleResolve = (outcome: DesktopPassOutcome): void => {
      if (settled) return
      settled = true
      resolve(outcome)
    }

    const settleReject = (rawError: unknown): void => {
      if (settled) return
      settled = true
      const error = toError(rawError)
      if (activeResponse) safeDestroy(activeResponse, log)
      void writeChain
        .catch(() => undefined)
        .then(() => closeHandle())
        .then(async () => {
          if (error instanceof UnsafeResumePathError) return
          if (error instanceof CorruptDesktopPartError) {
            await removePartEntry(partPath, metaPath).catch(() => undefined)
          } else if (wroteBytes > 0 && activeMeta) {
            await writePartMeta(metaPath, { ...activeMeta, updatedAt: now() }).catch(
              () => undefined,
            )
          } else if (wroteBytes === 0) {
            await removePartEntry(partPath, metaPath).catch(() => undefined)
          }
        })
        .catch(() => undefined)
        .finally(() => {
          reject(error)
        })
    }

    const issue = (reqOptions: RequestOptions, currentUrl: URL, redirectCount: number): void => {
      if (settled) return
      if (token.cancelled) {
        settleReject(new Error('Download cancelled'))
        return
      }

      const request = executor.createRequest(reqOptions, (response) => {
        if (settled) {
          safeDestroy(response, log)
          return
        }
        const status = response.statusCode ?? 0
        const location = responseHeader(response, 'location')
        if (status >= 300 && status < 400 && location) {
          discardResponse(response, log)
          if (redirectCount >= maxRedirects) {
            settleReject(new Error(`Too many redirects (> ${maxRedirects})`))
            return
          }
          const nextUrl = new URL(location, currentUrl)
          const nextHeaders = cloneRequestHeaders(
            reqOptions.headers as UpdaterDownloadOptions['headers'],
          )
          if (sentRange) {
            nextHeaders.Range = `bytes=${existing.offset}-`
            if (
              existing.meta?.etag &&
              existing.meta.sourceUrl === url.href &&
              nextUrl.origin === currentUrl.origin
            ) {
              nextHeaders['If-Range'] = existing.meta.etag
            }
          }
          issue(requestOptionsForUrl(nextUrl, nextHeaders), nextUrl, redirectCount + 1)
          return
        }

        const decision = evaluateRangeResponse({
          status,
          sentRange,
          expectedOffset: existing.offset,
          expectedTotal: existing.meta?.totalLength ?? null,
          contentRange: responseHeader(response, 'content-range'),
          contentLength: responseHeader(response, 'content-length'),
          etag: responseHeader(response, 'etag'),
          maxBytes,
        })

        if (decision.kind === 'retry_from_zero') {
          discardResponse(response, log)
          void removePartEntry(partPath, metaPath).then(
            () => settleResolve({ kind: 'retry_from_zero', reason: decision.reason }),
            (removeError) => settleReject(removeError),
          )
          return
        }

        if (decision.kind === 'exceeds_limit') {
          discardResponse(response, log)
          settleReject(
            new CorruptDesktopPartError(
              `Cannot download "${url.href}": package size ${decision.total} exceeds limit ${maxBytes}`,
            ),
          )
          return
        }

        if (decision.kind === 'http_error') {
          discardResponse(response, log)
          settleReject(
            new Error(
              `Cannot download "${url.href}", status ${decision.status}: ${response.statusMessage ?? ''}`,
            ),
          )
          return
        }

        activeResponse = response
        response.pause?.()

        const isAppend = decision.kind === 'append'
        const resumedFrom = isAppend ? existing.offset : 0
        const total = decision.total
        let bytes = resumedFrom
        wroteBytes = resumedFrom
        const incrementalHash = resumedFrom === 0 ? createHash(hashSpec.algorithm) : null
        const startedAt = now()
        let sessionBytes = 0

        if (sentRange && !isAppend) {
          log.info(
            `Updater source returned 200 OK for Range request on ${fileName}; restarting from byte 0`,
          )
        }

        void (async () => {
          try {
            if (isAppend) {
              handle = await openResumePartForWrite(partPath, 'append')
              await handle.truncate(resumedFrom)
            } else {
              handle = await openResumePartForWrite(partPath, 'truncate')
            }
            activeMeta = {
              version,
              fileName,
              expectedHash: hashSpec.expectedHash,
              hashAlgorithm: hashSpec.algorithm,
              hashEncoding: hashSpec.encoding,
              totalLength: total,
              etag:
                decision.etag ??
                (isAppend && existing.meta?.sourceUrl === url.href ? existing.meta.etag : null),
              sourceUrl: url.href,
              updatedAt: now(),
            }
            await writePartMeta(metaPath, activeMeta)
          } catch (error) {
            settleReject(error)
            return
          }

          if (settled) {
            await closeHandle()
            return
          }

          if (onProgress && total !== null && total > 0 && resumedFrom > 0) {
            onProgress({
              total,
              delta: 0,
              transferred: resumedFrom,
              percent: Math.min(99, (resumedFrom / total) * 100),
              bytesPerSecond: 0,
            })
          }

          response.on('error', (error: unknown) => {
            settleReject(error)
          })

          response.on('aborted', () => {
            settleReject(new Error('Response aborted'))
          })

          response.on('data', (rawChunk: Buffer | Uint8Array | string) => {
            if (settled) return
            const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk
            if (chunk.byteLength === 0) return
            response.pause?.()
            writeChain = writeChain
              .then(async () => {
                if (settled || !handle) return
                if (bytes + chunk.byteLength > maxBytes) {
                  throw new CorruptDesktopPartError(
                    `Cannot download "${url.href}": package exceeded limit of ${maxBytes} bytes`,
                  )
                }
                await handle.write(chunk, 0, chunk.byteLength, bytes)
                bytes += chunk.byteLength
                wroteBytes = bytes
                sessionBytes += chunk.byteLength
                incrementalHash?.update(chunk)
                if (onProgress && total !== null && total > 0) {
                  const elapsedSec = Math.max(0.001, (now() - startedAt) / 1000)
                  onProgress({
                    total,
                    delta: chunk.byteLength,
                    transferred: bytes,
                    percent: Math.min(100, (bytes / total) * 100),
                    bytesPerSecond: Math.round(sessionBytes / elapsedSec),
                  })
                }
                if (!settled) response.resume?.()
              })
              .catch((error: unknown) => {
                settleReject(error)
              })
          })

          response.once('end', () => {
            if (settled) return
            void writeChain
              .then(async () => {
                if (settled) return
                await closeHandle()
                if (bytes === 0) {
                  throw new CorruptDesktopPartError(
                    `Cannot download "${url.href}": empty update package`,
                  )
                }
                if (total !== null && bytes > total) {
                  throw new CorruptDesktopPartError(
                    `Cannot download "${url.href}": received ${bytes} bytes exceeding declared ${total}`,
                  )
                }
                if (total !== null && bytes < total) {
                  if (activeMeta) {
                    await writePartMeta(metaPath, { ...activeMeta, updatedAt: now() }).catch(
                      () => undefined,
                    )
                  }
                  throw new Error(
                    `Incomplete download from "${url.href}": received ${bytes} of ${total} bytes`,
                  )
                }
                const actualHash = incrementalHash
                  ? incrementalHash.digest(hashSpec.encoding)
                  : await hashFile(partPath, hashSpec.algorithm, hashSpec.encoding)
                if (actualHash !== hashSpec.expectedHash) {
                  await removePartEntry(partPath, metaPath)
                  if (resumedFrom > 0 && !forceFullRestart) {
                    settleResolve({ kind: 'retry_from_zero', reason: 'checksum_mismatch' })
                    return
                  }
                  const mismatch = new CorruptDesktopPartError(
                    `${hashSpec.algorithm} checksum mismatch, expected ${hashSpec.expectedHash}, got ${actualHash}`,
                    'ERR_CHECKSUM_MISMATCH',
                  )
                  throw mismatch
                }
                await mkdir(path.dirname(destination), { recursive: true })
                await moveFile(partPath, destination)
                await rm(metaPath, { force: true }).catch(() => undefined)
                if (onProgress && (total === null || bytes !== total)) {
                  onProgress({
                    total: total ?? bytes,
                    delta: 0,
                    transferred: bytes,
                    percent: 100,
                    bytesPerSecond: 0,
                  })
                }
                settleResolve({ kind: 'done' })
              })
              .catch((error: unknown) => {
                settleReject(error)
              })
          })

          response.resume?.()
        })()
      })

      executor.addErrorAndTimeoutHandlers(request, settleReject, reqOptions.timeout)
      executor.addRedirectHandlers?.(
        request,
        reqOptions,
        settleReject,
        redirectCount,
        (nextOpts) => {
          const nextProtocol = nextOpts.protocol ?? currentUrl.protocol
          const nextHost = nextOpts.hostname ?? currentUrl.hostname
          const nextPort = nextOpts.port ? `:${nextOpts.port}` : ''
          const nextPath = nextOpts.path ?? '/'
          const nextUrl = new URL(`${nextProtocol}//${nextHost}${nextPort}${nextPath}`)
          const nextHeaders = cloneRequestHeaders(
            nextOpts.headers as UpdaterDownloadOptions['headers'],
          )
          if (sentRange) {
            nextHeaders.Range = `bytes=${existing.offset}-`
            if (
              existing.meta?.etag &&
              existing.meta.sourceUrl === url.href &&
              nextUrl.origin === currentUrl.origin
            ) {
              nextHeaders['If-Range'] = existing.meta.etag
            }
          }
          issue(requestOptionsForUrl(nextUrl, nextHeaders), nextUrl, redirectCount + 1)
        },
      )
      request.end()
    }

    issue(requestOptionsForUrl(url, baseHeaders), url, 0)
  })
}

/**
 * Wraps an AppUpdater's httpExecutor and downloadUpdate so every Electron net.request
 * (ClientRequest) and its IncomingMessage always carry an 'error' listener, late errors after
 * redirects or cancellations are absorbed, active CancellationTokens abort in-flight requests
 * (including differential blockmap downloads), and full package downloads support HTTP Range
 * resume when `options.resumeDir` is configured.
 */
export function guardUpdaterHttpExecutor(
  updater: AppUpdater | GuardableUpdater,
  log: Logger,
  guardOptions?: UpdaterHttpGuardOptions,
): void {
  const target = updater as GuardableUpdater
  const executor = target.httpExecutor
  if (!executor || guardedExecutors.has(executor)) return
  guardedExecutors.add(executor)

  const states = new WeakMap<UpdaterRequest, RequestState>()

  const deliverError = (state: RequestState, error: Error): void => {
    if (state.superseded || state.settled || isClosed(state)) {
      log.debug(`Ignored late updater network error: ${errorMessage(error)}`)
      return
    }
    state.settled = true
    cleanupCancel(state)
    if (state.reject) {
      state.reject(error)
      return
    }
    state.pendingError = error
    log.warn(`Updater network error without an active handler: ${errorMessage(error)}`)
  }

  const origCreateRequest = executor.createRequest
  executor.createRequest = function (options, callback) {
    const state: RequestState = {
      reject: null,
      requestErrorHandlerAttached: false,
      pendingError: null,
      settled: false,
      superseded: false,
      requestClosed: false,
      response: null,
      responseFinished: false,
      cleanupCancel: null,
    }

    let createdRequest: UpdaterRequest | null = null

    const wrappedCallback = (response: UpdaterResponse): void => {
      state.response = response

      const markResponseFinished = (): void => {
        state.responseFinished = true
        cleanupCancel(state)
      }

      // Attach before calling electron-updater's callback because multipleRangeDownloader omits
      // response.on('error') and doDownload/handleResponse return early on HTTP error statuses.
      const onResponseError = (rawError: unknown): void => {
        const error = toError(rawError)
        if (state.superseded || state.settled || isClosed(state)) {
          log.debug(`Ignored late updater response error: ${errorMessage(error)}`)
          return
        }
        if (response.listenerCount('error') === 1) {
          deliverError(state, error)
          return
        }
        // The caller attached its own response error listener; mark settled so any later error on
        // this request or response is treated as late.
        state.settled = true
        cleanupCancel(state)
      }
      response.on('error', onResponseError)

      // Electron's IncomingMessage may emit 'aborted' without 'error' on network switches;
      // forward it when the caller did not attach its own abort handler so downloads never hang.
      const onResponseAborted = (): void => {
        if (state.superseded || state.settled || state.responseFinished) return
        if (response.listenerCount('aborted') === 1) {
          deliverError(state, new Error('Response aborted'))
          state.responseFinished = true
          if (createdRequest) safeAbort(createdRequest, log)
          return
        }
        state.settled = true
        state.responseFinished = true
        cleanupCancel(state)
      }
      response.on('aborted', onResponseAborted)

      response.once('end', markResponseFinished)
      response.once('close', markResponseFinished)

      if (state.superseded) {
        state.responseFinished = true
        safeDestroy(response, log)
        return
      }

      try {
        callback(response)
      } catch (error) {
        deliverError(state, toError(error))
        if (createdRequest) safeAbort(createdRequest, log)
      }
    }

    const request = origCreateRequest.call(this, options, wrappedCallback)
    createdRequest = request
    states.set(request, state)

    // Always keep an error listener on ClientRequest so EventEmitter never throws uncaught even
    // before addErrorAndTimeoutHandlers runs or if a caller omits it.
    request.on('error', (rawError: unknown) => {
      const error = toError(rawError)
      if (state.requestErrorHandlerAttached) return
      if (state.superseded || state.settled || isClosed(state)) {
        log.debug(`Ignored late updater request error: ${errorMessage(error)}`)
        return
      }
      deliverError(state, error)
    })

    // ClientRequest can emit 'close' while IncomingMessage is still streaming; keep cancellation
    // and response error delivery alive until the active response finishes too.
    request.once('close', () => {
      state.requestClosed = true
      if (!state.response || state.responseFinished) {
        cleanupCancel(state)
      }
    })

    const token = activeCancellation.getStore()
    if (token) {
      const cancelRequest = (): void => {
        if (isClosed(state) || state.superseded) return
        state.superseded = true
        cleanupCancel(state)
        if (!state.settled) {
          if (state.reject) {
            state.settled = true
            state.reject(new Error('Download cancelled'))
          } else {
            state.pendingError = new Error('Download cancelled')
          }
        }
        safeAbort(request, log)
        if (state.response && !state.responseFinished) {
          state.responseFinished = true
          safeDestroy(state.response, log)
        }
      }

      if (token.cancelled) {
        // Defer one microtask so the caller finishes addErrorAndTimeoutHandlers and request.end().
        state.superseded = true
        queueMicrotask(() => {
          if (!state.settled && state.reject) {
            state.settled = true
            state.reject(new Error('Download cancelled'))
          }
          if (!state.requestClosed) safeAbort(request, log)
          if (state.response && !state.responseFinished) {
            state.responseFinished = true
            safeDestroy(state.response, log)
          }
        })
      } else {
        token.once('cancel', cancelRequest)
        state.cleanupCancel = () => {
          token.removeListener('cancel', cancelRequest)
        }
      }
    }

    return request
  }

  const origAddErrorAndTimeoutHandlers = executor.addErrorAndTimeoutHandlers
  executor.addErrorAndTimeoutHandlers = function (request, reject, timeout) {
    const state = states.get(request)
    if (!state) {
      return origAddErrorAndTimeoutHandlers.call(this, request, reject, timeout)
    }

    state.reject = reject
    state.requestErrorHandlerAttached = true

    const guardedReject = (error: Error): void => {
      if (state.superseded || state.settled || isClosed(state)) {
        log.debug(`Ignored late updater request error: ${errorMessage(error)}`)
        return
      }
      state.settled = true
      cleanupCancel(state)
      reject(error)
    }

    origAddErrorAndTimeoutHandlers.call(this, request, guardedReject, timeout)

    if (state.pendingError) {
      const pending = state.pendingError
      state.pendingError = null
      // Clear settled because deliverError marked it while queueing pendingError before reject existed.
      state.settled = false
      queueMicrotask(() => {
        if (state.settled) return
        state.settled = true
        cleanupCancel(state)
        reject(pending)
      })
    }
  }

  const origAddRedirectHandlers = executor.addRedirectHandlers
  if (typeof origAddRedirectHandlers === 'function') {
    executor.addRedirectHandlers = function (request, options, reject, redirectCount, handler) {
      const state = states.get(request)
      if (state) {
        // ElectronHttpExecutor aborts the pre-redirect request inside its 'redirect' listener;
        // mark it superseded first so any ERR_ABORTED / ERR_CONNECTION_RESET it emits cannot reject
        // the follow-up request sharing `reject`.
        request.on('redirect', () => {
          state.superseded = true
          cleanupCancel(state)
        })
      }
      return origAddRedirectHandlers.call(this, request, options, reject, redirectCount, handler)
    }
  }

  const origDoDownload = executor.doDownload
  if (typeof origDoDownload === 'function') {
    executor.doDownload = function (requestOptions, options, redirectCount) {
      const token = options.options?.cancellationToken
      if (!token) return origDoDownload.call(this, requestOptions, options, redirectCount)
      return activeCancellation.run(token, () =>
        origDoDownload.call(this, requestOptions, options, redirectCount),
      )
    }
  }

  const origDoApiRequest = executor.doApiRequest
  if (typeof origDoApiRequest === 'function') {
    executor.doApiRequest = function (options, cancellationToken, requestProcessor, redirectCount) {
      if (!cancellationToken) {
        return origDoApiRequest.call(
          this,
          options,
          cancellationToken,
          requestProcessor,
          redirectCount,
        )
      }
      return activeCancellation.run(cancellationToken, () =>
        origDoApiRequest.call(this, options, cancellationToken, requestProcessor, redirectCount),
      )
    }
  }

  const origDownload = executor.download
  if (typeof origDownload === 'function' && guardOptions?.resumeDir) {
    const resumeDir = guardOptions.resumeDir
    const partTtlMs = guardOptions.partTtlMs ?? DEFAULT_PART_TTL_MS
    const maxBytes = guardOptions.maxBytes ?? DEFAULT_DESKTOP_MAX_BYTES
    const now = guardOptions.now ?? (() => Date.now())
    executor.download = async function (url, destination, options) {
      const hashSpec = resolveExpectedHash(options)
      if (!hashSpec || !destination) {
        return origDownload.call(this, url, destination, options)
      }
      return resumableExecutorDownload({
        executor: this,
        url,
        destination,
        options,
        hashSpec,
        resumeDir,
        partTtlMs,
        maxBytes,
        now,
        log,
      })
    }
  }

  const origDownloadUpdate = target.downloadUpdate
  if (typeof origDownloadUpdate === 'function') {
    target.downloadUpdate = function (cancellationToken?: CancellationToken) {
      if (!cancellationToken) return origDownloadUpdate.call(this)
      return activeCancellation.run(cancellationToken, () =>
        origDownloadUpdate.call(this, cancellationToken),
      )
    }
  }
}
