import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  accountSubdomain,
  assetHash,
  CLOUDFLARE_API,
  CLOUDFLARE_TIMEOUT_MS,
  CLOUDFLARE_UPLOAD_MAX_TIMEOUT_MS,
  CLOUDFLARE_UPLOAD_TIMEOUT_MS,
  Cloudflare,
  cloudflareUploadTimeoutMs,
  findAccounts,
  listAccounts,
  type Fetch,
  workerName,
} from './cloudflare'
import { PublishRollbackError, SharingError } from './provider'
import { parseSharingFile } from './store'

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const SUBDOMAIN = 'demo'
const FILES = [{ path: 'index.html', bytes: Buffer.from('<h1>Hi</h1>', 'utf8') }]
const HEADERS = { 'X-Content-Type-Options': 'nosniff' }

type ScriptedResponse = { status?: number; body?: unknown } | { networkError: string }

function fixedRandom(byte: number): (size: number) => Buffer {
  return (size: number) => Buffer.alloc(size, byte)
}

function makeCloudflare(responses: ScriptedResponse[], byte = 0) {
  const calls: { method: string; url: string }[] = []
  const queue = [...responses]
  const fetch: Fetch = async (url, init) => {
    calls.push({ method: init.method ?? 'GET', url })
    const next = queue.shift()
    if (!next) throw new Error(`Unexpected Cloudflare request: ${init.method ?? 'GET'} ${url}`)
    if ('networkError' in next) throw new Error(next.networkError)
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), {
      status: next.status ?? 200,
    })
  }
  const cloudflare = new Cloudflare({
    accountId: ACCOUNT_ID,
    subdomain: SUBDOMAIN,
    token: 'cf-token',
    fetch,
    random: fixedRandom(byte),
  })
  return { cloudflare, calls, worker: workerName(fixedRandom(byte)) }
}

const okUploadSession: ScriptedResponse = {
  body: { success: true, result: { jwt: 'completion-jwt', buckets: [] } },
}
const okScriptPut: ScriptedResponse = {
  body: { success: true, result: { id: 'ok' } },
}
const okDelete: ScriptedResponse = {
  body: { success: true, result: {} },
}

describe('Cloudflare publish rollback handling (#7309)', () => {
  it('surfaces PublishRollbackError with Worker ref when subdomain enablement and rollback DELETE both fail', async () => {
    const { cloudflare, calls, worker } = makeCloudflare([
      okUploadSession,
      okScriptPut,
      {
        status: 500,
        body: { success: false, errors: [{ code: 10013, message: 'Internal error' }] },
      },
      { networkError: 'socket hang up' },
    ])

    let caught: unknown = null
    try {
      await cloudflare.publish(FILES, HEADERS)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(PublishRollbackError)
    expect(caught).toBeInstanceOf(SharingError)
    const err = caught as PublishRollbackError
    expect(err.ref).toBe(worker)
    expect(err.failure).toBe('failed')
    expect(err.publishError).toBeInstanceOf(SharingError)
    expect(err.rollbackError).toBeInstanceOf(SharingError)
    expect((err.rollbackError as SharingError).failure).toBe('network')
    expect(err.message).toContain(worker)
    expect(err.message).toContain('Internal error')
    expect(err.message).toContain('socket hang up')
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'POST', 'DELETE'])
    expect(calls[3]?.url).toContain(`/workers/scripts/${worker}`)
  })

  it('rethrows the original publish error and confirms absent when rollback DELETE succeeds or returns 404', async () => {
    for (const deleteAnswer of [
      okDelete,
      { status: 404, body: { success: false, errors: [{ code: 10007, message: 'Not found' }] } },
    ]) {
      const { cloudflare, worker } = makeCloudflare([
        okUploadSession,
        okScriptPut,
        { networkError: 'connection reset' },
        deleteAnswer,
      ])
      const confirmed: string[] = []
      const beforeWrite: string[] = []

      let caught: unknown = null
      try {
        await cloudflare.publishWorker(FILES, HEADERS, {
          onBeforeScriptWrite: (ref) => {
            beforeWrite.push(ref)
          },
          onConfirmedAbsent: (ref) => {
            confirmed.push(ref)
          },
        })
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(SharingError)
      expect(caught).not.toBeInstanceOf(PublishRollbackError)
      expect((caught as SharingError).failure).toBe('network')
      expect(beforeWrite).toEqual([worker])
      expect(confirmed).toEqual([worker])
    }
  })

  it('skips rollback DELETE when a fresh publish fails before script PUT', async () => {
    const { cloudflare, calls, worker } = makeCloudflare([{ networkError: 'offline' }])
    const beforeWrite: string[] = []
    const confirmed: string[] = []

    await expect(
      cloudflare.publishWorker(FILES, HEADERS, {
        onBeforeScriptWrite: (ref) => {
          beforeWrite.push(ref)
        },
        onConfirmedAbsent: (ref) => {
          confirmed.push(ref)
        },
      }),
    ).rejects.toMatchObject({ failure: 'network' })

    expect(beforeWrite).toEqual([])
    expect(confirmed).toEqual([worker])
    expect(calls.map((c) => c.method)).toEqual(['POST'])
  })

  it('does not leave a pending cleanup when fresh script PUT is rejected with worker_limit or invalid_token', async () => {
    for (const rejection of [
      {
        status: 400,
        body: { success: false, errors: [{ code: 10037, message: 'Too many workers' }] },
        expected: 'worker_limit',
      },
      {
        status: 403,
        body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
        expected: 'invalid_token',
      },
    ]) {
      const { cloudflare, calls, worker } = makeCloudflare([okUploadSession, rejection])
      const confirmed: string[] = []

      let caught: unknown = null
      try {
        await cloudflare.publishWorker(FILES, HEADERS, {
          onConfirmedAbsent: (ref) => {
            confirmed.push(ref)
          },
        })
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(SharingError)
      expect(caught).not.toBeInstanceOf(PublishRollbackError)
      expect((caught as SharingError).failure).toBe(rejection.expected)
      expect(confirmed).toEqual([worker])
      expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT'])
    }
  })

  it('attempts rollback and throws PublishRollbackError when script PUT fails ambiguously and DELETE also fails', async () => {
    const { cloudflare, calls, worker } = makeCloudflare([
      okUploadSession,
      { networkError: 'timed out after write' },
      { networkError: 'still offline' },
    ])
    const confirmed: string[] = []

    await expect(
      cloudflare.publishWorker(FILES, HEADERS, {
        onConfirmedAbsent: (ref) => {
          confirmed.push(ref)
        },
      }),
    ).rejects.toBeInstanceOf(PublishRollbackError)

    expect(confirmed).toEqual([])
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'DELETE'])
    expect(calls[2]?.url).toContain(`/workers/scripts/${worker}`)
  })

  it('reuses a pending Worker name and still protects it with rollback when a retry fails before PUT', async () => {
    const existingWorker = workerName(fixedRandom(7))
    const { cloudflare, calls } = makeCloudflare([
      { networkError: 'offline on upload session' },
      {
        status: 403,
        body: { success: false, errors: [{ code: 10000, message: 'No delete perm' }] },
      },
    ])

    let caught: unknown = null
    try {
      await cloudflare.publishWorker(FILES, HEADERS, {
        worker: existingWorker,
        reused: true,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(PublishRollbackError)
    expect((caught as PublishRollbackError).ref).toBe(existingWorker)
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE'])
    expect(calls[0]?.url).toContain(`/workers/scripts/${existingWorker}/assets-upload-session`)
    expect(calls[1]?.url).toContain(`/workers/scripts/${existingWorker}`)
  })
})

describe('parseSharingFile pendingCleanups validation', () => {
  const ARTIFACT = `art_${'A'.repeat(26)}`
  const WORKER_A = workerName(fixedRandom(1))
  const WORKER_B = workerName(fixedRandom(2))

  it('accepts valid pendingCleanups, deduplicates them, and drops refs already in published', () => {
    const parsed = parseSharingFile({
      version: 3,
      account: null,
      published: [
        {
          id: ARTIFACT,
          target: 'cloudflare',
          ref: WORKER_A,
          url: `https://${WORKER_A}.demo.workers.dev/`,
          version: 1,
          publishedAt: 100,
          accountId: ACCOUNT_ID,
          accountEmail: null,
          access: 'public',
          code: null,
        },
      ],
      auto: null,
      pendingCleanups: [
        {
          target: 'cloudflare',
          ref: WORKER_A,
          accountId: ACCOUNT_ID,
          artifactId: ARTIFACT,
          createdAt: 90,
        },
        { target: 'cloudflare', ref: WORKER_B, accountId: ACCOUNT_ID, createdAt: 95 },
        { target: 'cloudflare', ref: WORKER_B, accountId: ACCOUNT_ID, createdAt: 96 },
      ],
    })

    expect(parsed).not.toBeNull()
    expect(parsed?.pendingCleanups).toEqual([
      { target: 'cloudflare', ref: WORKER_B, accountId: ACCOUNT_ID, createdAt: 95 },
    ])
  })

  it('rejects malformed pendingCleanups entries', () => {
    const invalid = parseSharingFile({
      version: 3,
      account: null,
      published: [],
      auto: null,
      pendingCleanups: [
        { target: 'cloudflare', ref: 'not-a-worker', accountId: ACCOUNT_ID, createdAt: 1 },
      ],
    })
    expect(invalid).toBeNull()
  })
})

async function withFakeServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function redirectFetch(baseUrl: string): Fetch {
  return (url, init) => {
    const rewritten = url.startsWith(CLOUDFLARE_API)
      ? `${baseUrl}${url.slice(CLOUDFLARE_API.length)}`
      : url
    return globalThis.fetch(rewritten, init)
  }
}

function withWatchdog<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`WATCHDOG_TIMEOUT after ${ms}ms`)), ms),
    ),
  ])
}

describe('Cloudflare request timeouts and cancellation (#11839)', () => {
  it('scales upload timeouts with payload size and enforces sensible bounds', () => {
    expect(CLOUDFLARE_TIMEOUT_MS).toBe(30_000)
    expect(CLOUDFLARE_UPLOAD_TIMEOUT_MS).toBe(120_000)
    expect(cloudflareUploadTimeoutMs(0)).toBe(CLOUDFLARE_UPLOAD_TIMEOUT_MS)
    expect(cloudflareUploadTimeoutMs(512 * 1024)).toBe(CLOUDFLARE_UPLOAD_TIMEOUT_MS)
    expect(cloudflareUploadTimeoutMs(5 * 1024 * 1024)).toBeGreaterThan(CLOUDFLARE_UPLOAD_TIMEOUT_MS)
    expect(cloudflareUploadTimeoutMs(100 * 1024 * 1024)).toBe(CLOUDFLARE_UPLOAD_MAX_TIMEOUT_MS)
  })

  it('aborts hanging regular API requests against a stalled server with a network SharingError', async () => {
    await withFakeServer(
      () => {
        // Accept connection and intentionally never reply.
      },
      async (baseUrl) => {
        const fetch = redirectFetch(baseUrl)
        const opts = { timeoutMs: 80 }

        await expect(withWatchdog(listAccounts(fetch, 'tok', opts), 400)).rejects.toSatisfy(
          (err: unknown) => err instanceof SharingError && err.failure === 'network',
        )

        await expect(
          withWatchdog(accountSubdomain(fetch, 'tok', ACCOUNT_ID, opts), 400),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof SharingError && err.failure === 'network',
        )

        const cf = new Cloudflare({
          accountId: ACCOUNT_ID,
          subdomain: SUBDOMAIN,
          token: 'tok',
          fetch,
          timeoutMs: 80,
        })
        await expect(withWatchdog(cf.existing(['ob-aaaaaaaaaaaaaaaa']), 400)).rejects.toSatisfy(
          (err: unknown) => err instanceof SharingError && err.failure === 'network',
        )
        await expect(withWatchdog(cf.unpublish('ob-aaaaaaaaaaaaaaaa'), 400)).rejects.toSatisfy(
          (err: unknown) => err instanceof SharingError && err.failure === 'network',
        )
      },
    )
  })

  it('aborts responses that send 200 OK headers and then stall mid-body as network errors', async () => {
    await withFakeServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"success":true,"result":')
        // Never end the body.
      },
      async (baseUrl) => {
        const fetch = redirectFetch(baseUrl)
        await expect(
          withWatchdog(listAccounts(fetch, 'tok', { timeoutMs: 80 }), 400),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof SharingError &&
            err.failure === 'network' &&
            /timed out/i.test(err.message),
        )
      },
    )
  })

  it('allows slow requests that finish before the timeout to succeed', async () => {
    await withFakeServer(
      (req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          if (req.url?.startsWith('/accounts?')) {
            res.end(
              JSON.stringify({
                success: true,
                result: [{ id: ACCOUNT_ID, name: 'Demo' }],
                result_info: { total_count: 1 },
              }),
            )
            return
          }
          res.end(JSON.stringify({ success: true, result: { subdomain: SUBDOMAIN } }))
        }, 50)
      },
      async (baseUrl) => {
        const fetch = redirectFetch(baseUrl)
        const accounts = await findAccounts(fetch, 'tok', { timeoutMs: 500 })
        expect(accounts).toEqual([{ id: ACCOUNT_ID, name: 'Demo', subdomain: SUBDOMAIN }])
      },
    )
  })

  it('honors external AbortSignal cancellation immediately and skips fetch when already aborted', async () => {
    await withFakeServer(
      () => {
        // Stall indefinitely.
      },
      async (baseUrl) => {
        const fetch = redirectFetch(baseUrl)
        const controller = new AbortController()
        setTimeout(() => controller.abort(new Error('user cancelled')), 40)

        await expect(
          withWatchdog(
            accountSubdomain(fetch, 'tok', ACCOUNT_ID, {
              timeoutMs: 10_000,
              signal: controller.signal,
            }),
            400,
          ),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof SharingError && err.failure === 'network',
        )
      },
    )

    let fetchCalled = false
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    await expect(
      listAccounts(
        async () => {
          fetchCalled = true
          return new Response('{}')
        },
        'tok',
        { timeoutMs: 10_000, signal: controller.signal },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof SharingError && err.failure === 'network')
    expect(fetchCalled).toBe(false)
  })

  it('uses the upload timeout for asset bucket uploads and confirms absent when pre-PUT upload times out', async () => {
    const hash = assetHash(Buffer.from('<h1>Hi</h1>', 'utf8').toString('base64'), 'html')
    const methods: string[] = []
    await withFakeServer(
      (req, res) => {
        methods.push(req.method ?? 'GET')
        if (req.url?.endsWith('/assets-upload-session')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              success: true,
              result: { jwt: 'upload-jwt', buckets: [[hash]] },
            }),
          )
          return
        }
        // Bucket upload stalls longer than regular timeoutMs (60ms) and uploadTimeoutMs (140ms).
      },
      async (baseUrl) => {
        const worker = workerName(fixedRandom(4))
        const beforeWrite: string[] = []
        const confirmedAbsent: string[] = []
        const cf = new Cloudflare({
          accountId: ACCOUNT_ID,
          subdomain: SUBDOMAIN,
          token: 'tok',
          fetch: redirectFetch(baseUrl),
          random: fixedRandom(4),
          timeoutMs: 60,
          uploadTimeoutMs: 140,
        })

        const started = Date.now()
        await expect(
          withWatchdog(
            cf.publishWorker(FILES, HEADERS, {
              onBeforeScriptWrite: (ref) => {
                beforeWrite.push(ref)
              },
              onConfirmedAbsent: (ref) => {
                confirmedAbsent.push(ref)
              },
            }),
            600,
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof SharingError &&
            !(err instanceof PublishRollbackError) &&
            err.failure === 'network',
        )
        // Must have waited for uploadTimeoutMs (~140ms), not the shorter regular timeoutMs (60ms).
        expect(Date.now() - started).toBeGreaterThanOrEqual(110)
        expect(beforeWrite).toEqual([])
        expect(confirmedAbsent).toEqual([worker])
        expect(methods).toEqual(['POST', 'POST'])
      },
    )
  })

  it('times out stalled script PUT during publish and triggers bounded rollback leaving PublishRollbackError', async () => {
    const methods: string[] = []
    await withFakeServer(
      (req, res) => {
        methods.push(req.method ?? 'GET')
        if (req.url?.endsWith('/assets-upload-session')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, result: { jwt: 'completion-jwt', buckets: [] } }))
          return
        }
        // Both script PUT and rollback DELETE stall.
      },
      async (baseUrl) => {
        const worker = workerName(fixedRandom(3))
        const beforeWrite: string[] = []
        const confirmedAbsent: string[] = []
        const cf = new Cloudflare({
          accountId: ACCOUNT_ID,
          subdomain: SUBDOMAIN,
          token: 'tok',
          fetch: redirectFetch(baseUrl),
          random: fixedRandom(3),
          timeoutMs: 80,
          uploadTimeoutMs: 80,
        })

        let caught: unknown = null
        try {
          await withWatchdog(
            cf.publishWorker(FILES, HEADERS, {
              onBeforeScriptWrite: (ref) => {
                beforeWrite.push(ref)
              },
              onConfirmedAbsent: (ref) => {
                confirmedAbsent.push(ref)
              },
            }),
            500,
          )
        } catch (error) {
          caught = error
        }

        expect(caught).toBeInstanceOf(PublishRollbackError)
        expect((caught as PublishRollbackError).ref).toBe(worker)
        expect((caught as PublishRollbackError).failure).toBe('network')
        expect(beforeWrite).toEqual([worker])
        expect(confirmedAbsent).toEqual([])
        expect(methods).toEqual(['POST', 'PUT', 'DELETE'])
      },
    )
  })
})
