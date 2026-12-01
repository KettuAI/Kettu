// Guards electron-updater's ElectronHttpExecutor against unhandled EventEmitter 'error' events
// from Electron's net.request (ClientRequest / IncomingMessage) and wires CancellationToken
// aborts through to in-flight requests, including differential blockmap range downloads.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:http'
import type { AppUpdater, CancellationToken } from 'electron-updater'
import type { Logger } from './log'
import { errorMessage } from './update-state'

export interface UpdaterResponse extends EventEmitter {
  statusCode?: number
  destroy?(error?: Error): void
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

/**
 * Wraps an AppUpdater's httpExecutor and downloadUpdate so every Electron net.request
 * (ClientRequest) and its IncomingMessage always carry an 'error' listener, late errors after
 * redirects or cancellations are absorbed, and active CancellationTokens abort in-flight requests
 * (including differential blockmap downloads).
 */
export function guardUpdaterHttpExecutor(
  updater: AppUpdater | GuardableUpdater,
  log: Logger,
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
