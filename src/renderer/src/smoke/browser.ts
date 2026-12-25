// Shared Chromium launcher and bounded teardown for smoke tests that open a real browser.
import type { ChildProcess } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { chromium, type Browser, type BrowserServer } from 'playwright-core'

export const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((path) => existsSync(path))

export const SMOKE_CLEANUP_TIMEOUT_MS = 30_000
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
export const DEFAULT_KILL_TIMEOUT_MS = 5_000
export const DEFAULT_SERVER_TIMEOUT_MS = 5_000

export interface BrowserProcessHandle {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: ChildProcess['signalCode']
  once(event: 'exit', listener: () => void): unknown
  off?(event: 'exit', listener: () => void): unknown
  removeListener?(event: 'exit', listener: () => void): unknown
  kill(signal?: Parameters<ChildProcess['kill']>[0]): boolean
}

export interface SmokeBrowserClient {
  close(): Promise<void>
}

export interface SmokeBrowserServer {
  close(): Promise<void>
  kill(): Promise<void>
  process(): BrowserProcessHandle | null
}

export interface SmokePreviewServer {
  close(): Promise<void>
  httpServer?: object | null
}

export interface SmokeBrowserHandle {
  browser: Browser
  browserServer: BrowserServer
}

export interface CloseSmokeBrowserInput {
  browser?: SmokeBrowserClient
  browserServer?: SmokeBrowserServer
  server?: SmokePreviewServer
  dir?: string
  closeTimeoutMs?: number
  killTimeoutMs?: number
  serverTimeoutMs?: number
}

type Settled = { kind: 'resolved' } | { kind: 'rejected'; error: unknown } | { kind: 'timeout' }

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

function safeCall(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return Promise.resolve(fn())
  } catch (error) {
    return Promise.reject(error)
  }
}

function settleWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<Settled> {
  return new Promise((resolve) => {
    let done = false
    const finish = (result: Settled): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    unrefTimer(timer)
    promise.then(
      () => finish({ kind: 'resolved' }),
      (error: unknown) => finish({ kind: 'rejected', error }),
    )
  })
}

function hasExited(proc: BrowserProcessHandle): boolean {
  return proc.exitCode !== null || proc.signalCode !== null
}

function removeExitListener(proc: BrowserProcessHandle, listener: () => void): void {
  if (proc.off) proc.off('exit', listener)
  else proc.removeListener?.('exit', listener)
}

function watchProcessExit(
  proc: BrowserProcessHandle,
  timeoutMs: number,
): { promise: Promise<boolean>; dispose: () => void } {
  if (hasExited(proc)) {
    return { promise: Promise.resolve(true), dispose: () => {} }
  }
  let done = false
  let resolvePromise!: (exited: boolean) => void
  let timer: ReturnType<typeof setTimeout> | undefined
  const onExit = (): void => {
    if (done) return
    done = true
    if (timer !== undefined) clearTimeout(timer)
    resolvePromise(true)
  }
  const promise = new Promise<boolean>((resolve) => {
    resolvePromise = resolve
    timer = setTimeout(() => {
      if (done) return
      done = true
      removeExitListener(proc, onExit)
      resolve(hasExited(proc))
    }, timeoutMs)
    unrefTimer(timer)
    proc.once('exit', onExit)
  })
  const dispose = (): void => {
    if (done) return
    done = true
    if (timer !== undefined) clearTimeout(timer)
    removeExitListener(proc, onExit)
    resolvePromise(hasExited(proc))
  }
  return { promise, dispose }
}

/**
 * Launches Chromium via Playwright's server mode so teardown keeps a direct handle to the
 * spawned browser process instead of looking up processes by name.
 */
export async function launchSmokeBrowser(executablePath: string): Promise<SmokeBrowserHandle> {
  const browserServer = await chromium.launchServer({ executablePath, host: '127.0.0.1' })
  try {
    const browser = await chromium.connect(browserServer.wsEndpoint())
    return { browser, browserServer }
  } catch (error) {
    await closeSmokeBrowser({ browserServer }).catch(() => {})
    throw error
  }
}

async function closeBrowser(
  browser: SmokeBrowserClient | undefined,
  browserServer: SmokeBrowserServer | undefined,
  closeTimeoutMs: number,
  killTimeoutMs: number,
): Promise<void> {
  const clientClose = browser ? safeCall(() => browser.close()).catch(() => {}) : undefined
  if (!browserServer) {
    if (clientClose) await settleWithTimeout(clientClose, closeTimeoutMs)
    return
  }

  const proc = browserServer.process()
  const graceful = clientClose
    ? Promise.all([clientClose, safeCall(() => browserServer.close())])
    : safeCall(() => browserServer.close())

  const closeResult = await settleWithTimeout(graceful, closeTimeoutMs)

  if (closeResult.kind === 'resolved' && (!proc || hasExited(proc))) return
  if (proc && hasExited(proc)) return

  const exitWait = proc ? watchProcessExit(proc, killTimeoutMs) : null
  let killError: unknown = null
  const killResult = await settleWithTimeout(
    safeCall(() => browserServer.kill()),
    killTimeoutMs,
  )
  if (killResult.kind === 'rejected') killError = killResult.error

  if (proc && !hasExited(proc)) {
    let directKillError: unknown = null
    try {
      proc.kill('SIGKILL')
    } catch (error) {
      directKillError = error
      killError ??= error
    }
    if (!hasExited(proc)) {
      if (directKillError && killResult.kind === 'rejected') {
        exitWait?.dispose()
      } else if (killResult.kind !== 'timeout') {
        await exitWait?.promise
      } else {
        exitWait?.dispose()
        const grace = watchProcessExit(proc, Math.min(killTimeoutMs, 1_000))
        await grace.promise
      }
    } else {
      exitWait?.dispose()
    }
  } else {
    exitWait?.dispose()
  }

  if (proc) {
    if (!hasExited(proc)) {
      throw new Error(
        `Browser process${proc.pid !== undefined ? ` (pid ${proc.pid})` : ''} did not exit during test cleanup`,
        killError ? { cause: killError } : undefined,
      )
    }
    return
  }

  if (killResult.kind !== 'resolved') {
    throw new Error(
      'Browser did not exit during test cleanup',
      killError ? { cause: killError } : undefined,
    )
  }
}

function closeServerConnections(httpServer: object | null | undefined): void {
  if (httpServer && 'closeAllConnections' in httpServer) {
    ;(httpServer as { closeAllConnections?: () => void }).closeAllConnections?.()
  }
}

async function closeServer(
  server: SmokePreviewServer | undefined,
  timeoutMs: number,
): Promise<void> {
  if (!server) return
  const result = await settleWithTimeout(
    safeCall(() => server.close()),
    timeoutMs,
  )
  if (result.kind === 'timeout') {
    closeServerConnections(server.httpServer)
  }
}

/**
 * Closes the browser and Vite preview server concurrently with bounded waits. Slow teardown does
 * not fail the test run, while a browser process that fails to exit after force-kill does.
 */
export async function closeSmokeBrowser({
  browser,
  browserServer,
  server,
  dir,
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
  killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  serverTimeoutMs = DEFAULT_SERVER_TIMEOUT_MS,
}: CloseSmokeBrowserInput): Promise<void> {
  try {
    const [browserResult] = await Promise.allSettled([
      closeBrowser(browser, browserServer, closeTimeoutMs, killTimeoutMs),
      closeServer(server, serverTimeoutMs),
    ])
    if (browserResult.status === 'rejected') throw browserResult.reason
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
