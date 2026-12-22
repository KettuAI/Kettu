import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncReleaseToCnb } from '../../tools/workflow/sync-cnb-release.mjs'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Only a stalled request runs into its time limit: on a busy machine real time would also cut off
// one that is being answered, and count one retry too many.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

function stalledRequest(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const rejectAbort = (): void => {
      reject(signal?.reason ?? new Error('aborted'))
    }
    if (signal?.aborted) {
      rejectAbort()
      return
    }
    signal?.addEventListener('abort', rejectAbort, { once: true })
    vi.runOnlyPendingTimers()
  })
}

function makeAsset(name: string, payload: Buffer) {
  const sha256 = createHash('sha256').update(payload).digest('hex')
  return {
    name,
    size: payload.length,
    url: `https://api.github.test/repos/KettuAI/Kettu/releases/assets/${encodeURIComponent(name)}`,
    digest: `sha256:${sha256}`,
  }
}

describe('syncReleaseToCnb upload timeouts and retries (#5355)', () => {
  it('aborts stalled PUT uploads, backs off exponentially, re-requests a fresh presigned URL, and recovers on retry', async () => {
    const payload = Buffer.from('kettu-dmg-binary-payload-'.repeat(8))
    const asset = makeAsset('Kettu-0.1.65-arm64.dmg', payload)
    const backoffDelays: number[] = []
    const requestedUploadUrls: string[] = []
    const putAttemptUrls: string[] = []
    let abortedPutSignals = 0
    let ticketSeq = 0
    let putAttempts = 0
    let published = false

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/tags/v0.1.65') {
        return jsonResponse({
          tag_name: 'v0.1.65',
          target_commitish: 'main',
          name: 'Kettu 0.1.65',
          body: 'Release notes',
          draft: false,
          prerelease: false,
          assets: [asset],
        })
      }
      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/latest') {
        return jsonResponse({ tag_name: 'v0.1.65' })
      }
      if (url === asset.url) {
        return new Response(payload, { status: 200 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/tags/v0.1.65') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases?page=1&page_size=50') {
        return jsonResponse([])
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases' && method === 'POST') {
        return jsonResponse({ id: 'rel-1', tag_name: 'v0.1.65', draft: true })
      }
      if (
        url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-1/asset-upload-url' &&
        method === 'POST'
      ) {
        ticketSeq++
        const uploadUrl = `https://cos.cnb.test/upload/ticket-${ticketSeq}`
        requestedUploadUrls.push(uploadUrl)
        return jsonResponse({
          upload_url: uploadUrl,
          verify_url: `/kettu/mirror/-/releases/rel-1/verify/${ticketSeq}`,
        })
      }
      if (url.startsWith('https://cos.cnb.test/upload/') && method === 'PUT') {
        putAttempts++
        putAttemptUrls.push(url)
        if (putAttempts <= 2) {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedPutSignals++
            },
            { once: true },
          )
          return stalledRequest(init?.signal)
        }
        return new Response('', { status: 200 })
      }
      if (url.startsWith('https://api.cnb.test/kettu/mirror/-/releases/rel-1/verify/')) {
        return jsonResponse({ ok: true })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-1' && method === 'GET') {
        return jsonResponse({
          id: 'rel-1',
          tag_name: 'v0.1.65',
          draft: true,
          assets: [{ id: 'a1', name: asset.name, size: payload.length }],
        })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-1' && method === 'PATCH') {
        published = true
        return jsonResponse({ id: 'rel-1', tag_name: 'v0.1.65', draft: false })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }

    const result = await syncReleaseToCnb({
      version: '0.1.65',
      githubRepo: 'KettuAI/Kettu',
      cnbRepo: 'kettu/mirror',
      cnbToken: 'token-123',
      githubApiBase: 'https://api.github.test',
      cnbApiBase: 'https://api.cnb.test',
      cnbWebBase: 'https://cnb.test',
      verifyPublic: false,
      keepReleases: 0,
      apiTimeoutMs: 200,
      downloadTimeoutMs: 200,
      uploadTimeoutMs: 30,
      maxAttempts: 3,
      retryBaseDelayMs: 100,
      fetchImpl,
      wait: async (ms) => {
        backoffDelays.push(ms)
      },
    })

    expect(result).toEqual({
      tag: 'v0.1.65',
      releaseId: 'rel-1',
      isLatest: true,
      assetCount: 1,
      prunedTags: [],
      skipped: false,
    })
    expect(published).toBe(true)
    expect(abortedPutSignals).toBe(2)
    // Exponential backoff across the two timed-out attempts (100ms, 200ms).
    expect(backoffDelays).toEqual([100, 200])
    // Each upload retry requested a brand-new presigned upload_url.
    expect(requestedUploadUrls).toEqual([
      'https://cos.cnb.test/upload/ticket-1',
      'https://cos.cnb.test/upload/ticket-2',
      'https://cos.cnb.test/upload/ticket-3',
    ])
    expect(putAttemptUrls).toEqual(requestedUploadUrls)
  })

  it('fails with a TimeoutError after maxAttempts stalled uploads without publishing the draft release', async () => {
    const payload = Buffer.from('stalled-asset-payload')
    const asset = makeAsset('Kettu-0.1.65-arm64-mac.zip', payload)
    const backoffDelays: number[] = []
    let putAttempts = 0
    let patchCalled = false

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/tags/v0.1.65') {
        return jsonResponse({
          tag_name: 'v0.1.65',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [asset],
        })
      }
      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/latest') {
        return jsonResponse({ tag_name: 'v0.1.65' })
      }
      if (url === asset.url) {
        return new Response(payload, { status: 200 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/tags/v0.1.65') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases?page=1&page_size=50') {
        return jsonResponse([])
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases' && method === 'POST') {
        return jsonResponse({ id: 'rel-2', tag_name: 'v0.1.65', draft: true })
      }
      if (
        url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-2/asset-upload-url' &&
        method === 'POST'
      ) {
        return jsonResponse({
          upload_url: `https://cos.cnb.test/upload/stalled-${putAttempts + 1}`,
          verify_url: '/kettu/mirror/-/releases/rel-2/verify',
        })
      }
      if (url.startsWith('https://cos.cnb.test/upload/') && method === 'PUT') {
        putAttempts++
        // Intentionally never resolves even if a transport ignores AbortSignal.
        return new Promise<Response>(() => vi.runOnlyPendingTimers())
      }
      if (method === 'PATCH') {
        patchCalled = true
        return jsonResponse({})
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }

    await expect(
      syncReleaseToCnb({
        version: '0.1.65',
        githubRepo: 'KettuAI/Kettu',
        cnbRepo: 'kettu/mirror',
        cnbToken: 'token-123',
        githubApiBase: 'https://api.github.test',
        cnbApiBase: 'https://api.cnb.test',
        verifyPublic: false,
        keepReleases: 0,
        apiTimeoutMs: 200,
        downloadTimeoutMs: 200,
        uploadTimeoutMs: 25,
        maxAttempts: 3,
        retryBaseDelayMs: 50,
        fetchImpl,
        wait: async (ms) => {
          backoffDelays.push(ms)
        },
      }),
    ).rejects.toThrow(/PUT Kettu-0\.1\.65-arm64-mac\.zip 超时/)

    expect(putAttempts).toBe(3)
    expect(backoffDelays).toEqual([50, 100])
    expect(patchCalled).toBe(false)
  })

  it('retries stalled API and asset download requests on timeout and succeeds once recovered', async () => {
    const payload = Buffer.from('download-recovery-payload')
    const asset = makeAsset('latest-mac.yml', payload)
    let ghReleaseCalls = 0
    let downloadCalls = 0

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/tags/v0.1.65') {
        ghReleaseCalls++
        if (ghReleaseCalls === 1) return stalledRequest(init?.signal)
        return jsonResponse({
          tag_name: 'v0.1.65',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [asset],
        })
      }
      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/latest') {
        return jsonResponse({ tag_name: 'v0.1.65' })
      }
      if (url === asset.url) {
        downloadCalls++
        if (downloadCalls === 1) return stalledRequest(init?.signal)
        return new Response(payload, { status: 200 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/tags/v0.1.65') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases?page=1&page_size=50') {
        return jsonResponse([])
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases' && method === 'POST') {
        return jsonResponse({ id: 'rel-3', tag_name: 'v0.1.65', draft: true })
      }
      if (
        url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-3/asset-upload-url' &&
        method === 'POST'
      ) {
        return jsonResponse({
          upload_url: 'https://cos.cnb.test/upload/ok',
          verify_url: '/kettu/mirror/-/releases/rel-3/verify',
        })
      }
      if (url === 'https://cos.cnb.test/upload/ok' && method === 'PUT') {
        return new Response('', { status: 200 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-3/verify') {
        return jsonResponse({ ok: true })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-3' && method === 'GET') {
        return jsonResponse({
          id: 'rel-3',
          tag_name: 'v0.1.65',
          draft: true,
          assets: [{ id: 'a1', name: asset.name, size: payload.length }],
        })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-3' && method === 'PATCH') {
        return jsonResponse({ id: 'rel-3', tag_name: 'v0.1.65', draft: false })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }

    const result = await syncReleaseToCnb({
      version: '0.1.65',
      githubRepo: 'KettuAI/Kettu',
      cnbRepo: 'kettu/mirror',
      cnbToken: 'token-123',
      githubApiBase: 'https://api.github.test',
      cnbApiBase: 'https://api.cnb.test',
      verifyPublic: false,
      keepReleases: 0,
      apiTimeoutMs: 25,
      downloadTimeoutMs: 25,
      uploadTimeoutMs: 200,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      fetchImpl,
      wait: async () => {},
    })

    expect(result.releaseId).toBe('rel-3')
    expect(ghReleaseCalls).toBe(2)
    expect(downloadCalls).toBe(2)
  })

  it('uploads protocol-bridge binaries before native-plugins-manifest.json', async () => {
    const manifestPayload = Buffer.from('{"kettuVersion":"0.1.88","plugins":[]}')
    const bridgePayload = Buffer.from('protocol-bridge-binary-payload')
    const manifestAsset = makeAsset('native-plugins-manifest.json', manifestPayload)
    const bridgeAsset = makeAsset('kettu-protocol-bridge-0.1.1-darwin-arm64', bridgePayload)
    const uploadOrder: string[] = []

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/tags/v0.1.88') {
        return jsonResponse({
          tag_name: 'v0.1.88',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          // List manifest first in GitHub response to verify upload staging puts binaries first.
          assets: [manifestAsset, bridgeAsset],
        })
      }
      if (url === 'https://api.github.test/repos/KettuAI/Kettu/releases/latest') {
        return jsonResponse({ tag_name: 'v0.1.88' })
      }
      if (url === manifestAsset.url) return new Response(manifestPayload, { status: 200 })
      if (url === bridgeAsset.url) return new Response(bridgePayload, { status: 200 })
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/tags/v0.1.88') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases?page=1&page_size=50') {
        return jsonResponse([])
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases' && method === 'POST') {
        return jsonResponse({ id: 'rel-4', tag_name: 'v0.1.88', draft: true })
      }
      if (
        url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-4/asset-upload-url' &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { asset_name: string }
        uploadOrder.push(body.asset_name)
        return jsonResponse({
          upload_url: `https://cos.cnb.test/upload/${encodeURIComponent(body.asset_name)}`,
          verify_url: `/kettu/mirror/-/releases/rel-4/verify/${encodeURIComponent(body.asset_name)}`,
        })
      }
      if (url.startsWith('https://cos.cnb.test/upload/') && method === 'PUT') {
        return new Response('', { status: 200 })
      }
      if (url.startsWith('https://api.cnb.test/kettu/mirror/-/releases/rel-4/verify/')) {
        return jsonResponse({ ok: true })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-4' && method === 'GET') {
        return jsonResponse({
          id: 'rel-4',
          tag_name: 'v0.1.88',
          draft: true,
          assets: [
            { id: 'a1', name: bridgeAsset.name, size: bridgePayload.length },
            { id: 'a2', name: manifestAsset.name, size: manifestPayload.length },
          ],
        })
      }
      if (url === 'https://api.cnb.test/kettu/mirror/-/releases/rel-4' && method === 'PATCH') {
        return jsonResponse({ id: 'rel-4', tag_name: 'v0.1.88', draft: false })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }

    await syncReleaseToCnb({
      version: '0.1.88',
      githubRepo: 'KettuAI/Kettu',
      cnbRepo: 'kettu/mirror',
      cnbToken: 'token-123',
      githubApiBase: 'https://api.github.test',
      cnbApiBase: 'https://api.cnb.test',
      verifyPublic: false,
      keepReleases: 0,
      concurrency: 1,
      fetchImpl,
      wait: async () => {},
    })

    expect(uploadOrder).toEqual([
      'kettu-protocol-bridge-0.1.1-darwin-arm64',
      'native-plugins-manifest.json',
    ])
  })
})
