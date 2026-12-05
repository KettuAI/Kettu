import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { compareSemverTags, selectReleasesToPrune, syncReleaseToCnb } from './sync-cnb-release.mjs'

interface MockAsset {
  id: string
  name: string
  size?: number
}

interface MockRelease {
  id: string
  tag_name: string
  name?: string
  body?: string
  draft?: boolean
  prerelease?: boolean
  is_latest?: boolean
  assets?: MockAsset[]
}

interface MockCall {
  method: string
  url: string
  body?: Record<string, unknown> | string
  headers: Record<string, string>
}

interface MockEnvOptions {
  githubRepo?: string
  version?: string
  latestTag?: string
  files?: ReadonlyMap<string, Buffer>
  existingCnbReleases?: MockRelease[]
  dropVerifiedAsset?: string | null
}

const noWait = async (): Promise<void> => {}

/** 构造模拟的 fetch 实现，记录所有发往 GitHub 与 CNB 的请求 */
function createMockEnvironment({
  githubRepo = 'KettuAI/Kettu',
  version = '0.1.50',
  latestTag = 'v0.1.50',
  files: customFiles,
  existingCnbReleases = [],
  dropVerifiedAsset = null,
}: MockEnvOptions = {}) {
  const tag = `v${version}`
  const dmgBytes = Buffer.alloc(128, 0x41)
  const ymlBytes = Buffer.from(`version: ${version}\n## 中文\n`, 'utf8')
  const sigBytes = Buffer.from('A'.repeat(86) + '==\n', 'utf8')
  const files =
    customFiles ??
    new Map<string, Buffer>([
      [`Kettu-${version}-arm64.dmg`, dmgBytes],
      ['latest-mac.yml', ymlBytes],
      ['latest-mac.yml.sig', sigBytes],
    ])

  const ghAssets = [...files.entries()].map(([name, buf]) => ({
    name,
    size: buf.length,
    url: `https://api.github.com/repos/${githubRepo}/releases/assets/${encodeURIComponent(name)}`,
    digest: `sha256:${createHash('sha256').update(buf).digest('hex')}`,
  }))

  const calls: MockCall[] = []
  const cnbReleases = new Map<string, MockRelease>(
    existingCnbReleases.map((r) => [r.id, structuredClone(r)]),
  )
  const uploadedPayloads = new Map<string, Buffer>()
  let nextReleaseSeq = 100

  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init.method || 'GET').toUpperCase()
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    let parsedBody: Record<string, unknown> | string | undefined
    if (typeof init.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>
      } catch {
        parsedBody = init.body
      }
    }
    calls.push({ method, url, body: parsedBody, headers })
    const jsonBody = parsedBody && typeof parsedBody === 'object' ? parsedBody : {}

    // GitHub API 路由
    if (url === `https://api.github.com/repos/${githubRepo}/releases/tags/${tag}`) {
      return Response.json({
        tag_name: tag,
        target_commitish: 'main',
        name: `Kettu ${version}`,
        body: 'Release notes',
        draft: false,
        prerelease: false,
        assets: ghAssets,
      })
    }
    if (url === `https://api.github.com/repos/${githubRepo}/releases/latest`) {
      return Response.json({ tag_name: latestTag })
    }
    if (url.startsWith(`https://api.github.com/repos/${githubRepo}/releases/assets/`)) {
      const name = decodeURIComponent(url.split('/').pop() || '')
      const buf = files.get(name)
      if (!buf) return new Response('not found', { status: 404 })
      return new Response(new Uint8Array(buf), { status: 200 })
    }

    // CNB OpenAPI 路由
    if (method === 'GET' && url.startsWith('https://api.cnb.cool/KettuAI/kettu/-/releases/tags/')) {
      const reqTag = decodeURIComponent(url.split('/').pop() || '')
      const hit = [...cnbReleases.values()].find((r) => r.tag_name === reqTag && !r.draft)
      return hit ? Response.json(hit) : new Response('not found', { status: 404 })
    }
    if (method === 'GET' && url.startsWith('https://api.cnb.cool/KettuAI/kettu/-/releases?')) {
      return Response.json([...cnbReleases.values()])
    }
    if (method === 'POST' && url === 'https://api.cnb.cool/KettuAI/kettu/-/releases') {
      const id = `rel_${nextReleaseSeq++}`
      const created: MockRelease = {
        id,
        tag_name: String(jsonBody.tag_name || ''),
        name: typeof jsonBody.name === 'string' ? jsonBody.name : undefined,
        body: typeof jsonBody.body === 'string' ? jsonBody.body : undefined,
        draft: Boolean(jsonBody.draft),
        prerelease: Boolean(jsonBody.prerelease),
        is_latest: jsonBody.make_latest === 'true',
        assets: [],
      }
      cnbReleases.set(id, created)
      return Response.json(created, { status: 201 })
    }
    const uploadUrlMatch =
      /^https:\/\/api\.cnb\.cool\/KettuAI\/kettu\/-\/releases\/([^/]+)\/asset-upload-url$/.exec(url)
    if (method === 'POST' && uploadUrlMatch) {
      const releaseId = uploadUrlMatch[1]
      const assetName = String(jsonBody.asset_name || '')
      return Response.json({
        expires_in_sec: 300,
        upload_url: `https://cos.example.test/upload/${releaseId}/${encodeURIComponent(assetName)}`,
        verify_url: `/KettuAI/kettu/-/releases/${releaseId}/asset-upload-confirmation/tok123/${encodeURIComponent(assetName)}`,
      })
    }
    const cosPutMatch = /^https:\/\/cos\.example\.test\/upload\/([^/]+)\/(.+)$/.exec(url)
    if (method === 'PUT' && cosPutMatch) {
      const [, releaseId, rawName] = cosPutMatch
      const name = decodeURIComponent(rawName)
      const blob = init.body as Blob
      const buf = Buffer.from(await blob.arrayBuffer())
      uploadedPayloads.set(`${releaseId}:${name}`, buf)
      return new Response('', { status: 200 })
    }
    const confirmMatch =
      /^https:\/\/api\.cnb\.cool\/KettuAI\/kettu\/-\/releases\/([^/]+)\/asset-upload-confirmation\/tok123\/(.+)$/.exec(
        url,
      )
    if (method === 'POST' && confirmMatch) {
      const [, releaseId, rawName] = confirmMatch
      const name = decodeURIComponent(rawName)
      const rel = cnbReleases.get(releaseId)
      const buf = uploadedPayloads.get(`${releaseId}:${name}`)
      if (rel && buf && name !== dropVerifiedAsset) {
        rel.assets = (rel.assets || []).filter((a) => a.name !== name)
        rel.assets.push({ id: `asset_${name}`, name, size: buf.length })
      }
      return Response.json({ ok: true })
    }
    const singleRelMatch = /^https:\/\/api\.cnb\.cool\/KettuAI\/kettu\/-\/releases\/([^/]+)$/.exec(
      url,
    )
    if (singleRelMatch) {
      const releaseId = singleRelMatch[1]
      const rel = cnbReleases.get(releaseId)
      if (!rel) return new Response('not found', { status: 404 })
      if (method === 'GET') return Response.json(rel)
      if (method === 'PATCH') {
        if (typeof jsonBody.name === 'string') rel.name = jsonBody.name
        if (typeof jsonBody.body === 'string') rel.body = jsonBody.body
        if (typeof jsonBody.draft === 'boolean') rel.draft = jsonBody.draft
        if (typeof jsonBody.prerelease === 'boolean') rel.prerelease = jsonBody.prerelease
        rel.is_latest = jsonBody.make_latest === 'true'
        return Response.json(rel)
      }
      if (method === 'DELETE') {
        cnbReleases.delete(releaseId)
        return new Response(null, { status: 204 })
      }
    }
    const delAssetMatch =
      /^https:\/\/api\.cnb\.cool\/KettuAI\/kettu\/-\/releases\/([^/]+)\/assets\/([^/]+)$/.exec(url)
    if (method === 'DELETE' && delAssetMatch) {
      const [, releaseId, assetId] = delAssetMatch
      const rel = cnbReleases.get(releaseId)
      if (rel) {
        rel.assets = (rel.assets || []).filter((a) => a.id !== assetId)
      }
      return new Response(null, { status: 204 })
    }

    // CNB 公网匿名下载验收路由
    const dlMatch =
      /^https:\/\/cnb\.cool\/KettuAI\/kettu\/-\/releases\/(?:download\/[^/]+|latest\/download)\/(.+)$/.exec(
        url,
      )
    if (method === 'GET' && dlMatch) {
      const name = decodeURIComponent(dlMatch[1])
      const buf = files.get(name)
      if (!buf) return new Response('not found', { status: 404 })
      if (headers.range === 'bytes=0-63') {
        return new Response(new Uint8Array(buf.subarray(0, 64)), {
          status: 206,
          headers: { 'Content-Range': `bytes 0-63/${buf.length}` },
        })
      }
      return new Response(new Uint8Array(buf), { status: 200 })
    }

    throw new Error(`未处理的模拟请求: ${method} ${url}`)
  }

  return { fetchImpl, calls, cnbReleases }
}

describe('sync-cnb-release', () => {
  it('sorts semver tags and prunes only releases beyond keepCount while protecting current and latest', () => {
    expect(compareSemverTags('v0.1.9', 'v0.1.10')).toBeLessThan(0)
    const pruned = selectReleasesToPrune(
      [
        { id: '1', tag_name: 'v0.1.50', draft: false, is_latest: true },
        { id: '2', tag_name: 'v0.1.49', draft: false },
        { id: '3', tag_name: 'v0.1.48', draft: false },
        { id: '4', tag_name: 'v0.1.47', draft: false },
        { id: '5', tag_name: 'v0.1.46', draft: true },
        { id: '6', tag_name: 'nightly', draft: false },
      ],
      2,
      'v0.1.48',
    )
    // 保留 v0.1.50 / v0.1.49（前 2 个）与受保护的 v0.1.48，仅淘汰 v0.1.47
    expect(pruned.map((r) => r.tag_name)).toEqual(['v0.1.47'])
  })

  it('creates draft first, uploads assets without leaking CNB token to presigned URL, promotes atomically, and prunes old releases', async () => {
    const { fetchImpl, calls, cnbReleases } = createMockEnvironment({
      version: '0.1.50',
      latestTag: 'v0.1.50',
      existingCnbReleases: [
        {
          id: 'old_49',
          tag_name: 'v0.1.49',
          draft: false,
          assets: [{ id: 'a49', name: 'old.dmg' }],
        },
        {
          id: 'old_48',
          tag_name: 'v0.1.48',
          draft: false,
          assets: [{ id: 'a48', name: 'old.dmg' }],
        },
      ],
    })

    const result = await syncReleaseToCnb({
      version: '0.1.50',
      githubRepo: 'KettuAI/Kettu',
      githubToken: 'gh-test-token',
      cnbRepo: 'KettuAI/kettu',
      cnbToken: 'cnb-secret-token',
      keepReleases: 2,
      concurrency: 1,
      fetchImpl,
      wait: noWait,
    })

    expect(result.isLatest).toBe(true)
    expect(result.assetCount).toBe(3)
    expect(result.prunedTags).toEqual(['v0.1.48'])
    expect(cnbReleases.has('old_48')).toBe(false)
    expect(cnbReleases.has('old_49')).toBe(true)

    // 验证创建时为 draft: true，且预签名 PUT 绝不携带 CNB Bearer Token
    const createCall = calls.find(
      (c) => c.method === 'POST' && c.url === 'https://api.cnb.cool/KettuAI/kettu/-/releases',
    )
    expect(createCall?.body).toMatchObject({
      tag_name: 'v0.1.50',
      draft: true,
      make_latest: 'false',
    })

    const putCalls = calls.filter((c) => c.method === 'PUT')
    expect(putCalls).toHaveLength(3)
    for (const p of putCalls) {
      expect(p.headers.authorization).toBeUndefined()
    }
    // 大文件必须在清单文件之前上传
    expect(putCalls[0]?.url).toContain('Kettu-0.1.50-arm64.dmg')

    // 验证最后一步 PATCH 转正并设 make_latest: 'true'
    const patchCall = calls.find((c) => c.method === 'PATCH')
    expect(patchCall?.body).toMatchObject({ draft: false, make_latest: 'true' })
  })

  it('refuses to publish draft if any asset is missing on CNB after upload', async () => {
    const { fetchImpl, calls } = createMockEnvironment({
      version: '0.1.50',
      dropVerifiedAsset: 'latest-mac.yml.sig',
    })

    await expect(
      syncReleaseToCnb({
        version: '0.1.50',
        githubRepo: 'KettuAI/Kettu',
        cnbRepo: 'KettuAI/kettu',
        cnbToken: 'cnb-secret-token',
        fetchImpl,
        wait: noWait,
      }),
    ).rejects.toThrow(/缺少资产 latest-mac\.yml\.sig/)

    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
  })

  it('does not overwrite latest when backfilling an older version', async () => {
    const { fetchImpl, calls } = createMockEnvironment({
      version: '0.1.49',
      latestTag: 'v0.1.50',
    })

    const result = await syncReleaseToCnb({
      version: '0.1.49',
      githubRepo: 'KettuAI/Kettu',
      cnbRepo: 'KettuAI/kettu',
      cnbToken: 'cnb-secret-token',
      fetchImpl,
      wait: noWait,
    })

    expect(result.isLatest).toBe(false)
    const patchCall = calls.find((c) => c.method === 'PATCH')
    expect(patchCall?.body).toMatchObject({ draft: false, make_latest: 'false' })
  })

  it('prunes releases strictly within the requested tagPrefix without touching other prefixes', () => {
    const mixed: MockRelease[] = [
      { id: 'd50', tag_name: 'v0.1.50', draft: false, is_latest: true },
      { id: 'd49', tag_name: 'v0.1.49', draft: false },
      { id: 'd48', tag_name: 'v0.1.48', draft: false },
      { id: 'a21', tag_name: 'android-v0.0.21', draft: false },
      { id: 'a20', tag_name: 'android-v0.0.20', draft: false },
      { id: 'a19', tag_name: 'android-v0.0.19', draft: false },
    ]

    expect(
      selectReleasesToPrune(mixed, 2, 'android-v0.0.21', 'android-v').map((r) => r.tag_name),
    ).toEqual(['android-v0.0.19'])
    expect(selectReleasesToPrune(mixed, 2, 'v0.1.50', 'v').map((r) => r.tag_name)).toEqual([
      'v0.1.48',
    ])
  })

  it('mirrors Android APK under android-v prefix, filters out AAB, never touches desktop latest, and prunes only Android releases', async () => {
    const apkBytes = Buffer.alloc(192, 0x50)
    const aabBytes = Buffer.alloc(256, 0x42)
    const sumsBytes = Buffer.from(
      `${createHash('sha256').update(apkBytes).digest('hex')}  Kettu.apk\n`,
      'utf8',
    )
    const { fetchImpl, calls, cnbReleases } = createMockEnvironment({
      githubRepo: 'KettuAI/android',
      version: '0.0.21',
      latestTag: 'v0.0.21',
      files: new Map([
        ['Kettu.aab', aabBytes],
        ['Kettu.apk', apkBytes],
        ['sha256sums.txt', sumsBytes],
      ]),
      existingCnbReleases: [
        {
          id: 'desk_50',
          tag_name: 'v0.1.50',
          draft: false,
          is_latest: true,
          assets: [{ id: 'd50', name: 'Kettu.dmg' }],
        },
        {
          id: 'desk_49',
          tag_name: 'v0.1.49',
          draft: false,
          assets: [{ id: 'd49', name: 'Kettu.dmg' }],
        },
        {
          id: 'and_20',
          tag_name: 'android-v0.0.20',
          draft: false,
          assets: [{ id: 'a20', name: 'Kettu.apk' }],
        },
        {
          id: 'and_19',
          tag_name: 'android-v0.0.19',
          draft: false,
          assets: [{ id: 'a19', name: 'Kettu.apk' }],
        },
      ],
    })

    const result = await syncReleaseToCnb({
      version: '0.0.21',
      githubRepo: 'KettuAI/android',
      cnbRepo: 'KettuAI/kettu',
      cnbToken: 'cnb-secret-token',
      cnbTagPrefix: 'android-v',
      cnbTitlePrefix: 'Kettu Android ',
      cnbTargetCommitish: 'main',
      allowLatest: false,
      assetAllowlist: ['Kettu.apk', 'sha256sums.txt'],
      keepReleases: 2,
      concurrency: 1,
      fetchImpl,
      wait: noWait,
    })

    expect(result.tag).toBe('android-v0.0.21')
    expect(result.isLatest).toBe(false)
    expect(result.assetCount).toBe(2)
    expect(result.skipped).toBe(false)
    expect(result.prunedTags).toEqual(['android-v0.0.19'])
    // 桌面端版本绝对不能被误删，且 latest 标记保持不动
    expect(cnbReleases.has('desk_50')).toBe(true)
    expect(cnbReleases.get('desk_50')?.is_latest).toBe(true)
    expect(cnbReleases.has('desk_49')).toBe(true)
    expect(cnbReleases.has('and_20')).toBe(true)
    expect(cnbReleases.has('and_19')).toBe(false)

    // 不得查询 /releases/latest，不得下载/上传 Kettu.aab
    expect(calls.some((c) => c.url.endsWith('/releases/latest'))).toBe(false)
    const putUrls = calls.filter((c) => c.method === 'PUT').map((c) => c.url)
    expect(putUrls).toHaveLength(2)
    expect(putUrls[0]).toContain('Kettu.apk')
    expect(putUrls[1]).toContain('sha256sums.txt')
    expect(putUrls.some((u) => u.includes('Kettu.aab'))).toBe(false)

    // 创建与转正时必须保持 make_latest: 'false' 且使用独立标签与标题
    const createCall = calls.find(
      (c) => c.method === 'POST' && c.url === 'https://api.cnb.cool/KettuAI/kettu/-/releases',
    )
    expect(createCall?.body).toMatchObject({
      tag_name: 'android-v0.0.21',
      target_commitish: 'main',
      name: 'Kettu Android 0.0.21',
      draft: true,
      make_latest: 'false',
    })
    const patchCall = calls.find((c) => c.method === 'PATCH')
    expect(patchCall?.body).toMatchObject({
      name: 'Kettu Android 0.0.21',
      draft: false,
      make_latest: 'false',
    })

    // 匿名验收检查了 sha256sums.txt 与 Kettu.apk Range 206，且未访问 latest/download
    expect(
      calls.some(
        (c) =>
          c.url ===
          'https://cnb.cool/KettuAI/kettu/-/releases/download/android-v0.0.21/sha256sums.txt',
      ),
    ).toBe(true)
    expect(
      calls.some(
        (c) =>
          c.url ===
            'https://cnb.cool/KettuAI/kettu/-/releases/download/android-v0.0.21/Kettu.apk' &&
          c.headers.range === 'bytes=0-63',
      ),
    ).toBe(true)
    expect(calls.some((c) => c.url.includes('/releases/latest/download/'))).toBe(false)
  })

  it('skips downloading and uploading when skipIfSynced is true and CNB already has all matching assets', async () => {
    const apkBytes = Buffer.alloc(128, 0x51)
    const sumsBytes = Buffer.from('abc  Kettu.apk\n', 'utf8')
    const { fetchImpl, calls } = createMockEnvironment({
      githubRepo: 'KettuAI/android',
      version: '0.0.21',
      files: new Map([
        ['Kettu.apk', apkBytes],
        ['sha256sums.txt', sumsBytes],
      ]),
      existingCnbReleases: [
        {
          id: 'and_21',
          tag_name: 'android-v0.0.21',
          draft: false,
          assets: [
            { id: 'a_apk', name: 'Kettu.apk', size: apkBytes.length },
            { id: 'a_sum', name: 'sha256sums.txt', size: sumsBytes.length },
          ],
        },
      ],
    })

    const result = await syncReleaseToCnb({
      version: '0.0.21',
      githubRepo: 'KettuAI/android',
      cnbRepo: 'KettuAI/kettu',
      cnbToken: 'cnb-secret-token',
      cnbTagPrefix: 'android-v',
      allowLatest: false,
      assetAllowlist: ['Kettu.apk', 'sha256sums.txt'],
      skipIfSynced: true,
      fetchImpl,
      wait: noWait,
    })

    expect(result).toEqual({
      tag: 'android-v0.0.21',
      releaseId: 'and_21',
      isLatest: false,
      assetCount: 2,
      prunedTags: [],
      skipped: true,
    })
    expect(calls.some((c) => c.method === 'PUT' || c.method === 'PATCH')).toBe(false)
    expect(calls.some((c) => c.url.includes('/releases/assets/'))).toBe(false)
  })

  it('repairs incomplete release even when skipIfSynced is true', async () => {
    const apkBytes = Buffer.alloc(128, 0x52)
    const sumsBytes = Buffer.from('def  Kettu.apk\n', 'utf8')
    const { fetchImpl, calls } = createMockEnvironment({
      githubRepo: 'KettuAI/android',
      version: '0.0.21',
      files: new Map([
        ['Kettu.apk', apkBytes],
        ['sha256sums.txt', sumsBytes],
      ]),
      existingCnbReleases: [
        {
          id: 'and_21',
          tag_name: 'android-v0.0.21',
          draft: false,
          assets: [{ id: 'a_apk', name: 'Kettu.apk', size: apkBytes.length }],
        },
      ],
    })

    const result = await syncReleaseToCnb({
      version: '0.0.21',
      githubRepo: 'KettuAI/android',
      cnbRepo: 'KettuAI/kettu',
      cnbToken: 'cnb-secret-token',
      cnbTagPrefix: 'android-v',
      allowLatest: false,
      assetAllowlist: ['Kettu.apk', 'sha256sums.txt'],
      skipIfSynced: true,
      fetchImpl,
      wait: noWait,
    })

    expect(result.skipped).toBe(false)
    expect(result.assetCount).toBe(2)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2)
  })
})
