import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http, { type RequestOptions } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BaseUpdater, CancellationToken } from 'electron-updater'
import type { DownloadUpdateOptions } from 'electron-updater/out/AppUpdater'
import { GenericDifferentialDownloader } from 'electron-updater/out/differentialDownloader/GenericDifferentialDownloader'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor'
import type { Logger } from './log'
import {
  abandonUpdaterDownloadAttempt,
  guardUpdaterHttpExecutor,
  isCancellationError,
  type GuardableUpdater,
  type UpdaterDownloadProgress,
  type UpdaterHttpExecutor,
  type UpdaterRequest,
  type UpdaterResponse,
} from './update-http'
import { partFilePaths, readPartMeta, writePartMeta } from './update-range-resume'

const requireFromUpdater = createRequire(createRequire(import.meta.url).resolve('electron-updater'))
const { CancellationError } = requireFromUpdater('builder-util-runtime') as {
  CancellationError: new () => Error
}

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} }

/** Minimal Electron IncomingMessage stand-in backed by a PassThrough stream. */
class FakeIncomingMessage extends PassThrough implements UpdaterResponse {
  statusCode: number
  statusMessage: string
  headers: Record<string, string | string[]>

  constructor(
    statusCode: number,
    headers: Record<string, string | string[]> = {},
    statusMessage = 'OK',
  ) {
    super()
    this.statusCode = statusCode
    this.statusMessage = statusMessage
    this.headers = headers
  }
}

/** Minimal Electron ClientRequest stand-in that records abort/end and emits network events. */
class FakeClientRequest extends EventEmitter implements UpdaterRequest {
  aborted = false
  ended = false
  abortCount = 0
  onAbort?: () => void

  constructor(readonly options: RequestOptions) {
    super()
  }

  abort(): void {
    this.aborted = true
    this.abortCount++
    this.onAbort?.()
  }

  end(): void {
    this.ended = true
  }

  respond(response: FakeIncomingMessage): void {
    this.emit('response', response)
  }

  redirect(statusCode: number, method: string, url: string): void {
    this.emit('redirect', statusCode, method, url)
  }
}

/**
 * Real ElectronHttpExecutor with only createRequest overridden so tests exercise
 * builder-util-runtime's real doDownload / addErrorAndTimeoutHandlers / addRedirectHandlers
 * and electron-updater's real GenericDifferentialDownloader / multipleRangeDownloader.
 */
class TestElectronHttpExecutor extends ElectronHttpExecutor {
  readonly requests: FakeClientRequest[] = []

  constructor(private readonly onCreate?: (request: FakeClientRequest) => void) {
    super()
  }

  override createRequest(
    options: RequestOptions,
    callback: (response: FakeIncomingMessage) => void,
  ): Electron.ClientRequest {
    const request = new FakeClientRequest(options)
    request.on('response', callback)
    this.requests.push(request)
    this.onCreate?.(request)
    return request as unknown as Electron.ClientRequest
  }
}

function sha512Base64(data: Buffer): string {
  return createHash('sha512').update(data).digest('base64')
}

function blockHash(data: Buffer): string {
  return createHash('sha256').update(data).digest('base64')
}

describe('guardUpdaterHttpExecutor', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'kettu-update-http-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  function makeUpdater(executor: TestElectronHttpExecutor): GuardableUpdater {
    return {
      httpExecutor: executor as unknown as UpdaterHttpExecutor,
      downloadUpdate: async (token?: CancellationToken) => {
        // Test helper overridden per test when exercising differential downloads.
        void token
        return []
      },
    }
  }

  async function buildDifferentialFixture() {
    // 4 blocks: block 0 and block 2 differ (two non-adjacent DOWNLOAD ranges -> partCount = 2 > 1),
    // which exercises electron-updater's multipleRangeDownloader multipart/byteranges path.
    const oldBlocks = [
      Buffer.from('OLD_BLOCK_000000'),
      Buffer.from('SAME_BLOCK_11111'),
      Buffer.from('OLD_BLOCK_222222'),
      Buffer.from('SAME_BLOCK_33333'),
    ]
    const newBlocks = [
      Buffer.from('NEW_BLOCK_000000'),
      Buffer.from('SAME_BLOCK_11111'),
      Buffer.from('NEW_BLOCK_222222'),
      Buffer.from('SAME_BLOCK_33333'),
    ]
    const oldBytes = Buffer.concat(oldBlocks)
    const newBytes = Buffer.concat(newBlocks)
    const oldFile = join(workDir, 'old.zip')
    const newFile = join(workDir, 'new.zip')
    await writeFile(oldFile, oldBytes)

    const oldBlockMap = {
      version: '2' as const,
      files: [
        {
          name: 'file',
          offset: 0,
          checksums: oldBlocks.map(blockHash),
          sizes: oldBlocks.map((b) => b.length),
        },
      ],
    }
    const newBlockMap = {
      version: '2' as const,
      files: [
        {
          name: 'file',
          offset: 0,
          checksums: newBlocks.map(blockHash),
          sizes: newBlocks.map((b) => b.length),
        },
      ],
    }
    return {
      oldFile,
      newFile,
      oldBlockMap,
      newBlockMap,
      fileInfo: {
        url: 'Kettu-0.1.25-arm64-mac.zip',
        size: newBytes.length,
        sha512: sha512Base64(newBytes),
      },
    }
  }

  it('catches response net::ERR_CONNECTION_RESET during multi-range differential download without throwing uncaught', async () => {
    const fixture = await buildDifferentialFixture()
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(206, {
          'content-type': 'multipart/byteranges; boundary=KETTU_BOUNDARY',
        })
        request.respond(response)
        response.write('--KETTU_BOUNDARY\r\nContent-Range: bytes 0-15/64\r\n\r\nNEW_')
        // Simulate Electron's SimpleURLLoaderWrapper emitting ERR_CONNECTION_RESET mid-stream.
        response.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      })
    })
    const updater = makeUpdater(executor)
    guardUpdaterHttpExecutor(updater, quiet)

    const token = new CancellationToken()
    const downloader = new GenericDifferentialDownloader(fixture.fileInfo, executor, {
      newUrl: new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
      oldFile: fixture.oldFile,
      newFile: fixture.newFile,
      isUseMultipleRangeRequest: true,
      requestHeaders: {},
      cancellationToken: token,
      logger: quiet,
    })

    await expect(downloader.download(fixture.oldBlockMap, fixture.newBlockMap)).rejects.toThrow(
      'net::ERR_CONNECTION_RESET',
    )
  })

  it('swallows response net::ERR_CONNECTION_RESET after an HTTP error status early return in doDownload', async () => {
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(503, {}, 'Service Unavailable')
        request.respond(response)
        // doDownload returned early before attaching response.on('error'); a subsequent reset must
        // not escape as an uncaught exception.
        response.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    await expect(
      executor.downloadToBuffer(new URL('https://download.kettu.sh/latest-mac.yml'), {
        cancellationToken: token,
      }),
    ).rejects.toThrow(/status 503/)
  })

  it('ignores late net::ERR_CONNECTION_RESET and net::ERR_ABORTED from a redirected request after abort', async () => {
    const executor = new TestElectronHttpExecutor((request) => {
      const index = executor.requests.length
      queueMicrotask(() => {
        if (index === 1) {
          // Simulate Electron emitting an error when ElectronHttpExecutor aborts the pre-redirect
          // request inside its redirect handler.
          request.onAbort = () => {
            request.emit('error', new Error('net::ERR_ABORTED'))
            queueMicrotask(() => {
              request.emit('error', new Error('net::ERR_CONNECTION_RESET'))
            })
          }
          request.redirect(302, 'GET', 'https://cdn.kettu.sh/release/latest-mac.yml')
          return
        }
        const response = new FakeIncomingMessage(200)
        request.respond(response)
        response.end(Buffer.from('version: 0.1.25\n'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    const body = await executor.downloadToBuffer(
      new URL('https://download.kettu.sh/latest-mac.yml'),
      { cancellationToken: token },
    )
    expect(body.toString('utf8')).toBe('version: 0.1.25\n')
    expect(executor.requests).toHaveLength(2)
    expect(executor.requests[0]!.aborted).toBe(true)
  })

  it('aborts an in-flight doDownload request on stall/cancellation and swallows late reset errors', async () => {
    let activeResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(200)
        activeResponse = response
        request.respond(response)
        response.write(Buffer.from('partial'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    const download = executor.downloadToBuffer(
      new URL('https://download.kettu.sh/download/v0.1.25/update.zip'),
      { cancellationToken: token },
    )

    // Wait until response has started streaming and stalled.
    await vi.waitFor(
      () => {
        expect(executor.requests).toHaveLength(1)
        expect(activeResponse).not.toBeNull()
      },
      { timeout: 10_000 },
    )
    const request = executor.requests[0]!

    token.cancel()
    await expect(download).rejects.toThrow('cancelled')
    expect(request.aborted).toBe(true)

    // Late errors emitted after cancel/abort must never become uncaught exceptions.
    expect(() => {
      activeResponse!.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      request.emit('error', new Error('net::ERR_ABORTED'))
    }).not.toThrow()
  })

  it('aborts an in-flight multi-range differential download when downloadUpdate cancellation fires', async () => {
    const fixture = await buildDifferentialFixture()
    let activeResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(206, {
          'content-type': 'multipart/byteranges; boundary=KETTU_BOUNDARY',
        })
        activeResponse = response
        request.respond(response)
        response.write('--KETTU_BOUNDARY\r\nContent-Range: bytes 0-15/64\r\n\r\nNEW_')
        // Stall: never finish streaming.
      })
    })

    const updater: GuardableUpdater = {
      httpExecutor: executor as unknown as UpdaterHttpExecutor,
      downloadUpdate: async (token?: CancellationToken) => {
        const downloader = new GenericDifferentialDownloader(fixture.fileInfo, executor, {
          newUrl: new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
          oldFile: fixture.oldFile,
          newFile: fixture.newFile,
          isUseMultipleRangeRequest: true,
          requestHeaders: {},
          cancellationToken: token ?? new CancellationToken(),
          logger: quiet,
        })
        await downloader.download(fixture.oldBlockMap, fixture.newBlockMap)
        return [fixture.newFile]
      },
    }
    guardUpdaterHttpExecutor(updater, quiet)

    const attempt = new CancellationToken()
    const download = updater.downloadUpdate!(attempt)

    await vi.waitFor(
      () => {
        expect(executor.requests).toHaveLength(1)
        expect(activeResponse).not.toBeNull()
      },
      { timeout: 10_000 },
    )
    const request = executor.requests[0]!

    attempt.cancel()
    await expect(download).rejects.toThrow(/cancel/i)
    expect(request.aborted).toBe(true)

    // Subsequent reset/abort errors on the cancelled streams must be absorbed silently.
    expect(() => {
      activeResponse!.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      request.emit('error', new Error('net::ERR_ABORTED'))
    }).not.toThrow()
  })

  it('absorbs errors emitted on a request before addErrorAndTimeoutHandlers attaches and delivers them once it does', async () => {
    const executor = new TestElectronHttpExecutor()
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const request = executor.createRequest({ hostname: 'download.kettu.sh', path: '/a' }, () => {})
    expect(() => {
      request.emit('error', new Error('net::ERR_CONNECTION_RESET'))
    }).not.toThrow()

    const forwarded = await new Promise<Error>((resolve) => {
      executor.addErrorAndTimeoutHandlers(request, resolve)
    })
    expect(forwarded.message).toBe('net::ERR_CONNECTION_RESET')
  })

  it('is idempotent when called more than once on the same updater', async () => {
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        request.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      })
    })
    const updater = makeUpdater(executor)
    guardUpdaterHttpExecutor(updater, quiet)
    guardUpdaterHttpExecutor(updater, quiet)

    const errors: Error[] = []
    const request = executor.createRequest({ hostname: 'download.kettu.sh', path: '/b' }, () => {})
    executor.addErrorAndTimeoutHandlers(request, (err) => errors.push(err))
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 10_000 })
    expect(errors[0]!.message).toBe('net::ERR_CONNECTION_RESET')
  })

  it('swallows response net::ERR_CONNECTION_RESET after a 404 early return in doApiRequest', async () => {
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(404, {}, 'Not Found')
        request.respond(response)
        response.emit('error', new Error('net::ERR_CONNECTION_RESET'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    await expect(
      executor.request({ hostname: 'download.kettu.sh', path: '/missing' }, token),
    ).rejects.toThrow(/404/)
  })

  it('allows fallback to a full download after differential download fails with net::ERR_CONNECTION_RESET', async () => {
    const fixture = await buildDifferentialFixture()
    let call = 0
    const executor = new TestElectronHttpExecutor((request) => {
      call++
      queueMicrotask(() => {
        if (call === 1) {
          const response = new FakeIncomingMessage(206, {
            'content-type': 'multipart/byteranges; boundary=KETTU_BOUNDARY',
          })
          request.respond(response)
          response.write('--KETTU_BOUNDARY\r\nContent-Range: bytes 0-15/64\r\n\r\nNEW_')
          response.emit('error', new Error('net::ERR_CONNECTION_RESET'))
          return
        }
        const response = new FakeIncomingMessage(200)
        request.respond(response)
        response.end(Buffer.from('full-installer-bytes'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    const downloader = new GenericDifferentialDownloader(fixture.fileInfo, executor, {
      newUrl: new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
      oldFile: fixture.oldFile,
      newFile: fixture.newFile,
      isUseMultipleRangeRequest: true,
      requestHeaders: {},
      cancellationToken: token,
      logger: quiet,
    })

    let fellBack = false
    try {
      await downloader.download(fixture.oldBlockMap, fixture.newBlockMap)
    } catch {
      fellBack = true
    }
    expect(fellBack).toBe(true)

    const full = await executor.downloadToBuffer(
      new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
      { cancellationToken: token },
    )
    expect(full.toString('utf8')).toBe('full-installer-bytes')
  })

  it('aborts and rejects a request created under an already-cancelled download token', async () => {
    const executor = new TestElectronHttpExecutor()
    let rejected: Error | null = null
    const updater: GuardableUpdater = {
      httpExecutor: executor as unknown as UpdaterHttpExecutor,
      downloadUpdate: async (token?: CancellationToken) => {
        void token
        await new Promise<void>((_, reject) => {
          const request = executor.createRequest(
            { hostname: 'download.kettu.sh', path: '/range' },
            () => {},
          )
          executor.addErrorAndTimeoutHandlers(request, (err) => {
            rejected = err
            reject(err)
          })
          request.end()
        })
        return []
      },
    }
    guardUpdaterHttpExecutor(updater, quiet)

    const token = new CancellationToken()
    token.cancel()

    await expect(updater.downloadUpdate!(token)).rejects.toThrow(/cancel/i)
    expect(rejected).not.toBeNull()
    expect(executor.requests).toHaveLength(1)
    expect(executor.requests[0]!.aborted).toBe(true)
    expect(() => {
      executor.requests[0]!.emit('error', new Error('net::ERR_CONNECTION_RESET'))
    }).not.toThrow()
  })

  it('still delivers response errors and cancellation when ClientRequest closes while response is streaming', async () => {
    const fixture = await buildDifferentialFixture()
    let activeResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(206, {
          'content-type': 'multipart/byteranges; boundary=KETTU_BOUNDARY',
        })
        activeResponse = response
        request.respond(response)
        response.write('--KETTU_BOUNDARY\r\nContent-Range: bytes 0-15/64\r\n\r\nNEW_')
        // Electron's ClientRequest can emit 'close' before IncomingMessage finishes streaming.
        request.emit('close')
      })
    })
    const updater: GuardableUpdater = {
      httpExecutor: executor as unknown as UpdaterHttpExecutor,
      downloadUpdate: async (token?: CancellationToken) => {
        const downloader = new GenericDifferentialDownloader(fixture.fileInfo, executor, {
          newUrl: new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
          oldFile: fixture.oldFile,
          newFile: fixture.newFile,
          isUseMultipleRangeRequest: true,
          requestHeaders: {},
          cancellationToken: token ?? new CancellationToken(),
          logger: quiet,
        })
        await downloader.download(fixture.oldBlockMap, fixture.newBlockMap)
        return [fixture.newFile]
      },
    }
    guardUpdaterHttpExecutor(updater, quiet)

    const token = new CancellationToken()
    const download = updater.downloadUpdate!(token)

    await vi.waitFor(() => expect(activeResponse).not.toBeNull(), { timeout: 10_000 })

    // Even after request closed, a mid-stream network switch error must reject instead of hanging.
    activeResponse!.emit('error', new Error('net::ERR_NETWORK_CHANGED'))
    await expect(download).rejects.toThrow('net::ERR_NETWORK_CHANGED')
  })

  it('aborts and destroys a streaming response on cancellation even after ClientRequest emitted close', async () => {
    const fixture = await buildDifferentialFixture()
    let activeResponse: FakeIncomingMessage | null = null
    let requestClosed = false
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(206, {
          'content-type': 'multipart/byteranges; boundary=KETTU_BOUNDARY',
        })
        activeResponse = response
        request.respond(response)
        response.write('--KETTU_BOUNDARY\r\nContent-Range: bytes 0-15/64\r\n\r\nNEW_')
        request.emit('close')
        requestClosed = true
      })
    })
    const updater: GuardableUpdater = {
      httpExecutor: executor as unknown as UpdaterHttpExecutor,
      downloadUpdate: async (token?: CancellationToken) => {
        const downloader = new GenericDifferentialDownloader(fixture.fileInfo, executor, {
          newUrl: new URL('https://download.kettu.sh/download/v0.1.25/Kettu-0.1.25-arm64-mac.zip'),
          oldFile: fixture.oldFile,
          newFile: fixture.newFile,
          isUseMultipleRangeRequest: true,
          requestHeaders: {},
          cancellationToken: token ?? new CancellationToken(),
          logger: quiet,
        })
        await downloader.download(fixture.oldBlockMap, fixture.newBlockMap)
        return [fixture.newFile]
      },
    }
    guardUpdaterHttpExecutor(updater, quiet)

    const token = new CancellationToken()
    const download = updater.downloadUpdate!(token)

    await vi.waitFor(
      () => {
        expect(activeResponse).not.toBeNull()
        expect(requestClosed).toBe(true)
      },
      { timeout: 10_000 },
    )
    token.cancel()

    await expect(download).rejects.toThrow(/cancel/i)
    expect(activeResponse!.destroyed).toBe(true)
  })

  it('rejects a download when IncomingMessage emits aborted without error on network switch', async () => {
    let activeResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(200)
        activeResponse = response
        request.respond(response)
        response.write(Buffer.from('partial'))
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    const download = executor.downloadToBuffer(
      new URL('https://download.kettu.sh/download/v0.1.25/update.zip'),
      { cancellationToken: token },
    )

    await vi.waitFor(() => expect(activeResponse).not.toBeNull(), { timeout: 10_000 })
    activeResponse!.emit('aborted')

    await expect(download).rejects.toThrow(/abort/i)
  })

  it('keeps cancellation and error delivery alive when ClientRequest emits close before response arrives (#6780)', async () => {
    // Case 1: close arrives before response, then response streams and stalls -> cancel still settles.
    let activeResponse: FakeIncomingMessage | null = null
    const executor1 = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        request.emit('close')
        queueMicrotask(() => {
          const response = new FakeIncomingMessage(200)
          activeResponse = response
          request.respond(response)
          response.write(Buffer.from('partial'))
        })
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor1), quiet)

    const token1 = new CancellationToken()
    const download1 = executor1.downloadToBuffer(
      new URL('https://download.kettu.sh/download/v0.1.82/update.zip'),
      { cancellationToken: token1 },
    )
    await vi.waitFor(() => expect(activeResponse).not.toBeNull(), { timeout: 10_000 })

    token1.cancel()
    const cancelErr = await download1.catch((err: unknown) => err)
    expect(cancelErr).toBeInstanceOf(CancellationError)
    expect(isCancellationError(cancelErr)).toBe(true)
    expect(executor1.requests[0]!.aborted).toBe(true)
    expect(activeResponse!.destroyed).toBe(true)

    // Case 2: close arrives before response and request later emits a QUIC error -> error is delivered.
    const executor2 = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        request.emit('close')
        queueMicrotask(() => {
          request.emit('error', new Error('net::ERR_QUIC_PROTOCOL_ERROR'))
        })
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor2), quiet)

    await expect(
      executor2.downloadToBuffer(new URL('https://download.kettu.sh/download/v0.1.82/update.zip'), {
        cancellationToken: new CancellationToken(),
      }),
    ).rejects.toThrow('net::ERR_QUIC_PROTOCOL_ERROR')
  })

  it('preserves cancellation across redirect callbacks that drop AsyncLocalStorage context (#6780)', async () => {
    const runOutsideAls = AsyncLocalStorage.snapshot()
    let redirectedResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      const idx = executor.requests.length
      runOutsideAls(() => {
        setTimeout(() => {
          if (idx === 1) {
            request.redirect(
              302,
              'GET',
              'https://release-assets.githubusercontent.com/Kettu-0.1.82-x64-setup.exe',
            )
            return
          }
          const response = new FakeIncomingMessage(200)
          redirectedResponse = response
          request.respond(response)
          response.write(Buffer.from('stalled-chunk'))
        }, 5)
      })
    })
    guardUpdaterHttpExecutor(makeUpdater(executor), quiet)

    const token = new CancellationToken()
    const download = executor.downloadToBuffer(
      new URL('https://github.com/KettuAI/Kettu/releases/download/v0.1.82/setup.exe'),
      { cancellationToken: token },
    )

    await vi.waitFor(
      () => {
        expect(executor.requests).toHaveLength(2)
        expect(redirectedResponse).not.toBeNull()
      },
      { timeout: 10_000 },
    )

    token.cancel()
    const err = await download.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CancellationError)
    expect(executor.requests[1]!.aborted).toBe(true)
    expect(redirectedResponse!.destroyed).toBe(true)
  })
})

/** Real Node http.request backed executor so desktop Range resume tests talk to a live local server. */
class NodeHttpTestExecutor extends ElectronHttpExecutor {
  override createRequest(
    options: RequestOptions,
    callback: (response: http.IncomingMessage) => void,
  ): Electron.ClientRequest {
    const req = http.request(options, callback)
    return req as unknown as Electron.ClientRequest
  }
}

describe('desktop updater HTTP Range resume over local mock HTTP server (#5804)', () => {
  const payload = Buffer.from('kettu-desktop-installer-payload-'.repeat(512))
  const payloadSha512 = sha512Base64(payload)
  const payloadSha256 = createHash('sha256').update(payload).digest('hex')
  let workDir: string
  let resumeDir: string
  const servers: http.Server[] = []

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'kettu-desktop-range-'))
    resumeDir = join(workDir, 'resume')
  })

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    await rm(workDir, { recursive: true, force: true })
  })

  function sendPartialThenDrop(
    res: http.ServerResponse,
    chunk: Buffer,
    readyToDrop: Promise<void>,
  ): void {
    res.flushHeaders()
    res.write(chunk, () => {
      void readyToDrop.then(() => {
        if (!res.destroyed) res.destroy()
      })
    })
  }

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, count: number) => void,
  ): Promise<{
    baseUrl: string
    requests: Array<{ range?: string; ifRange?: string }>
  }> {
    const requests: Array<{ range?: string; ifRange?: string }> = []
    let count = 0
    const srv = http.createServer((req, res) => {
      count++
      requests.push({
        range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        ifRange: typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
      })
      handler(req, res, count)
    })
    servers.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const addr = srv.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
    return { baseUrl: `http://127.0.0.1:${addr.port}`, requests }
  }

  function makeExecutor(opts?: { partTtlMs?: number; now?: () => number }): NodeHttpTestExecutor {
    const executor = new NodeHttpTestExecutor()
    guardUpdaterHttpExecutor({ httpExecutor: executor as unknown as UpdaterHttpExecutor }, quiet, {
      resumeDir,
      ...opts,
    })
    return executor
  }

  it(
    'resumes desktop installer via 206 Partial Content across retries and verifies SHA-512',
    { timeout: 15_000 },
    async () => {
      const splitAt = Math.floor(payload.byteLength * 0.35)
      const etag = '"desktop-0.2.0"'
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })
      const srv = await startServer((req, res, count) => {
        if (count === 1) {
          res.writeHead(200, { 'Content-Length': String(payload.byteLength), ETag: etag })
          sendPartialThenDrop(res, payload.subarray(0, splitAt), dropReady)
          return
        }
        const match = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
        const start = match ? Number(match[1]) : 0
        const tail = payload.subarray(start)
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
          'Content-Length': String(tail.byteLength),
          ETag: etag,
        })
        res.end(tail)
      })

      const executor = makeExecutor()
      const url = new URL(`${srv.baseUrl}/download/v0.2.0/Kettu-0.2.0-arm64-mac.zip`)
      const dest = join(workDir, 'pending', 'temp-Kettu-0.2.0-arm64-mac.zip')

      await expect(
        executor.download(url, dest, {
          cancellationToken: new CancellationToken(),
          sha512: payloadSha512,
          onProgress: (p) => {
            if (p.transferred >= splitAt) resolveDrop()
          },
        }),
      ).rejects.toThrow()

      const progresses: UpdaterDownloadProgress[] = []
      await executor.download(url, dest, {
        cancellationToken: new CancellationToken(),
        sha512: payloadSha512,
        onProgress: (p) => progresses.push(p),
      })

      expect(srv.requests).toHaveLength(2)
      expect(srv.requests[1]!.range).toBe(`bytes=${splitAt}-`)
      expect(srv.requests[1]!.ifRange).toBe(etag)
      expect((await readFile(dest)).equals(payload)).toBe(true)
      expect(progresses[0]!.transferred).toBe(splitAt)
      expect(progresses.at(-1)!.percent).toBe(100)
    },
  )

  it(
    'handles 200 OK fallback, 416 fallback, Content-Range mismatch, cross-source resume, and SHA-256 corrupt .part recovery',
    { timeout: 15_000 },
    async () => {
      const splitAt = 1024
      const fileName = 'Kettu-0.2.0-x64-setup.exe'

      // 1) Cross-source resume: Source A drops mid-stream -> Source B resumes without Source A's ETag.
      let resolveSourceADrop!: () => void
      const sourceADropReady = new Promise<void>((resolve) => {
        resolveSourceADrop = resolve
      })
      const sourceA = await startServer((_req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.byteLength), ETag: '"etag-a"' })
        sendPartialThenDrop(res, payload.subarray(0, splitAt), sourceADropReady)
      })
      const sourceB = await startServer((req, res) => {
        const match = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
        const start = match ? Number(match[1]) : 0
        const tail = payload.subarray(start)
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
          'Content-Length': String(tail.byteLength),
        })
        res.end(tail)
      })

      const executor = makeExecutor()
      const dest1 = join(workDir, 'pending', `temp-${fileName}`)
      await expect(
        executor.download(new URL(`${sourceA.baseUrl}/download/v0.2.0/${fileName}`), dest1, {
          cancellationToken: new CancellationToken(),
          sha2: payloadSha256,
          onProgress: (p) => {
            if (p.transferred >= splitAt) resolveSourceADrop()
          },
        }),
      ).rejects.toThrow()
      await executor.download(new URL(`${sourceB.baseUrl}/download/v0.2.0/${fileName}`), dest1, {
        cancellationToken: new CancellationToken(),
        sha2: payloadSha256,
      })
      expect(sourceB.requests[0]!.range).toBe(`bytes=${splitAt}-`)
      expect(sourceB.requests[0]!.ifRange).toBeUndefined()
      expect((await readFile(dest1)).equals(payload)).toBe(true)

      // 2) 416 Range Not Satisfiable & Content-Range mismatch & corrupted .part SHA-256 recovery.
      const scenarios: Array<'200' | '416' | 'mismatch' | 'corrupt'> = [
        '200',
        '416',
        'mismatch',
        'corrupt',
      ]
      for (const mode of scenarios) {
        const targetName = `Kettu-0.2.1-${mode}.dmg`
        const { partPath, metaPath } = partFilePaths(resumeDir, {
          version: '0.2.1',
          fileName: targetName,
          expectedHash: payloadSha256,
        })
        await writeFile(
          partPath,
          mode === 'corrupt' ? Buffer.alloc(splitAt, 0x42) : payload.subarray(0, splitAt),
        )
        await writePartMeta(metaPath, {
          version: '0.2.1',
          fileName: targetName,
          expectedHash: payloadSha256,
          hashAlgorithm: 'sha256',
          hashEncoding: 'hex',
          totalLength: payload.byteLength,
          etag: null,
          sourceUrl: null,
          updatedAt: Date.now(),
        })

        const srv = await startServer((req, res) => {
          if (req.headers.range) {
            if (mode === '200') {
              res.writeHead(200, { 'Content-Length': String(payload.byteLength) })
              res.end(payload)
              return
            }
            if (mode === '416') {
              res.writeHead(416, { 'Content-Range': `bytes */${payload.byteLength}` })
              res.end()
              return
            }
            if (mode === 'mismatch') {
              const wrong = payload.subarray(splitAt - 16)
              res.writeHead(206, {
                'Content-Range': `bytes ${splitAt - 16}-${payload.byteLength - 1}/${payload.byteLength}`,
                'Content-Length': String(wrong.byteLength),
              })
              res.end(wrong)
              return
            }
            const tail = payload.subarray(splitAt)
            res.writeHead(206, {
              'Content-Range': `bytes ${splitAt}-${payload.byteLength - 1}/${payload.byteLength}`,
              'Content-Length': String(tail.byteLength),
            })
            res.end(tail)
            return
          }
          res.writeHead(200, { 'Content-Length': String(payload.byteLength) })
          res.end(payload)
        })

        const dest = join(workDir, 'updates', `${targetName}.part`)
        await executor.download(new URL(`${srv.baseUrl}/download/v0.2.1/${targetName}`), dest, {
          cancellationToken: new CancellationToken(),
          sha2: payloadSha256,
        })
        expect((await readFile(dest)).equals(payload)).toBe(true)
        expect(existsSync(partPath)).toBe(false)
        expect(existsSync(metaPath)).toBe(false)
        expect(srv.requests.length).toBe(mode === '200' ? 1 : 2)
      }
    },
  )

  it('settles resumable desktop downloads immediately with CancellationError on stall and after redirects (#6780)', async () => {
    const runOutsideAls = AsyncLocalStorage.snapshot()
    const splitAt = 1024
    const fileName = 'Kettu-0.1.82-x64-setup.exe'

    // Simulate Electron redirect callback losing ALS context plus ClientRequest closing before response.
    let activeResponse: FakeIncomingMessage | null = null
    const executor = new TestElectronHttpExecutor((request) => {
      const idx = executor.requests.length
      runOutsideAls(() => {
        setTimeout(() => {
          if (idx === 1) {
            request.redirect(
              302,
              'GET',
              `https://release-assets.githubusercontent.com/download/v0.1.82/${fileName}`,
            )
            return
          }
          request.emit('close')
          const response = new FakeIncomingMessage(200, {
            'content-length': String(payload.byteLength),
            etag: '"gh-0.1.82"',
          })
          activeResponse = response
          request.respond(response)
          response.write(payload.subarray(0, splitAt))
        }, 5)
      })
    })
    guardUpdaterHttpExecutor({ httpExecutor: executor as unknown as UpdaterHttpExecutor }, quiet, {
      resumeDir,
      CancellationError,
    })

    const dest = join(workDir, 'pending', `temp-${fileName}`)
    const token = new CancellationToken()
    let transferred = 0
    const download = executor.download(
      new URL(`https://github.com/KettuAI/Kettu/releases/download/v0.1.82/${fileName}`),
      dest,
      {
        cancellationToken: token,
        sha512: payloadSha512,
        onProgress: (p) => {
          transferred = p.transferred
        },
      },
    )

    // Wait until redirected response wrote the first chunk to .part and stalled.
    await vi.waitFor(
      () => {
        expect(executor.requests).toHaveLength(2)
        expect(activeResponse).not.toBeNull()
        expect(transferred).toBe(splitAt)
      },
      { timeout: 10_000 },
    )

    token.cancel()
    const err = await download.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CancellationError)
    expect(executor.requests[1]!.aborted).toBe(true)
    expect(activeResponse!.destroyed).toBe(true)

    // Late QUIC/HTTP2 errors after cancellation must be absorbed without throwing.
    expect(() => {
      executor.requests[1]!.emit('error', new Error('net::ERR_QUIC_PROTOCOL_ERROR'))
      activeResponse!.emit('error', new Error('net::ERR_HTTP2_PING_FAILED'))
    }).not.toThrow()

    // Partial bytes and metadata are preserved cleanly for the next source to resume.
    const { partPath, metaPath } = partFilePaths(resumeDir, {
      version: '0.1.82',
      fileName,
      expectedHash: payloadSha512,
    })
    expect((await readFile(partPath)).equals(payload.subarray(0, splitAt))).toBe(true)
    const meta = await readPartMeta(metaPath)
    expect(meta?.fileName).toBe(fileName)
    expect(meta?.totalLength).toBe(payload.byteLength)
  })

  it('prevents a superseded resumable download from overwriting the active source part or metadata (#6780)', async () => {
    const splitAt = 1024
    const fileName = 'Kettu-0.1.82-x64-setup.exe'
    let firstResponse: FakeIncomingMessage | null = null
    let secondResponse: FakeIncomingMessage | null = null

    const executor = new TestElectronHttpExecutor((request) => {
      const idx = executor.requests.length
      queueMicrotask(() => {
        if (idx === 1) {
          const response = new FakeIncomingMessage(200, {
            'content-length': String(payload.byteLength),
            etag: '"source-a-etag"',
          })
          firstResponse = response
          request.respond(response)
          response.write(payload.subarray(0, splitAt))
          return
        }
        const response = new FakeIncomingMessage(206, {
          'content-range': `bytes ${splitAt}-${payload.byteLength - 1}/${payload.byteLength}`,
          'content-length': String(payload.byteLength - splitAt),
          etag: '"source-b-etag"',
        })
        secondResponse = response
        request.respond(response)
        response.write(payload.subarray(splitAt, splitAt + 512))
      })
    })
    guardUpdaterHttpExecutor({ httpExecutor: executor as unknown as UpdaterHttpExecutor }, quiet, {
      resumeDir,
      CancellationError,
    })

    const dest = join(workDir, 'pending', `temp-${fileName}`)
    const token1 = new CancellationToken()
    let firstTransferred = 0
    const firstDownload = executor.download(
      new URL(`https://download.kettu.sh/download/v0.1.82/${fileName}`),
      dest,
      {
        cancellationToken: token1,
        sha512: payloadSha512,
        onProgress: (p) => {
          firstTransferred = p.transferred
        },
      },
    )
    await vi.waitFor(
      () => {
        expect(firstResponse).not.toBeNull()
        expect(firstTransferred).toBe(splitAt)
      },
      { timeout: 10_000 },
    )

    // Start Source B while Source A is still in flight (without cancelling token1 first).
    const token2 = new CancellationToken()
    let secondTransferred = 0
    const secondDownload = executor.download(
      new URL(`https://github.com/KettuAI/Kettu/releases/download/v0.1.82/${fileName}`),
      dest,
      {
        cancellationToken: token2,
        sha512: payloadSha512,
        onProgress: (p) => {
          secondTransferred = p.transferred
        },
      },
    )

    // Source A is immediately superseded with CancellationError without touching Source B's metadata.
    const firstErr = await firstDownload.catch((e: unknown) => e)
    expect(firstErr).toBeInstanceOf(CancellationError)
    expect(executor.requests[0]!.aborted).toBe(true)
    expect(firstResponse!.destroyed).toBe(true)

    // Late error from Source A must not clobber Source B's metadata or part file.
    firstResponse!.emit('error', new Error('net::ERR_QUIC_PROTOCOL_ERROR'))
    await vi.waitFor(
      () => {
        expect(secondResponse).not.toBeNull()
        expect(secondTransferred).toBe(splitAt + 512)
      },
      { timeout: 10_000 },
    )

    const { metaPath } = partFilePaths(resumeDir, {
      version: '0.1.82',
      fileName,
      expectedHash: payloadSha512,
    })
    const metaDuringSecond = await readPartMeta(metaPath)
    expect(metaDuringSecond?.sourceUrl).toContain('github.com')
    expect(metaDuringSecond?.etag).toBe('"source-b-etag"')

    // Source B finishes cleanly and writes the verified payload.
    secondResponse!.end(payload.subarray(splitAt + 512))
    await secondDownload
    expect((await readFile(dest)).equals(payload)).toBe(true)
  })

  it('skips AppUpdater dispatchError on cancellation and isolates abandoned attempts from pending files (#6780)', async () => {
    const fileName = 'Kettu-0.1.82-x64-setup.exe'
    const cacheRoot = join(workDir, 'cache')

    class TestBaseUpdater extends BaseUpdater {
      mode: 'stall-cancel' | 'hang-then-error' | 'complete' = 'stall-cancel'
      releaseHungAttempt: ((action: 'error' | 'resolve') => void) | null = null
      lastHungTempFile: string | null = null

      constructor(executor: TestElectronHttpExecutor) {
        super(undefined, {
          version: '0.1.81',
          name: 'Kettu',
          isPackaged: true,
          appUpdateConfigPath: join(workDir, 'app-update.yml'),
          userDataPath: workDir,
          baseCachePath: cacheRoot,
          whenReady: () => Promise.resolve(),
          quit: () => {},
          relaunch: () => {},
          onQuit: () => {},
        })
        ;(this as unknown as { httpExecutor: unknown }).httpExecutor = executor
        ;(this as unknown as { configOnDisk: { value: Promise<unknown> } }).configOnDisk = {
          value: Promise.resolve({ updaterCacheDirName: 'kettu-updater' }),
        }
        ;(this as unknown as { updateInfoAndProvider: unknown }).updateInfoAndProvider = {
          info: {
            version: '0.1.82',
            files: [{ url: fileName, sha512: payloadSha512, size: payload.byteLength }],
            path: fileName,
            sha512: payloadSha512,
            releaseDate: '2026-12-17T00:00:00.000Z',
          },
          provider: {
            fileExtraDownloadHeaders: {},
            resolveFiles: () => [
              {
                url: new URL(`https://download.kettu.sh/download/v0.1.82/${fileName}`),
                info: { url: fileName, sha512: payloadSha512, size: payload.byteLength },
              },
            ],
          },
        }
      }

      getStagedFile(): string | null {
        return this.downloadedUpdateHelper?.file ?? null
      }

      async clearStaged(): Promise<void> {
        await this.downloadedUpdateHelper?.clear()
      }

      protected override doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions) {
        const fileInfo = downloadUpdateOptions.updateInfoAndProvider.provider.resolveFiles(
          downloadUpdateOptions.updateInfoAndProvider.info,
        )[0]!
        const currentMode = this.mode
        return this.executeDownload({
          fileExtension: 'exe',
          fileInfo,
          downloadUpdateOptions,
          task: async (destinationFile, downloadOptions) => {
            if (currentMode === 'hang-then-error') {
              this.lastHungTempFile = destinationFile
              await writeFile(destinationFile, Buffer.from('partial-zombie-temp'))
              await new Promise<void>((resolve, reject) => {
                this.releaseHungAttempt = (action) => {
                  if (action === 'error') reject(new Error('net::ERR_QUIC_PROTOCOL_ERROR'))
                  else resolve()
                }
              })
              return
            }
            const exec = (this as unknown as { httpExecutor: TestElectronHttpExecutor })
              .httpExecutor
            await exec.download(fileInfo.url, destinationFile, downloadOptions)
          },
        })
      }

      protected override doInstall(): boolean {
        return true
      }
    }

    let firstChunkWritten = false
    const executor = new TestElectronHttpExecutor((request) => {
      queueMicrotask(() => {
        const response = new FakeIncomingMessage(200, {
          'content-length': String(payload.byteLength),
        })
        request.respond(response)
        if (updater.mode === 'complete') {
          response.end(payload)
        } else {
          response.write(payload.subarray(0, 512))
          firstChunkWritten = true
        }
      })
    })
    const updater = new TestBaseUpdater(executor)
    updater.logger = quiet
    updater.autoInstallOnAppQuit = false
    guardUpdaterHttpExecutor(updater, quiet, { resumeDir, CancellationError })

    const errors: Error[] = []
    const downloadedEvents: unknown[] = []
    const cancelledEvents: unknown[] = []
    updater.on('error', (err) => errors.push(err))
    updater.on('update-downloaded', (info) => downloadedEvents.push(info))
    updater.on('update-cancelled', (info) => cancelledEvents.push(info))

    // 1. Normal stall cancellation throws CancellationError without dispatching 'error'.
    const cancelToken = new CancellationToken()
    const firstTry = updater.downloadUpdate(cancelToken)
    await vi.waitFor(() => expect(firstChunkWritten).toBe(true), { timeout: 10_000 })
    cancelToken.cancel()
    const cancelErr = await firstTry.catch((e: unknown) => e)
    expect(cancelErr).toBeInstanceOf(CancellationError)
    expect(errors).toHaveLength(0)
    expect(cancelledEvents).toHaveLength(1)

    // 2. Abandoned hung attempt fails AFTER fallback source completes: must not unlink pending file or emit error.
    updater.mode = 'hang-then-error'
    updater.lastHungTempFile = null
    const hungToken = new CancellationToken()
    const hungPromise = updater.downloadUpdate(hungToken)
    void hungPromise.catch(() => {})
    await vi.waitFor(() => expect(updater.releaseHungAttempt).not.toBeNull(), { timeout: 10_000 })
    const releaseZombie = updater.releaseHungAttempt!
    const zombieTempFile = updater.lastHungTempFile!
    expect(existsSync(zombieTempFile)).toBe(true)

    // Simulate CANCEL_SETTLE_GRACE_MS abandoning the hung attempt and starting the fallback source.
    hungToken.cancel()
    abandonUpdaterDownloadAttempt(updater)
    ;(updater as unknown as { downloadPromise: Promise<unknown> | null }).downloadPromise = null

    updater.mode = 'complete'
    const fallbackFiles = await updater.downloadUpdate(new CancellationToken())
    const pendingInstaller = fallbackFiles[0]!
    expect(existsSync(pendingInstaller)).toBe(true)
    expect((await readFile(pendingInstaller)).equals(payload)).toBe(true)
    expect(downloadedEvents).toHaveLength(1)

    // Release the abandoned zombie attempt with a late QUIC error; it must remove only its own
    // temp file and settle with CancellationError without running AppUpdater cleanup.
    releaseZombie('error')
    const zombieErr = await hungPromise.catch((e: unknown) => e)
    expect(zombieErr).toBeInstanceOf(CancellationError)
    expect(existsSync(zombieTempFile)).toBe(false)

    expect(existsSync(pendingInstaller)).toBe(true)
    expect((await readFile(pendingInstaller)).equals(payload)).toBe(true)
    expect(updater.getStagedFile()).toBe(pendingInstaller)
    expect(errors).toHaveLength(0)
    expect(downloadedEvents).toHaveLength(1)
    expect(cancelledEvents).toHaveLength(1)

    // 3. Abandoned hung attempt completing LATE after fallback finished must settle with
    // CancellationError without overwriting pending/<installer> or emitting update-downloaded.
    await updater.clearStaged()
    downloadedEvents.length = 0
    updater.releaseHungAttempt = null
    updater.lastHungTempFile = null
    updater.mode = 'hang-then-error'
    const hungToken2 = new CancellationToken()
    const hungPromise2 = updater.downloadUpdate(hungToken2)
    await vi.waitFor(() => expect(updater.releaseHungAttempt).not.toBeNull(), { timeout: 10_000 })
    const releaseLateSuccess = updater.releaseHungAttempt!
    const lateTempFile = updater.lastHungTempFile!
    expect(existsSync(lateTempFile)).toBe(true)

    hungToken2.cancel()
    abandonUpdaterDownloadAttempt(updater)
    ;(updater as unknown as { downloadPromise: Promise<unknown> | null }).downloadPromise = null

    updater.mode = 'complete'
    const fallbackFiles2 = await updater.downloadUpdate(new CancellationToken())
    const pendingInstaller2 = fallbackFiles2[0]!
    expect((await readFile(pendingInstaller2)).equals(payload)).toBe(true)
    expect(downloadedEvents).toHaveLength(1)

    releaseLateSuccess('resolve')
    const lateErr = await hungPromise2.catch((e: unknown) => e)
    expect(lateErr).toBeInstanceOf(CancellationError)
    expect(existsSync(lateTempFile)).toBe(false)

    expect((await readFile(pendingInstaller2)).equals(payload)).toBe(true)
    expect(updater.getStagedFile()).toBe(pendingInstaller2)
    expect(errors).toHaveLength(0)
    expect(downloadedEvents).toHaveLength(1)
    expect(cancelledEvents).toHaveLength(1)

    // 4. Abandoned attempt settling while a newer fallback attempt is still in flight must
    // preserve the active attempt's downloadPromise reference and never unlink a temp path
    // reclaimed by the active attempt (#6879).
    await updater.clearStaged()
    downloadedEvents.length = 0
    updater.releaseHungAttempt = null
    updater.lastHungTempFile = null
    updater.mode = 'hang-then-error'
    const hungToken3 = new CancellationToken()
    const hungPromise3 = updater.downloadUpdate(hungToken3)
    await vi.waitFor(() => expect(updater.releaseHungAttempt).not.toBeNull(), { timeout: 10_000 })
    const releaseFirst = updater.releaseHungAttempt!

    hungToken3.cancel()
    abandonUpdaterDownloadAttempt(updater)
    ;(updater as unknown as { downloadPromise: Promise<unknown> | null }).downloadPromise = null

    updater.releaseHungAttempt = null
    updater.lastHungTempFile = null
    const secondPromise = updater.downloadUpdate(new CancellationToken())
    await vi.waitFor(() => expect(updater.releaseHungAttempt).not.toBeNull(), { timeout: 10_000 })
    const releaseSecond = updater.releaseHungAttempt!
    const secondTempFile = updater.lastHungTempFile!
    const secondDownloadPromise = (
      updater as unknown as { downloadPromise: Promise<unknown> | null }
    ).downloadPromise
    expect(secondDownloadPromise).not.toBeNull()

    releaseFirst('error')
    const firstErr = await hungPromise3.catch((e: unknown) => e)
    expect(firstErr).toBeInstanceOf(CancellationError)
    expect(existsSync(secondTempFile)).toBe(true)
    expect(
      (updater as unknown as { downloadPromise: Promise<unknown> | null }).downloadPromise,
    ).toBe(secondDownloadPromise)

    releaseSecond('resolve')
    const secondFiles = await secondPromise
    expect(secondFiles).toHaveLength(1)
    expect(await secondDownloadPromise).toEqual({ updateFile: secondFiles[0] })
    expect(errors).toHaveLength(0)
    expect(downloadedEvents).toHaveLength(1)

    // 5. Abandoned attempt without a successor still removes its own temp file and settles.
    await updater.clearStaged()
    updater.releaseHungAttempt = null
    updater.lastHungTempFile = null
    updater.mode = 'hang-then-error'
    const hungToken4 = new CancellationToken()
    const hungPromise4 = updater.downloadUpdate(hungToken4)
    await vi.waitFor(() => expect(updater.releaseHungAttempt).not.toBeNull(), { timeout: 10_000 })
    const releaseOrphan = updater.releaseHungAttempt!
    const orphanTempFile = updater.lastHungTempFile!
    expect(existsSync(orphanTempFile)).toBe(true)

    hungToken4.cancel()
    abandonUpdaterDownloadAttempt(updater)
    releaseOrphan('error')
    const orphanErr = await hungPromise4.catch((e: unknown) => e)
    expect(orphanErr).toBeInstanceOf(CancellationError)
    expect(existsSync(orphanTempFile)).toBe(false)
  })

  it('settles immediately with CancellationError when cancelled after a 3xx Location redirect (#6780)', async () => {
    const runOutsideAls = AsyncLocalStorage.snapshot()
    const fileName = 'Kettu-0.1.82-x64-setup.exe'
    let redirectedResponse: FakeIncomingMessage | null = null

    const executor = new TestElectronHttpExecutor((request) => {
      const idx = executor.requests.length
      runOutsideAls(() => {
        setTimeout(() => {
          if (idx === 1) {
            const redirectRes = new FakeIncomingMessage(302, {
              location: `https://release-assets.githubusercontent.com/download/v0.1.82/${fileName}`,
            })
            request.respond(redirectRes)
            return
          }
          const response = new FakeIncomingMessage(200, {
            'content-length': String(payload.byteLength),
          })
          redirectedResponse = response
          request.respond(response)
          response.write(payload.subarray(0, 512))
        }, 5)
      })
    })
    guardUpdaterHttpExecutor({ httpExecutor: executor as unknown as UpdaterHttpExecutor }, quiet, {
      resumeDir,
      CancellationError,
    })

    const dest = join(workDir, 'pending', `temp-${fileName}`)
    const token = new CancellationToken()
    const download = executor.download(
      new URL(`https://github.com/KettuAI/Kettu/releases/download/v0.1.82/${fileName}`),
      dest,
      { cancellationToken: token, sha512: payloadSha512 },
    )

    await vi.waitFor(
      () => {
        expect(executor.requests).toHaveLength(2)
        expect(redirectedResponse).not.toBeNull()
      },
      { timeout: 10_000 },
    )

    token.cancel()
    const err = await download.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CancellationError)
    expect(executor.requests[1]!.aborted).toBe(true)
    expect(redirectedResponse!.destroyed).toBe(true)
  })
})
