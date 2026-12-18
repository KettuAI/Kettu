import { describe, expect, it } from 'vitest'
import { Cloudflare, type Fetch, workerName } from './cloudflare'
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
