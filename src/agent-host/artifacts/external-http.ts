// Loopback HTTP listener for external Kettu MCP clients with bounded `EADDRINUSE` recovery,
// following the same backoff schedule as direct connections.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { PORT_IN_USE_RETRY_DELAYS_MS } from '@shared/port-retry'
import type { LogFn } from '../storage'

export interface ExternalHttpListenerOptions {
  log: LogFn
  handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>
  refuse(res: http.ServerResponse, status: number, message: string): void
  /** Chains a background retry onto the caller's configuration serializer. */
  schedule(task: () => Promise<void>): void
  /** Called once a background retry succeeds after an initial `EADDRINUSE` failure. */
  onRecovered?(): void
  /** Backoff delays (ms) for retrying transient `EADDRINUSE` binds. */
  retryDelaysMs?: readonly number[]
}

export class ExternalHttpListener {
  private server: http.Server | null = null
  private listeningPort: number | null = null
  private lastError: string | null = null
  private stopped = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempt = 0
  private retryGeneration = 0

  constructor(private readonly options: ExternalHttpListenerOptions) {}

  get active(): boolean {
    return this.server !== null
  }

  get port(): number | null {
    return this.listeningPort
  }

  get error(): string | null {
    return this.lastError
  }

  /** Marks the listener ready to accept start requests after a prior `shutdown()`. */
  reset(): void {
    this.stopped = false
  }

  /** Starts a fresh configuration generation, cancelling any pending `EADDRINUSE` retry. */
  beginGeneration(): number {
    const generation = ++this.retryGeneration
    this.clearRetryTimer()
    this.retryAttempt = 0
    return generation
  }

  isStale(generation: number): boolean {
    return this.stopped || generation !== this.retryGeneration
  }

  clearError(): void {
    this.lastError = null
  }

  /** Stops the HTTP server without marking the listener permanently shut down. */
  async stop(): Promise<void> {
    this.clearRetryTimer()
    const server = this.server
    this.server = null
    this.listeningPort = null
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** Permanently stops listening and cancels every pending retry timer. */
  async shutdown(): Promise<void> {
    this.stopped = true
    this.retryGeneration++
    await this.stop()
  }

  /** Binds `127.0.0.1:<port>` and schedules bounded retries on `EADDRINUSE` for fixed ports. */
  async listen(
    port: number,
    generation: number,
    shouldRetry: () => boolean,
    isRetry = false,
  ): Promise<void> {
    if (this.isStale(generation)) return
    const server = http.createServer((req, res) => {
      this.options.handle(req, res).catch((error: unknown) => {
        this.options.log('error', `The external MCP service failed: ${(error as Error).message}`)
        if (!res.headersSent) this.options.refuse(res, 500, 'The external MCP service failed')
        else res.destroy()
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      if (this.isStale(generation)) return
      const code = (error as NodeJS.ErrnoException).code
      const inUse = code === 'EADDRINUSE' && port > 0
      const message = inUse
        ? `Port ${port} is already in use on 127.0.0.1`
        : (error as Error).message
      const shouldLog = !isRetry || this.lastError !== message
      this.lastError = message
      this.listeningPort = null
      if (shouldLog) {
        this.options.log('warn', `External MCP HTTP server cannot listen: ${this.lastError}`)
      }
      if (inUse) {
        this.scheduleRetry(port, generation, shouldRetry)
      } else {
        this.retryAttempt = 0
      }
      return
    }
    if (this.isStale(generation)) {
      server.close()
      return
    }
    this.lastError = null
    this.retryAttempt = 0
    this.clearRetryTimer()
    server.on('error', (error) => {
      this.options.log('error', `The external MCP service: ${error.message}`)
    })
    server.unref()
    this.server = server
    this.listeningPort = (server.address() as AddressInfo).port
    if (isRetry) {
      this.options.log(
        'info',
        `External MCP HTTP server is now listening on 127.0.0.1:${this.listeningPort}`,
      )
      this.options.onRecovered?.()
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private scheduleRetry(port: number, generation: number, shouldRetry: () => boolean): void {
    const delays = this.options.retryDelaysMs ?? PORT_IN_USE_RETRY_DELAYS_MS
    if (this.isStale(generation) || this.retryAttempt >= delays.length) return
    const delayMs = delays[this.retryAttempt++]!
    this.clearRetryTimer()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.isStale(generation)) return
      this.options.schedule(async () => {
        if (this.isStale(generation) || this.server !== null || !shouldRetry()) return
        await this.listen(port, generation, shouldRetry, true)
      })
    }, delayMs)
    this.retryTimer.unref?.()
  }
}
