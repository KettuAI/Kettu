// Guards electron-updater's ElectronHttpExecutor against unhandled EventEmitter 'error' events
// from Electron's net.request (ClientRequest / IncomingMessage) and wires CancellationToken
// aborts through to in-flight requests, including differential blockmap range downloads.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, type FileHandle } from 'node:fs/promises'
import type { RequestOptions } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { AppUpdater, CancellationToken } from 'electron-updater'
import type { CancellationErrorConstructor } from './auto-updater'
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
  partFilePaths,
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
const PART_LEASE_RELEASE_WAIT_MS = 500

export type { CancellationErrorConstructor }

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
  /**
   * CancellationError constructor (from `builder-util-runtime`) thrown on cancellation so
   * `electron-updater` skips `dispatchError`.
   */
  CancellationError?: CancellationErrorConstructor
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

interface GuardableDownloadHelper {
  clear?: () => Promise<void>
  setDownloadedFile?: (...args: unknown[]) => Promise<void>
}

interface GuardableExecuteDownloadTaskOptions {
  downloadUpdateOptions?: {
    cancellationToken?: CancellationToken
  }
  task?: (
    destinationFile: string,
    downloadOptions: UpdaterDownloadOptions,
    packageFile: string | null,
    removeTempDirIfAny: () => Promise<void>,
  ) => Promise<void>
  done?: (event: unknown) => Promise<unknown>
}

export interface GuardableUpdater {
  httpExecutor?: UpdaterHttpExecutor | null
  downloadUpdate?: AppUpdater['downloadUpdate']
  downloadPromise?: Promise<unknown> | null
  dispatchError?: (error: Error) => void
  dispatchUpdateDownloaded?: (event: unknown) => void
  executeDownload?: (taskOptions: GuardableExecuteDownloadTaskOptions) => Promise<unknown>
  getOrCreateDownloadHelper?: () => Promise<GuardableDownloadHelper>
  downloadedUpdateHelper?: GuardableDownloadHelper | null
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
  token: CancellationToken | null
  cleanupCancel: (() => void) | null
}

interface ActivePartLease {
  generation: number
  supersede: () => void
  released: Promise<void>
}

interface DownloadAttemptRecord {
  readonly updater: object
  readonly id: number
  readonly token: CancellationToken | null
  abandoned: boolean
}

interface UpdaterAttemptController {
  activeId: number
  activePromise: Promise<unknown> | null
  activeRecord: DownloadAttemptRecord | null
  abandonCurrent(): void
}

const guardedExecutors = new WeakSet<object>()
const guardedHelpers = new WeakSet<object>()
const updaterAttempts = new WeakMap<object, UpdaterAttemptController>()
const activeCancellation = new AsyncLocalStorage<CancellationToken>()
const activeDownloadAttempt = new AsyncLocalStorage<DownloadAttemptRecord>()
const activePartLeases = new Map<string, ActivePartLease>()
let nextPartGeneration = 0

let cachedCancellationError: CancellationErrorConstructor | null | undefined

function loadDefaultCancellationError(): CancellationErrorConstructor | null {
  if (cachedCancellationError !== undefined) return cachedCancellationError
  try {
    const localRequire = createRequire(import.meta.url)
    const updaterEntry = localRequire.resolve('electron-updater')
    const runtime = createRequire(updaterEntry)('builder-util-runtime') as {
      CancellationError?: unknown
    }
    cachedCancellationError =
      typeof runtime.CancellationError === 'function'
        ? (runtime.CancellationError as CancellationErrorConstructor)
        : null
  } catch {
    cachedCancellationError = null
  }
  return cachedCancellationError
}

function createCancellationError(ErrorCtor?: CancellationErrorConstructor): Error {
  const Ctor = ErrorCtor ?? loadDefaultCancellationError()
  return Ctor ? new Ctor() : new Error('Download cancelled')
}

/** Whether `error` represents an expected cancellation from `builder-util-runtime` or a guarded path. */
export function isCancellationError(
  error: unknown,
  ErrorCtor?: CancellationErrorConstructor,
): boolean {
  if (!(error instanceof Error)) return false
  const Ctor = ErrorCtor ?? loadDefaultCancellationError()
  if (Ctor && error instanceof Ctor) return true
  return error.constructor?.name === 'CancellationError'
}

/**
 * Marks the current in-flight `downloadUpdate` attempt as abandoned (for example after a
 * cancel-settle grace timeout) so late errors, completions, or cleanup from that attempt
 * cannot touch the shared pending cache or emit stale updater events.
 */
export function abandonUpdaterDownloadAttempt(updater: AppUpdater | GuardableUpdater): void {
  updaterAttempts.get(updater)?.abandonCurrent()
}

function normalizePartKey(partPath: string): string {
  const resolved = path.resolve(partPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function waitBounded(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function isClosed(state: RequestState): boolean {
  return state.responseFinished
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
  CancellationError?: CancellationErrorConstructor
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
    CancellationError,
    log,
  } = params
  const token = options.cancellationToken
  if (token.cancelled) throw createCancellationError(CancellationError)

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

  const { partPath: leasedPartPath } = partFilePaths(activeResumeDir, {
    version,
    fileName,
    expectedHash: hashSpec.expectedHash,
  })
  const partKey = normalizePartKey(leasedPartPath)
  const generation = ++nextPartGeneration
  let leaseSuperseded = false
  let activePassSupersede: (() => void) | null = null
  let resolveReleased!: () => void
  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve
  })
  const lease: ActivePartLease = {
    generation,
    supersede: () => {
      leaseSuperseded = true
      activePassSupersede?.()
    },
    released,
  }
  const previousLease = activePartLeases.get(partKey)
  activePartLeases.set(partKey, lease)

  const ownsPart = (): boolean =>
    !leaseSuperseded && activePartLeases.get(partKey)?.generation === generation

  try {
    if (previousLease) {
      previousLease.supersede()
      await waitBounded(previousLease.released, PART_LEASE_RELEASE_WAIT_MS)
    }
    if (token.cancelled || !ownsPart()) throw createCancellationError(CancellationError)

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

    if (token.cancelled || !ownsPart()) throw createCancellationError(CancellationError)

    if (prepared.alreadyVerified) {
      await mkdir(path.dirname(destination), { recursive: true })
      if (token.cancelled || !ownsPart()) throw createCancellationError(CancellationError)
      await moveFile(prepared.partPath, destination)
      await rm(prepared.metaPath, { force: true }).catch(() => undefined)
      if (!token.cancelled && ownsPart()) {
        options.onProgress?.({
          total: prepared.offset,
          delta: prepared.offset,
          transferred: prepared.offset,
          percent: 100,
          bytesPerSecond: 0,
        })
      }
      return destination
    }

    const maxRedirects = executor.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    let forceFullRestart = false

    for (let pass = 0; pass < 2; pass++) {
      if (token.cancelled || !ownsPart()) throw createCancellationError(CancellationError)

      const existing = forceFullRestart
        ? { offset: 0, meta: null }
        : await readCurrentDesktopResume(prepared.partPath, prepared.metaPath, {
            version,
            fileName,
            expectedHash: hashSpec.expectedHash,
            maxBytes,
          })
      if (token.cancelled || !ownsPart()) throw createCancellationError(CancellationError)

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
          ownsPart,
          setSupersede: (handler) => {
            activePassSupersede = handler
          },
          CancellationError,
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
    activePassSupersede = null
    if (activePartLeases.get(partKey)?.generation === generation) {
      activePartLeases.delete(partKey)
    }
    resolveReleased()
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
  ownsPart: () => boolean
  setSupersede: (handler: (() => void) | null) => void
  CancellationError?: CancellationErrorConstructor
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
    ownsPart,
    setSupersede,
    CancellationError,
    log,
  } = params

  return new Promise<DesktopPassOutcome>((resolve, reject) => {
    let settled = false
    let handle: FileHandle | null = null
    let writeChain: Promise<void> = Promise.resolve()
    let activeMeta: PartResumeMeta | null = existing.meta
    let wroteBytes = existing.offset
    let activeRequest: UpdaterRequest | null = null
    let activeResponse: UpdaterResponse | null = null
    let cancelHandler: (() => void) | null = null

    const detachCancel = (): void => {
      setSupersede(null)
      if (!cancelHandler) return
      const handler = cancelHandler
      cancelHandler = null
      token.removeListener('cancel', handler)
    }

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
      detachCancel()
      activeRequest = null
      activeResponse = null
      resolve(outcome)
    }

    const settleReject = (rawError: unknown): void => {
      if (settled) return
      settled = true
      detachCancel()
      const error = toError(rawError)
      const req = activeRequest
      const res = activeResponse
      activeRequest = null
      activeResponse = null
      if (res) safeDestroy(res, log)
      if (req) safeAbort(req, log)
      void writeChain
        .catch(() => undefined)
        .then(() => closeHandle())
        .then(async () => {
          if (!ownsPart()) return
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

    const onCancel = (): void => {
      settleReject(createCancellationError(CancellationError))
    }
    setSupersede(onCancel)
    if (token.cancelled || !ownsPart()) {
      onCancel()
      return
    }
    cancelHandler = onCancel
    token.once('cancel', onCancel)

    const issue = (reqOptions: RequestOptions, currentUrl: URL, redirectCount: number): void => {
      if (settled) return
      if (token.cancelled || !ownsPart()) {
        settleReject(createCancellationError(CancellationError))
        return
      }

      let thisRequest: UpdaterRequest | null = null
      let requestSuperseded = false

      const rejectForRequest = (rawError: unknown): void => {
        if (requestSuperseded || (thisRequest !== null && activeRequest !== thisRequest)) return
        settleReject(
          token.cancelled || !ownsPart() ? createCancellationError(CancellationError) : rawError,
        )
      }

      const request = activeCancellation.run(token, () =>
        executor.createRequest(reqOptions, (response) => {
          if (
            settled ||
            requestSuperseded ||
            (thisRequest !== null && activeRequest !== thisRequest)
          ) {
            discardResponse(response, log)
            return
          }
          if (token.cancelled || !ownsPart()) {
            discardResponse(response, log)
            settleReject(createCancellationError(CancellationError))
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
            let nextUrl: URL
            try {
              nextUrl = new URL(location, currentUrl)
            } catch (error) {
              settleReject(error)
              return
            }
            requestSuperseded = true
            if (activeRequest === thisRequest) activeRequest = null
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
            activeCancellation.run(token, () => {
              issue(requestOptionsForUrl(nextUrl, nextHeaders), nextUrl, redirectCount + 1)
            })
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
            if (!ownsPart() || token.cancelled) {
              settleReject(createCancellationError(CancellationError))
              return
            }
            void removePartEntry(partPath, metaPath).then(
              () => {
                if (!ownsPart() || token.cancelled) {
                  settleReject(createCancellationError(CancellationError))
                  return
                }
                settleResolve({ kind: 'retry_from_zero', reason: decision.reason })
              },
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
          const incrementalHash = resumedFrom === 0 ? createHash(hashSpec.algorithm) : null
          const startedAt = now()
          let sessionBytes = 0

          if (sentRange && !isAppend) {
            log.info(
              `Updater source returned 200 OK for Range request on ${fileName}; restarting from byte 0`,
            )
          }

          response.on('error', (error: unknown) => {
            settleReject(
              token.cancelled || !ownsPart() ? createCancellationError(CancellationError) : error,
            )
          })

          response.on('aborted', () => {
            settleReject(
              token.cancelled || !ownsPart()
                ? createCancellationError(CancellationError)
                : new Error('Response aborted'),
            )
          })

          // Chain open and metadata setup onto writeChain so settleReject always waits for any
          // in-flight open/write before closing the FileHandle and never touches disk after takeover.
          writeChain = writeChain
            .then(async () => {
              if (settled || token.cancelled || !ownsPart()) return
              const opened = await openResumePartForWrite(
                partPath,
                isAppend ? 'append' : 'truncate',
              )
              if (settled || token.cancelled || !ownsPart()) {
                await opened.close().catch(() => undefined)
                return
              }
              if (isAppend) {
                await opened.truncate(resumedFrom)
              }
              handle = opened
              wroteBytes = resumedFrom
              if (settled || token.cancelled || !ownsPart()) {
                await closeHandle()
                return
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
            })
            .then(() => {
              if (settled || token.cancelled || !ownsPart()) return

              if (onProgress && total !== null && total > 0 && resumedFrom > 0) {
                onProgress({
                  total,
                  delta: 0,
                  transferred: resumedFrom,
                  percent: Math.min(99, (resumedFrom / total) * 100),
                  bytesPerSecond: 0,
                })
              }

              response.on('data', (rawChunk: Buffer | Uint8Array | string) => {
                if (settled || token.cancelled || !ownsPart()) return
                const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk
                if (chunk.byteLength === 0) return
                response.pause?.()
                writeChain = writeChain
                  .then(async () => {
                    if (settled || !handle || token.cancelled || !ownsPart()) return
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
                    if (
                      onProgress &&
                      total !== null &&
                      total > 0 &&
                      !settled &&
                      ownsPart() &&
                      !token.cancelled
                    ) {
                      const elapsedSec = Math.max(0.001, (now() - startedAt) / 1000)
                      onProgress({
                        total,
                        delta: chunk.byteLength,
                        transferred: bytes,
                        percent: Math.min(100, (bytes / total) * 100),
                        bytesPerSecond: Math.round(sessionBytes / elapsedSec),
                      })
                    }
                    if (!settled && !token.cancelled && ownsPart()) response.resume?.()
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
                    if (token.cancelled || !ownsPart()) {
                      throw createCancellationError(CancellationError)
                    }
                    await closeHandle()
                    if (settled) return
                    if (token.cancelled || !ownsPart()) {
                      throw createCancellationError(CancellationError)
                    }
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
                      if (activeMeta && ownsPart()) {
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
                    if (settled) return
                    if (token.cancelled || !ownsPart()) {
                      throw createCancellationError(CancellationError)
                    }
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
                    if (settled) return
                    if (token.cancelled || !ownsPart()) {
                      throw createCancellationError(CancellationError)
                    }
                    await mkdir(path.dirname(destination), { recursive: true })
                    if (settled) return
                    if (token.cancelled || !ownsPart()) {
                      throw createCancellationError(CancellationError)
                    }
                    await moveFile(partPath, destination)
                    await rm(metaPath, { force: true }).catch(() => undefined)
                    if (
                      onProgress &&
                      (total === null || bytes !== total) &&
                      !settled &&
                      ownsPart() &&
                      !token.cancelled
                    ) {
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
            })
            .catch((error: unknown) => {
              settleReject(error)
            })
        }),
      )

      thisRequest = request
      if (settled || token.cancelled || !ownsPart()) {
        requestSuperseded = true
        safeAbort(request, log)
        if (token.cancelled || !ownsPart()) {
          settleReject(createCancellationError(CancellationError))
        }
        return
      }
      if (!requestSuperseded) {
        activeRequest = request
      }

      activeCancellation.run(token, () => {
        executor.addErrorAndTimeoutHandlers(request, rejectForRequest, reqOptions.timeout)
        executor.addRedirectHandlers?.(
          request,
          reqOptions,
          rejectForRequest,
          redirectCount,
          (nextOpts) => {
            if (settled) return
            if (token.cancelled || !ownsPart()) {
              settleReject(createCancellationError(CancellationError))
              return
            }
            const nextProtocol = nextOpts.protocol ?? currentUrl.protocol
            const nextHost = nextOpts.hostname ?? currentUrl.hostname
            const nextPort = nextOpts.port ? `:${nextOpts.port}` : ''
            const nextPath = nextOpts.path ?? '/'
            let nextUrl: URL
            try {
              nextUrl = new URL(`${nextProtocol}//${nextHost}${nextPort}${nextPath}`)
            } catch (error) {
              settleReject(error)
              return
            }
            requestSuperseded = true
            if (activeRequest === thisRequest) activeRequest = null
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
            activeCancellation.run(token, () => {
              issue(requestOptionsForUrl(nextUrl, nextHeaders), nextUrl, redirectCount + 1)
            })
          },
        )
        request.end()
      })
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

  const CancellationError = guardOptions?.CancellationError
  const states = new WeakMap<UpdaterRequest, RequestState>()
  const tempFileOwners = new Map<string, number>()
  const attemptController: UpdaterAttemptController = {
    activeId: 0,
    activePromise: null,
    activeRecord: null,
    abandonCurrent() {
      if (this.activeRecord) {
        this.activeRecord.abandoned = true
      }
      this.activePromise = null
    },
  }
  updaterAttempts.set(target, attemptController)

  const isAbandonedOrSuperseded = (record: DownloadAttemptRecord): boolean =>
    record.abandoned || record.id !== attemptController.activeId

  const isStaleRecord = (record: DownloadAttemptRecord): boolean =>
    isAbandonedOrSuperseded(record) || record.token?.cancelled === true

  const isCurrentContextStale = (): boolean => {
    const ctx = activeDownloadAttempt.getStore()
    return ctx !== undefined && ctx.updater === target && isStaleRecord(ctx)
  }

  const isCurrentContextAbandoned = (): boolean => {
    const ctx = activeDownloadAttempt.getStore()
    return ctx !== undefined && ctx.updater === target && isAbandonedOrSuperseded(ctx)
  }

  const guardDownloadHelper = (helper: GuardableDownloadHelper | null | undefined): void => {
    if (!helper || guardedHelpers.has(helper)) return
    guardedHelpers.add(helper)
    const origClear = helper.clear
    if (typeof origClear === 'function') {
      helper.clear = async function () {
        if (isCurrentContextAbandoned()) {
          log.debug('Ignored pending cache clear from abandoned download attempt')
          return
        }
        return origClear.call(this)
      }
    }
    const origSetDownloadedFile = helper.setDownloadedFile
    if (typeof origSetDownloadedFile === 'function') {
      helper.setDownloadedFile = async function (...args: unknown[]) {
        if (isCurrentContextStale()) {
          log.debug('Ignored setDownloadedFile from cancelled or abandoned download attempt')
          return
        }
        return origSetDownloadedFile.call(this, ...args)
      }
    }
  }
  guardDownloadHelper(target.downloadedUpdateHelper)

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
    const token = activeCancellation.getStore() ?? null
    const state: RequestState = {
      reject: null,
      requestErrorHandlerAttached: false,
      pendingError: null,
      settled: false,
      superseded: false,
      requestClosed: false,
      response: null,
      responseFinished: false,
      token,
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

    // ClientRequest can emit 'close' before IncomingMessage arrives or while it is still
    // streaming; only release cancellation once the request or response has reached a terminal state.
    request.once('close', () => {
      state.requestClosed = true
      if (state.settled || state.superseded || state.responseFinished) {
        cleanupCancel(state)
      }
    })

    if (token) {
      const cancelRequest = (): void => {
        if (state.responseFinished || state.superseded || state.settled) return
        state.superseded = true
        cleanupCancel(state)
        const cancelError = createCancellationError(CancellationError)
        if (state.reject) {
          state.settled = true
          state.reject(cancelError)
        } else {
          state.pendingError = cancelError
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
          if (!state.settled) {
            const cancelError = createCancellationError(CancellationError)
            if (state.reject) {
              state.settled = true
              state.reject(cancelError)
            } else {
              state.pendingError = cancelError
            }
          }
          safeAbort(request, log)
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
      const token = state?.token ?? activeCancellation.getStore() ?? null
      if (state) {
        // ElectronHttpExecutor aborts the pre-redirect request inside its 'redirect' listener;
        // mark it superseded first so any ERR_ABORTED / ERR_CONNECTION_RESET it emits cannot reject
        // the follow-up request sharing `reject`.
        request.on('redirect', () => {
          state.superseded = true
          cleanupCancel(state)
        })
      }
      const wrappedHandler = token
        ? (nextOptions: RequestOptions) => {
            if (token.cancelled) {
              reject(createCancellationError(CancellationError))
              return
            }
            activeCancellation.run(token, () => handler(nextOptions))
          }
        : handler
      return origAddRedirectHandlers.call(
        this,
        request,
        options,
        reject,
        redirectCount,
        wrappedHandler,
      )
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
        CancellationError,
        log,
      })
    }
  }

  const origGetOrCreateDownloadHelper = target.getOrCreateDownloadHelper
  if (typeof origGetOrCreateDownloadHelper === 'function') {
    target.getOrCreateDownloadHelper = async function () {
      const helper = await origGetOrCreateDownloadHelper.call(this)
      guardDownloadHelper(helper)
      return helper
    }
  }

  const origDispatchError = target.dispatchError
  if (typeof origDispatchError === 'function') {
    target.dispatchError = function (error: Error) {
      if (isCurrentContextStale()) {
        log.debug(
          `Ignored late updater error from cancelled or superseded attempt: ${errorMessage(error)}`,
        )
        return
      }
      return origDispatchError.call(this, error)
    }
  }

  const origDispatchUpdateDownloaded = target.dispatchUpdateDownloaded
  if (typeof origDispatchUpdateDownloaded === 'function') {
    target.dispatchUpdateDownloaded = function (event: unknown) {
      if (isCurrentContextStale()) {
        log.debug('Ignored late update-downloaded from cancelled or superseded attempt')
        return
      }
      return origDispatchUpdateDownloaded.call(this, event)
    }
  }

  const origExecuteDownload = target.executeDownload
  if (typeof origExecuteDownload === 'function') {
    target.executeDownload = function (taskOptions) {
      const record = activeDownloadAttempt.getStore()
      if (!record || record.updater !== target) {
        return origExecuteDownload.call(this, taskOptions)
      }
      if (isAbandonedOrSuperseded(record)) {
        return Promise.reject(createCancellationError(CancellationError))
      }
      let settledByAbandon = false
      let settleAbandoned: ((error: Error) => void) | null = null
      const abandonedPromise = new Promise<never>((_resolve, reject) => {
        settleAbandoned = reject
      })
      // Avoid unhandled rejections if innerPromise settles first or races with abandonment.
      abandonedPromise.catch(() => undefined)

      const abortAbandoned = (): Promise<never> => {
        if (!settledByAbandon) {
          settledByAbandon = true
          const reject = settleAbandoned
          settleAbandoned = null
          reject?.(createCancellationError(CancellationError))
        }
        // Keep the inner AppUpdater.executeDownload paused so it cannot rename over or unlink
        // pending/<installer> belonging to a newer attempt; the outer race settles immediately.
        return new Promise<never>(() => {})
      }

      const wrappedOptions: GuardableExecuteDownloadTaskOptions = { ...taskOptions }
      const origTask = taskOptions.task
      if (typeof origTask === 'function') {
        wrappedOptions.task = async (
          destinationFile,
          downloadOptions,
          packageFile,
          removeTempDirIfAny,
        ) => {
          tempFileOwners.set(destinationFile, record.id)
          const releaseTempOwnership = (): void => {
            if (tempFileOwners.get(destinationFile) === record.id) {
              tempFileOwners.delete(destinationFile)
            }
          }
          const cleanupOwnedTempFile = async (): Promise<void> => {
            if (tempFileOwners.get(destinationFile) !== record.id) return
            tempFileOwners.delete(destinationFile)
            await rm(destinationFile, { force: true }).catch(() => undefined)
          }
          const guardedRemove = async (): Promise<void> => {
            if (isAbandonedOrSuperseded(record)) return
            await removeTempDirIfAny()
          }
          const origOnProgress = downloadOptions.onProgress
          if (origOnProgress) {
            downloadOptions.onProgress = (progress) => {
              if (isStaleRecord(record)) return
              origOnProgress(progress)
            }
          }
          try {
            await origTask(destinationFile, downloadOptions, packageFile, guardedRemove)
          } catch (error) {
            if (isAbandonedOrSuperseded(record)) {
              // Remove only this attempt's temp file (if not reclaimed by a newer attempt) and
              // settle the outer promise before AppUpdater.executeDownload runs removeFileIfAny().
              await cleanupOwnedTempFile()
              return await abortAbandoned()
            }
            releaseTempOwnership()
            if (record.token?.cancelled) {
              throw createCancellationError(CancellationError)
            }
            throw error
          }
          if (isAbandonedOrSuperseded(record)) {
            // Do not allow an abandoned attempt to rename over pending/<installer> or emit ready.
            await cleanupOwnedTempFile()
            return await abortAbandoned()
          }
          if (record.token?.cancelled) {
            await cleanupOwnedTempFile()
            throw createCancellationError(CancellationError)
          }
          releaseTempOwnership()
        }
      }
      const origDone = taskOptions.done
      if (typeof origDone === 'function') {
        wrappedOptions.done = async (event) => {
          if (isAbandonedOrSuperseded(record)) {
            return await abortAbandoned()
          }
          if (record.token?.cancelled) {
            throw createCancellationError(CancellationError)
          }
          const result = await origDone(event)
          if (isAbandonedOrSuperseded(record)) {
            return await abortAbandoned()
          }
          return result
        }
      }
      const innerPromise = origExecuteDownload.call(this, wrappedOptions)
      innerPromise.then(
        () => {
          settleAbandoned = null
        },
        () => {
          settleAbandoned = null
        },
      )
      return Promise.race([innerPromise, abandonedPromise]).then((result) => {
        if (isAbandonedOrSuperseded(record)) {
          throw createCancellationError(CancellationError)
        }
        return result
      })
    }
  }

  const origDownloadUpdate = target.downloadUpdate
  if (typeof origDownloadUpdate === 'function') {
    target.downloadUpdate = function (cancellationToken?: CancellationToken) {
      const attemptId = ++attemptController.activeId
      const record: DownloadAttemptRecord = {
        updater: target,
        id: attemptId,
        token: cancellationToken ?? null,
        abandoned: false,
      }
      attemptController.activeRecord = record

      const promise = activeDownloadAttempt.run(record, () =>
        cancellationToken
          ? activeCancellation.run(cancellationToken, () =>
              origDownloadUpdate.call(this, cancellationToken),
            )
          : origDownloadUpdate.call(this),
      )
      // electron-updater >= 6.8.11 stores the raw doDownloadUpdate() promise on
      // `updater.downloadPromise` and returns a derived `.then(toDownloadedFilesArray)` promise.
      // Track the internal slot so restoring it after an abandoned attempt's finally() preserves
      // the exact promise shape AppUpdater expects.
      const internalPromise: Promise<unknown> = target.downloadPromise ?? promise
      attemptController.activePromise = internalPromise

      const onSettle = (): void => {
        if (attemptController.activeId !== attemptId) {
          // If an abandoned earlier attempt's finally() nulled downloadPromise while a newer
          // attempt is running, restore the active attempt's promise reference.
          if (attemptController.activePromise && target.downloadPromise === null) {
            target.downloadPromise = attemptController.activePromise
          }
        } else if (attemptController.activePromise === internalPromise) {
          attemptController.activePromise = null
        }
      }
      void internalPromise.then(onSettle, onSettle)
      if (internalPromise !== promise) {
        void promise.then(onSettle, onSettle)
      }

      return promise
    }
  }
}
