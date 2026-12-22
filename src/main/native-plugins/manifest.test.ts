// 客户端原生插件分发清单（manifest.ts）单元测试：
// 覆盖 Ed25519 验签/拒签、SHA-256 与体积校验、双线路回退与仅 GitHub 约束、原子落盘与版本回滚。

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  type NativePluginManifestEntry,
  type SignedReleaseManifest,
} from '@shared/native-plugins'
import { updateFileMessage } from '../update-sources'
import {
  channelManifestSigningBytes,
  downloadToTempFile,
  exportRawEd25519PublicKey,
  fetchSignedChannelManifest,
  fetchSignedReleaseManifest,
  installNativePluginBinary,
  mirrorSourcesFromSignedList,
  NativePluginError,
  pluginBinaryPath,
  pluginRootDir,
  resolveBinaryUrls,
  resolveChannelManifestUrls,
  resolveManifestUrls,
  rollbackNativePluginVersion,
  selectCompatibleChannelRelease,
  signReleaseManifest,
  verifyChannelManifest,
  verifyReleaseManifest,
  type NativePluginFetcher,
  type NativePluginFetchResponse,
} from './manifest'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-native-manifest-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeEd25519Keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKey,
    privateKey,
    rawPublicKey: exportRawEd25519PublicKey(publicKey),
  }
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeBinaryResponse(bytes: Uint8Array, status = 200): NativePluginFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    text: async () => Buffer.from(bytes).toString('utf8'),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const mid = Math.max(1, Math.floor(bytes.length / 2))
        if (bytes.length > 1) {
          controller.enqueue(bytes.subarray(0, mid))
          controller.enqueue(bytes.subarray(mid))
        } else if (bytes.length === 1) {
          controller.enqueue(bytes)
        }
        controller.close()
      },
    }),
  }
}

function makeJsonResponse(body: unknown, status = 200): NativePluginFetchResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const buf = Buffer.from(text, 'utf8')
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    text: async () => text,
    body: null,
  }
}

function makeEntry(
  bytes: Uint8Array,
  overrides: Partial<NativePluginManifestEntry> = {},
): NativePluginManifestEntry {
  return {
    id: 'sh.kettu.dynamic-island',
    name: 'Dynamic Island',
    version: '0.1.51',
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'desktop',
    platforms: ['darwin'],
    binaryName: 'kettu-island',
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    urls: {
      mirror: 'https://download.kettu.sh/download/v0.1.51/kettu-island',
      github: 'https://github.com/KettuAI/Kettu/releases/download/v0.1.51/kettu-island',
    },
    minProtocolVersion: 4,
    maxProtocolVersion: 4,
    ...overrides,
  }
}

describe('Ed25519 发版清单签名校验', () => {
  it('有效 Ed25519 签名与完整字段校验通过', () => {
    const keys = makeEd25519Keys()
    const payload = Buffer.from('#!/bin/sh\necho ok\n', 'utf8')
    const signed = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(payload)],
      },
      keys.privateKey,
    )

    const result = verifyReleaseManifest(signed, {
      keys: [keys.rawPublicKey],
      expectedKettuVersion: '0.1.51',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.plugins).toHaveLength(1)
      expect(result.manifest.plugins[0]!.id).toBe('sh.kettu.dynamic-island')
    }
  })

  it('清单内容被篡改或使用非受信任私钥签名时严格拒签', () => {
    const trusted = makeEd25519Keys()
    const attacker = makeEd25519Keys()
    const payload = Buffer.from('island-binary-v1', 'utf8')
    const signed = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(payload)],
      },
      trusted.privateKey,
    )

    // 1. 篡改任意条目字段（如修改 SHA-256 或下载地址）
    const tampered: SignedReleaseManifest = {
      ...signed,
      plugins: [
        {
          ...signed.plugins[0]!,
          urls: {
            github: 'https://evil.example.com/kettu-island',
          },
        },
      ],
    }
    const tamperedRes = verifyReleaseManifest(tampered, { keys: [trusted.rawPublicKey] })
    expect(tamperedRes).toMatchObject({ ok: false, reason: 'untrusted' })

    // 2. 攻击者私钥自签
    const forged = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(payload)],
      },
      attacker.privateKey,
    )
    const forgedRes = verifyReleaseManifest(forged, { keys: [trusted.rawPublicKey] })
    expect(forgedRes).toMatchObject({ ok: false, reason: 'untrusted' })
  })

  it('拒绝版本不匹配的清单与包含路径穿越的恶意条目', () => {
    const keys = makeEd25519Keys()
    const payload = Buffer.from('binary', 'utf8')
    const signed = signReleaseManifest(
      {
        kettuVersion: '0.1.50',
        releasedAt: '2026-12-01T00:00:00Z',
        plugins: [makeEntry(payload)],
      },
      keys.privateKey,
    )
    expect(
      verifyReleaseManifest(signed, {
        keys: [keys.rawPublicKey],
        expectedKettuVersion: '0.1.51',
      }),
    ).toMatchObject({ ok: false, reason: 'version_mismatch' })

    const traversal = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T00:00:00Z',
        plugins: [makeEntry(payload, { binaryName: '../evil' })],
      },
      keys.privateKey,
    )
    expect(verifyReleaseManifest(traversal, { keys: [keys.rawPublicKey] })).toMatchObject({
      ok: false,
      reason: 'invalid',
    })
  })
})

describe('双线路路由与清单拉取回退', () => {
  it('auto 且开启云服务时优先走镜像，失败后回退 GitHub Release', async () => {
    const keys = makeEd25519Keys()
    const payload = Buffer.from('island-binary', 'utf8')
    const signed = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(payload)],
      },
      keys.privateKey,
    )

    const requested: string[] = []
    const fetcher: NativePluginFetcher = async (url) => {
      requested.push(url)
      if (url.startsWith('https://download.kettu.sh/')) {
        return makeJsonResponse('service unavailable', 503)
      }
      return makeJsonResponse(signed, 200)
    }

    const res = await fetchSignedReleaseManifest({
      kettuVersion: '0.1.51',
      route: { downloadSource: 'auto', cloudEnabled: true },
      keys: [keys.rawPublicKey],
      fetcher,
    })

    expect(res.source).toBe('github')
    expect(requested).toHaveLength(2)
    expect(requested[0]).toContain('download.kettu.sh')
    expect(requested[1]).toContain('github.com')
  })

  it('仅 GitHub 模式或本地模式绝不请求 download.kettu.sh', () => {
    const githubOnly = resolveManifestUrls('0.1.51', {
      downloadSource: 'github',
      cloudEnabled: true,
    })
    expect(githubOnly.map((item) => item.source)).toEqual(['github'])
    expect(githubOnly[0]!.url).toContain('github.com')

    const localMode = resolveManifestUrls('0.1.51', {
      downloadSource: 'auto',
      cloudEnabled: false,
    })
    expect(localMode.map((item) => item.source)).toEqual(['github'])

    const entry = makeEntry(Buffer.from('bin', 'utf8'))
    const binaryUrls = resolveBinaryUrls(entry, {
      downloadSource: 'auto',
      cloudEnabled: false,
    })
    expect(binaryUrls.map((item) => item.source)).toEqual(['github'])
  })

  it('清单验签全部不通过时严格抛 untrusted 错误', async () => {
    const trusted = makeEd25519Keys()
    const attacker = makeEd25519Keys()
    const forged = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(Buffer.from('evil', 'utf8'))],
      },
      attacker.privateKey,
    )

    const fetcher: NativePluginFetcher = async () => makeJsonResponse(forged, 200)
    await expect(
      fetchSignedReleaseManifest({
        kettuVersion: '0.1.51',
        route: { downloadSource: 'github', cloudEnabled: true },
        keys: [trusted.rawPublicKey],
        fetcher,
      }),
    ).rejects.toMatchObject({ name: 'NativePluginError', code: 'untrusted' })
  })
})

describe('原子下载、SHA-256 校验、权限设置与版本回滚', () => {
  it('校验 SHA-256 与条目签名通过后原子落盘并设置可执行权限 0o755', async () => {
    const baseDir = await makeTempDir()
    const keys = makeEd25519Keys()
    const bytes = Buffer.from('#!/bin/sh\necho dynamic-island\n', 'utf8')
    const entrySig = cryptoSign(
      null,
      updateFileMessage('kettu-island', bytes),
      keys.privateKey,
    ).toString('base64')
    const entry = makeEntry(bytes, { signature: entrySig })

    const stages: string[] = []
    const fetcher: NativePluginFetcher = async (url) => {
      if (url.includes('download.kettu.sh')) return makeBinaryResponse(bytes, 200)
      return makeBinaryResponse(Buffer.alloc(0), 404)
    }

    const installed = await installNativePluginBinary(entry, {
      baseDir,
      route: { downloadSource: 'auto', cloudEnabled: true },
      appVersion: '0.1.51',
      platform: 'darwin',
      keys: [keys.rawPublicKey],
      fetcher,
      onProgress: (p) => stages.push(p.stage),
    })

    expect(installed.source).toBe('mirror')
    expect(installed.sha256).toBe(entry.sha256)
    expect(installed.sizeBytes).toBe(bytes.byteLength)
    expect(installed.binaryPath).toBe(
      pluginBinaryPath(baseDir, entry.id, entry.version, entry.binaryName),
    )
    expect(stages).toContain('downloading')
    expect(stages).toContain('verifying')

    const onDisk = await readFile(installed.binaryPath)
    expect(onDisk.equals(bytes)).toBe(true)
    if (process.platform !== 'win32') {
      const info = await stat(installed.binaryPath)
      expect(info.mode & 0o777).toBe(0o755)
    }
  })

  it('下载内容 SHA-256 被篡改时严格拒绝落盘且无临时残留', async () => {
    const baseDir = await makeTempDir()
    const goodBytes = Buffer.from('trusted-binary-content', 'utf8')
    const badBytes = Buffer.from('tampered-binary-conten', 'utf8') // 等长但字节被改
    const entry = makeEntry(goodBytes)

    const fetcher: NativePluginFetcher = async () => makeBinaryResponse(badBytes, 200)

    await expect(
      installNativePluginBinary(entry, {
        baseDir,
        route: { downloadSource: 'auto', cloudEnabled: true },
        appVersion: '0.1.51',
        platform: 'darwin',
        fetcher,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof NativePluginError && err.code === 'integrity',
    )

    // 绝不写入正式目录
    await expect(stat(pluginRootDir(baseDir, entry.id))).rejects.toThrow()
  })

  it('镜像文件损坏时自动回退 GitHub 下载正版并通过校验', async () => {
    const baseDir = await makeTempDir()
    const goodBytes = Buffer.from('official-binary-v1', 'utf8')
    const corruptMirrorBytes = Buffer.from('corrupt-mirror-v1!', 'utf8')
    const entry = makeEntry(goodBytes)

    const fetcher: NativePluginFetcher = async (url) => {
      if (url.includes('download.kettu.sh')) return makeBinaryResponse(corruptMirrorBytes, 200)
      return makeBinaryResponse(goodBytes, 200)
    }

    const installed = await installNativePluginBinary(entry, {
      baseDir,
      route: { downloadSource: 'auto', cloudEnabled: true },
      appVersion: '0.1.51',
      platform: 'darwin',
      fetcher,
    })

    expect(installed.source).toBe('github')
    expect((await readFile(installed.binaryPath)).equals(goodBytes)).toBe(true)
  })

  it('按版本目录隔离保留上一版本并支持完整回滚与损坏拒回滚', async () => {
    const baseDir = await makeTempDir()
    const v1Bytes = Buffer.from('binary-v0.1.50', 'utf8')
    const v2Bytes = Buffer.from('binary-v0.1.51', 'utf8')
    const v3Bytes = Buffer.from('binary-v0.1.52', 'utf8')

    const v1Entry = makeEntry(v1Bytes, { version: '0.1.50' })
    const v2Entry = makeEntry(v2Bytes, { version: '0.1.51' })
    const v3Entry = makeEntry(v3Bytes, { version: '0.1.52' })

    const installWith = (entry: NativePluginManifestEntry, bytes: Buffer, keepPrev?: string) =>
      installNativePluginBinary(entry, {
        baseDir,
        route: { downloadSource: 'github', cloudEnabled: true },
        appVersion: entry.version,
        platform: 'darwin',
        keepPreviousVersion: keepPrev ?? null,
        fetcher: async () => makeBinaryResponse(bytes, 200),
      })

    const r1 = await installWith(v1Entry, v1Bytes)
    const r2 = await installWith(v2Entry, v2Bytes, '0.1.50')
    // v1 被保留用于回滚
    await expect(stat(r1.binaryPath)).resolves.toBeDefined()
    await expect(stat(r2.binaryPath)).resolves.toBeDefined()

    // 升到 v3，保留 v2，清理更老的 v1
    await installWith(v3Entry, v3Bytes, '0.1.51')
    await expect(stat(r1.binaryPath)).rejects.toThrow()
    await expect(stat(r2.binaryPath)).resolves.toBeDefined()

    // 成功回滚到 v2
    const rolled = await rollbackNativePluginVersion({
      baseDir,
      pluginId: v2Entry.id,
      previousVersion: '0.1.51',
      binaryName: v2Entry.binaryName,
      expectedSha256: v2Entry.sha256,
      expectedSizeBytes: v2Entry.sizeBytes,
    })
    expect(rolled.version).toBe('0.1.51')
    expect(rolled.sha256).toBe(v2Entry.sha256)

    // 如果磁盘上保留的 v2 被篡改，回滚必须严格拒绝
    await chmod(r2.binaryPath, 0o644)
    await writeFile(r2.binaryPath, Buffer.from('tampered-v2!!!', 'utf8'))
    await expect(
      rollbackNativePluginVersion({
        baseDir,
        pluginId: v2Entry.id,
        previousVersion: '0.1.51',
        binaryName: v2Entry.binaryName,
        expectedSha256: v2Entry.sha256,
      }),
    ).rejects.toMatchObject({ name: 'NativePluginError', code: 'integrity' })
  })
})

describe('独立原生插件频道清单（schema v2）与协议兼容筛选', () => {
  it('校验 Ed25519 频道签名并按协议范围与 minKettuVersion 选出最高兼容版本', async () => {
    const keys = makeEd25519Keys()
    const v10 = makeEntry(Buffer.from('v1.0.0', 'utf8'), {
      version: '1.0.0',
      minProtocolVersion: 4,
      maxProtocolVersion: 4,
      minKettuVersion: '0.1.60',
    })
    const v11 = makeEntry(Buffer.from('v1.1.0', 'utf8'), {
      version: '1.1.0',
      minProtocolVersion: 4,
      maxProtocolVersion: 4,
      minKettuVersion: '0.1.64',
    })
    const v20 = makeEntry(Buffer.from('v2.0.0', 'utf8'), {
      version: '2.0.0',
      minProtocolVersion: 5,
      maxProtocolVersion: 5,
      minKettuVersion: '0.2.0',
    })

    const unsigned = {
      schemaVersion: 2 as const,
      pluginId: DYNAMIC_ISLAND_PLUGIN_ID,
      releasedAt: '2026-12-13T00:00:00Z',
      releases: [v20, v11, v10],
    }
    const sig = cryptoSign(null, channelManifestSigningBytes(unsigned), keys.privateKey).toString(
      'base64url',
    )
    const signed = { ...unsigned, signature: sig }

    const verified = verifyChannelManifest(signed, {
      keys: [keys.rawPublicKey],
      expectedPluginId: DYNAMIC_ISLAND_PLUGIN_ID,
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) return

    // 协议 v4 且 Kettu 0.1.64：自动忽略要求协议 v5 的 2.0.0，选中 1.1.0
    const forV4New = selectCompatibleChannelRelease(verified.manifest, {
      platform: 'darwin',
      arch: 'arm64',
      hostProtocolVersion: 4,
      appVersion: '0.1.64',
    })
    expect(forV4New?.version).toBe('1.1.0')

    // 协议 v4 但 Kettu 0.1.62（低于 1.1.0 的 minKettuVersion 0.1.64）：自动选中 1.0.0
    const forV4Old = selectCompatibleChannelRelease(verified.manifest, {
      platform: 'darwin',
      arch: 'arm64',
      hostProtocolVersion: 4,
      appVersion: '0.1.62',
    })
    expect(forV4Old?.version).toBe('1.0.0')

    // 协议 v5 且 Kettu 0.2.0：选中 2.0.0
    const forV5 = selectCompatibleChannelRelease(verified.manifest, {
      platform: 'darwin',
      arch: 'arm64',
      hostProtocolVersion: 5,
      appVersion: '0.2.0',
    })
    expect(forV5?.version).toBe('2.0.0')

    // 篡改内容后严拒信任
    const tampered = { ...signed, releasedAt: '2099-01-01T00:00:00Z' }
    expect(verifyChannelManifest(tampered, { keys: [keys.rawPublicKey] })).toMatchObject({
      ok: false,
      reason: 'untrusted',
    })

    // 解析双线路 URL 与回退拉取
    const urls = resolveChannelManifestUrls(DYNAMIC_ISLAND_PLUGIN_ID, {
      downloadSource: 'auto',
      cloudEnabled: true,
    })
    expect(urls.map((u) => u.source)).toEqual(['mirror', 'github'])
    expect(urls[0]!.url).toBe(
      `https://download.kettu.sh/native-plugins/${DYNAMIC_ISLAND_PLUGIN_ID}/latest/manifest.json`,
    )
    expect(urls[1]!.url).toBe(
      'https://github.com/KettuAI/plugins/releases/download/dynamic-island-latest/manifest.json',
    )

    const fetched = await fetchSignedChannelManifest({
      pluginId: DYNAMIC_ISLAND_PLUGIN_ID,
      appVersion: '0.1.64',
      route: { downloadSource: 'auto', cloudEnabled: true },
      keys: [keys.rawPublicKey],
      fetcher: async (url) =>
        url.includes('download.kettu.sh')
          ? makeJsonResponse({}, 503)
          : makeJsonResponse(signed, 200),
    })
    expect(fetched.source).toBe('github')
    expect(fetched.manifest.releases).toHaveLength(3)
  })
})

describe('downloadToTempFile stream error handling and backpressure cleanup', () => {
  it('rejects cleanly without uncaught errors when WriteStream emits error before the first drain', async () => {
    const dir = await makeTempDir()
    const tempPath = join(dir, 'before-drain.tmp')

    let readerCancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull() {
        // Keep reader.read() pending until the stream error cancels the reader.
        return new Promise<void>(() => {})
      },
      cancel() {
        readerCancelled = true
      },
    })

    let createdStream: Writable | null = null
    const response: NativePluginFetchResponse = {
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => '',
      body,
    }

    await expect(
      downloadToTempFile(response, tempPath, 1024, 'com.test.stream', undefined, {
        createWriteStream: () => {
          const stream = new Writable({
            write(_chunk, _encoding, callback) {
              callback()
            },
          })
          createdStream = stream
          queueMicrotask(() => {
            const err = Object.assign(new Error('ENOSPC: no space left on device'), {
              code: 'ENOSPC',
            })
            stream.emit('error', err)
          })
          return stream
        },
      }),
    ).rejects.toThrow('ENOSPC: no space left on device')

    expect(createdStream).not.toBeNull()
    expect(createdStream!.destroyed).toBe(true)
    expect(readerCancelled).toBe(true)
  })

  it('rejects cleanly instead of hanging when WriteStream emits error after a drain', async () => {
    const dir = await makeTempDir()
    const tempPath1 = join(dir, 'after-drain-during-read.tmp')
    const chunk = Buffer.alloc(32, 0x61)

    // Case 1: error fires after the first drain while the next reader.read() is pending.
    let reader1Cancelled = false
    let reads1 = 0
    let stream1: Writable | null = null
    const body1 = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads1 += 1
        if (reads1 === 1) {
          controller.enqueue(chunk)
          return
        }
        queueMicrotask(() => {
          stream1?.emit('error', Object.assign(new Error('EIO: disk failure'), { code: 'EIO' }))
        })
        return new Promise<void>(() => {})
      },
      cancel() {
        reader1Cancelled = true
      },
    })

    await expect(
      downloadToTempFile(
        {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: body1,
        },
        tempPath1,
        chunk.byteLength * 2,
        'com.test.stream',
        undefined,
        {
          createWriteStream: () => {
            stream1 = new Writable({
              highWaterMark: 16,
              write(_data, _encoding, callback) {
                setTimeout(() => callback(), 5)
              },
            })
            return stream1
          },
        },
      ),
    ).rejects.toThrow('EIO: disk failure')

    expect(stream1!.destroyed).toBe(true)
    expect(reader1Cancelled).toBe(true)

    // Case 2: error fires after drain right as the reader closes, before out.end().
    const tempPath2 = join(dir, 'after-drain-before-end.tmp')
    let reads2 = 0
    let stream2: Writable | null = null
    const body2 = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads2 += 1
        if (reads2 === 1) {
          controller.enqueue(chunk)
          return
        }
        stream2?.emit('error', Object.assign(new Error('EIO: late write failure'), { code: 'EIO' }))
        controller.close()
      },
    })

    await expect(
      downloadToTempFile(
        {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: body2,
        },
        tempPath2,
        chunk.byteLength,
        'com.test.stream',
        undefined,
        {
          createWriteStream: () => {
            stream2 = new Writable({
              highWaterMark: 16,
              write(_data, _encoding, callback) {
                setTimeout(() => callback(), 5)
              },
            })
            return stream2
          },
        },
      ),
    ).rejects.toThrow('EIO: late write failure')

    expect(stream2!.destroyed).toBe(true)
  })

  it('handles repeated backpressure drains without leaking error or drain listeners', async () => {
    const dir = await makeTempDir()
    const tempPath = join(dir, 'backpressure-clean.tmp')
    const chunkCount = 25
    const chunks = Array.from({ length: chunkCount }, (_, i) => Buffer.alloc(32, (i % 26) + 97))
    const expected = Buffer.concat(chunks)

    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]!)
        } else {
          controller.close()
        }
      },
    })

    const written: Buffer[] = []
    let maxErrorListeners = 0
    let maxDrainListeners = 0
    let createdStream: Writable | null = null

    const result = await downloadToTempFile(
      {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
        body,
      },
      tempPath,
      expected.byteLength,
      'com.test.stream',
      undefined,
      {
        createWriteStream: () => {
          const stream = new Writable({
            highWaterMark: 16,
            write(data, _encoding, callback) {
              maxErrorListeners = Math.max(maxErrorListeners, stream.listenerCount('error'))
              maxDrainListeners = Math.max(maxDrainListeners, stream.listenerCount('drain'))
              written.push(Buffer.from(data))
              queueMicrotask(() => callback())
            },
          })
          createdStream = stream
          return stream
        },
      },
    )

    expect(result.sizeBytes).toBe(expected.byteLength)
    expect(result.sha256).toBe(sha256Hex(expected))
    expect(Buffer.concat(written).equals(expected)).toBe(true)
    expect(maxErrorListeners).toBe(1)
    expect(maxDrainListeners).toBeLessThanOrEqual(1)
    expect(createdStream!.listenerCount('error')).toBe(0)
    expect(createdStream!.listenerCount('drain')).toBe(0)
    expect(createdStream!.listenerCount('close')).toBe(0)
  })

  it('aborts downloadToTempFile mid-stream, destroys write stream, and cancels reader', async () => {
    const dir = await makeTempDir()
    const tempPath = join(dir, 'abort-mid-stream.tmp')
    const chunk = Buffer.from('first-chunk-bytes', 'utf8')
    const controller = new AbortController()

    let pullCount = 0
    let readerCancelled = false
    let firstChunkSent!: () => void
    const firstChunkDelivered = new Promise<void>((resolve) => {
      firstChunkSent = resolve
    })

    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        pullCount += 1
        if (pullCount === 1) {
          streamController.enqueue(chunk)
          return
        }
        firstChunkSent()
        return new Promise<void>(() => {})
      },
      cancel() {
        readerCancelled = true
      },
    })

    let createdStream: Writable | null = null
    const downloadPromise = downloadToTempFile(
      {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
        body,
      },
      tempPath,
      chunk.byteLength * 4,
      'com.test.abort-stream',
      undefined,
      {
        signal: controller.signal,
        createWriteStream: () => {
          const stream = new Writable({
            write(_data, _encoding, callback) {
              callback()
            },
          })
          createdStream = stream
          return stream
        },
      },
    )

    await firstChunkDelivered
    controller.abort(Object.assign(new Error('cancelled by uninstall'), { name: 'AbortError' }))

    await expect(downloadPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(createdStream).not.toBeNull()
    expect(createdStream!.destroyed).toBe(true)
    expect(readerCancelled).toBe(true)
  })

  it('installNativePluginBinary cleans up staging dir and never commits when aborted mid-fetch or before commit', async () => {
    const baseDir = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho aborted\n', 'utf8')
    const entry = makeEntry(bytes)

    // Case 1: fetcher ignores signal and resolves after abort -> rejects immediately & cancels late body.
    const c1 = new AbortController()
    let resolveLateFetch!: (res: NativePluginFetchResponse) => void
    const lateFetch = new Promise<NativePluginFetchResponse>((resolve) => {
      resolveLateFetch = resolve
    })
    let lateBodyCancelled = false

    const p1 = installNativePluginBinary(entry, {
      baseDir,
      route: { downloadSource: 'github', cloudEnabled: true },
      appVersion: '0.1.85',
      platform: 'darwin',
      signal: c1.signal,
      fetcher: () => lateFetch,
    })

    c1.abort(Object.assign(new Error('plugin uninstalled'), { name: 'AbortError' }))
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })

    resolveLateFetch({
      ok: true,
      status: 200,
      arrayBuffer: async () => Uint8Array.from(bytes).buffer,
      text: async () => bytes.toString('utf8'),
      body: new ReadableStream<Uint8Array>({
        cancel() {
          lateBodyCancelled = true
        },
      }),
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(lateBodyCancelled).toBe(true)
    await expect(stat(pluginRootDir(baseDir, entry.id))).rejects.toThrow()
    expect(await readdir(join(baseDir, '.tmp')).catch(() => [])).toEqual([])

    // Case 2: signal aborts inside withCommitLock before atomic rename -> staging cleaned, no target created.
    const c2 = new AbortController()
    const p2 = installNativePluginBinary(entry, {
      baseDir,
      route: { downloadSource: 'github', cloudEnabled: true },
      appVersion: '0.1.85',
      platform: 'darwin',
      signal: c2.signal,
      fetcher: async () => makeBinaryResponse(bytes, 200),
      withCommitLock: async (commit) => {
        c2.abort(Object.assign(new Error('uninstalled before commit'), { name: 'AbortError' }))
        return commit()
      },
    })

    await expect(p2).rejects.toMatchObject({ name: 'AbortError' })
    await expect(stat(pluginRootDir(baseDir, entry.id))).rejects.toThrow()
    expect(await readdir(join(baseDir, '.tmp')).catch(() => [])).toEqual([])
  })

  it('expands regional mirrors for release-bundled binaries without rewriting independent plugin channels', () => {
    const mirrorSources = [
      { id: 'kettu', url: 'https://download.kettu.sh' },
      { id: 'cnb', url: 'https://cnb.cool/KettuAI/kettu/-/releases' },
    ]
    const route = {
      downloadSource: 'auto' as const,
      cloudEnabled: true,
      mirrorSources,
    }

    const bridgeEntry = makeEntry(Buffer.from('bridge'), {
      id: 'sh.kettu.protocol-bridge',
      urls: {
        mirror:
          'https://download.kettu.sh/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
        github:
          'https://github.com/KettuAI/Kettu/releases/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      },
    })
    expect(resolveBinaryUrls(bridgeEntry, route)).toEqual([
      {
        source: 'mirror',
        url: 'https://download.kettu.sh/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      },
      {
        source: 'mirror',
        url: 'https://cnb.cool/KettuAI/kettu/-/releases/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      },
      {
        source: 'github',
        url: 'https://github.com/KettuAI/Kettu/releases/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      },
    ])

    // Independent plugin channels are mirrored on download.kettu.sh only, never on CNB app releases.
    const channelEntry = makeEntry(Buffer.from('rd'), {
      id: 'sh.kettu.remote-desktop',
      urls: {
        mirror:
          'https://download.kettu.sh/native-plugins/sh.kettu.remote-desktop/v1.1.1/kettu-remote-desktop',
        github:
          'https://github.com/KettuAI/plugins/releases/download/remote-desktop-v1.1.1/kettu-remote-desktop',
      },
    })
    expect(resolveBinaryUrls(channelEntry, route)).toEqual([
      {
        source: 'mirror',
        url: 'https://download.kettu.sh/native-plugins/sh.kettu.remote-desktop/v1.1.1/kettu-remote-desktop',
      },
      {
        source: 'github',
        url: 'https://github.com/KettuAI/plugins/releases/download/remote-desktop-v1.1.1/kettu-remote-desktop',
      },
    ])
    expect(resolveChannelManifestUrls('sh.kettu.remote-desktop', route)).toEqual([
      {
        source: 'mirror',
        url: 'https://download.kettu.sh/native-plugins/sh.kettu.remote-desktop/latest/manifest.json',
      },
      {
        source: 'github',
        url: 'https://github.com/KettuAI/plugins/releases/download/remote-desktop-latest/manifest.json',
      },
    ])

    // Unsigned or missing cached source lists fall back safely to built-in mirrors and clamped timeouts.
    expect(mirrorSourcesFromSignedList(null)).toEqual({
      mirrorSources: [{ id: 'kettu', url: 'https://download.kettu.sh' }],
      connectTimeoutMs: 10_000,
      stallTimeoutMs: 15_000,
    })
    expect(
      mirrorSourcesFromSignedList({
        payload: Buffer.from('{"serial":999,"sources":[]}').toString('base64url'),
        signature: 'invalid',
      }).mirrorSources,
    ).toEqual([{ id: 'kettu', url: 'https://download.kettu.sh' }])
  })

  it('fails over to the next candidate when manifest fetch or binary download times out or stalls', async () => {
    const baseDir = await makeTempDir()
    const keys = makeEd25519Keys()
    const bytes = Buffer.from('#!/bin/sh\necho recovered-after-timeout\n', 'utf8')
    const entry = makeEntry(bytes, {
      id: 'sh.kettu.protocol-bridge',
      binaryName: 'kettu-protocol-bridge',
      urls: {
        mirror:
          'https://download.kettu.sh/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
        github:
          'https://github.com/KettuAI/Kettu/releases/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      },
    })
    const manifest = signReleaseManifest(
      {
        kettuVersion: '0.1.88',
        releasedAt: '2026-12-20T22:10:00Z',
        plugins: [entry],
      },
      keys.privateKey,
    )

    // 1. Manifest fetch hangs on primary mirror -> times out and succeeds on GitHub fallback.
    const manifestUrlsTried: string[] = []
    const manifestResult = await fetchSignedReleaseManifest({
      kettuVersion: '0.1.88',
      route: {
        downloadSource: 'auto',
        cloudEnabled: true,
        connectTimeoutMs: 25,
      },
      keys: [keys.rawPublicKey],
      fetcher: (url, init) => {
        manifestUrlsTried.push(url)
        if (url.startsWith('https://download.kettu.sh/')) {
          return new Promise<NativePluginFetchResponse>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            })
          })
        }
        return Promise.resolve(makeJsonResponse(manifest, 200))
      },
    })
    expect(manifestResult.source).toBe('github')
    expect(manifestUrlsTried).toHaveLength(2)

    // 2. Binary download stalls mid-stream on primary mirror -> times out and succeeds on CNB fallback.
    const binaryUrlsTried: string[] = []
    let stalledStreamCancelled = false
    const installed = await installNativePluginBinary(entry, {
      baseDir,
      route: {
        downloadSource: 'auto',
        cloudEnabled: true,
        mirrorSources: [
          { id: 'kettu', url: 'https://download.kettu.sh' },
          { id: 'cnb', url: 'https://cnb.cool/KettuAI/kettu/-/releases' },
        ],
        connectTimeoutMs: 50,
        stallTimeoutMs: 25,
      },
      appVersion: '0.1.88',
      platform: 'darwin',
      fetcher: async (url) => {
        binaryUrlsTried.push(url)
        if (url.startsWith('https://download.kettu.sh/')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => new ArrayBuffer(0),
            text: async () => '',
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 4))
                // Intentionally never enqueue remaining chunks or close to simulate mid-stream stall.
              },
              cancel() {
                stalledStreamCancelled = true
              },
            }),
          }
        }
        return makeBinaryResponse(bytes, 200)
      },
    })

    expect(stalledStreamCancelled).toBe(true)
    expect(binaryUrlsTried).toEqual([
      'https://download.kettu.sh/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
      'https://cnb.cool/KettuAI/kettu/-/releases/download/v0.1.88/kettu-protocol-bridge-0.1.1-darwin-arm64',
    ])
    expect(installed.source).toBe('mirror')
    expect(await readFile(installed.binaryPath)).toEqual(bytes)
  })

  it('aborts a stalled download first and fails over even when reader.cancel() never settles', async () => {
    const baseDir = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho recovered-after-stall\n', 'utf8')
    const entry = makeEntry(bytes)
    const events: string[] = []

    const installed = await installNativePluginBinary(entry, {
      baseDir,
      route: {
        downloadSource: 'auto',
        cloudEnabled: true,
        connectTimeoutMs: 5_000,
        stallTimeoutMs: 25,
      },
      appVersion: '0.1.51',
      platform: 'darwin',
      fetcher: async (url, init) => {
        if (url === entry.urls.github) return makeBinaryResponse(bytes)
        init?.signal?.addEventListener('abort', () => events.push('abort'), { once: true })
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 4))
            },
            cancel() {
              events.push('cancel')
              return new Promise<void>(() => {})
            },
          }),
        }
      },
    })

    expect(events).toEqual(['abort', 'cancel'])
    expect(installed.source).toBe('github')
    expect(await readFile(installed.binaryPath)).toEqual(bytes)
  })
})

describe('manifest response body limits', () => {
  const route = { downloadSource: 'auto', cloudEnabled: true } as const
  const manifestFetches = [
    {
      name: 'release',
      run: (fetcher: NativePluginFetcher) =>
        fetchSignedReleaseManifest({ kettuVersion: '0.1.51', route, fetcher }),
    },
    {
      name: 'channel',
      run: (fetcher: NativePluginFetcher) =>
        fetchSignedChannelManifest({
          pluginId: DYNAMIC_ISLAND_PLUGIN_ID,
          appVersion: '0.1.51',
          route,
          fetcher,
        }),
    },
  ]

  it.each(manifestFetches)('cancels the body of a non-2xx $name manifest', async ({ run }) => {
    let requests = 0
    let cancelled = 0
    await expect(
      run(async () => {
        requests += 1
        return {
          ...makeJsonResponse('', 503),
          body: new ReadableStream<Uint8Array>({
            cancel() {
              cancelled += 1
            },
          }),
        }
      }),
    ).rejects.toMatchObject({ code: 'network' })
    expect(requests).toBeGreaterThan(0)
    expect(cancelled).toBe(requests)
  })

  it.each(manifestFetches)(
    'stops reading an oversized $name manifest at the limit',
    async ({ run }) => {
      const chunk = new Uint8Array(64 * 1024).fill(0x20)
      let requests = 0
      let cancelled = 0
      let textCalls = 0
      let chunks = 0
      await expect(
        run(async () => {
          requests += 1
          return {
            ...makeJsonResponse(''),
            text: async () => {
              textCalls += 1
              return ' '.repeat(1024 * 1024)
            },
            // Endless: only a reader that enforces the limit itself stops pulling.
            body: new ReadableStream<Uint8Array>({
              pull(controller) {
                chunks += 1
                controller.enqueue(chunk)
              },
              cancel() {
                cancelled += 1
              },
            }),
          }
        }),
      ).rejects.toMatchObject({ code: 'network', message: expect.stringContaining('体积超过上限') })
      expect(textCalls).toBe(0)
      expect(cancelled).toBe(requests)
      expect(chunks).toBeLessThanOrEqual(requests * 10)
    },
  )

  it('decodes a streamed manifest whose chunks split multi-byte characters', async () => {
    const keys = makeEd25519Keys()
    const payload = Buffer.from('binary', 'utf8')
    const manifest = signReleaseManifest(
      {
        kettuVersion: '0.1.51',
        releasedAt: '2026-12-05T12:00:00Z',
        plugins: [makeEntry(payload, { name: '灵动岛' })],
      },
      keys.privateKey,
    )
    const bytes = Buffer.from(JSON.stringify(manifest), 'utf8')
    const result = await fetchSignedReleaseManifest({
      kettuVersion: '0.1.51',
      route,
      keys: [keys.rawPublicKey],
      fetcher: async () => ({
        ...makeJsonResponse(''),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
            controller.close()
          },
        }),
      }),
    })
    expect(result.manifest.plugins[0]?.name).toBe('灵动岛')
  })
})
