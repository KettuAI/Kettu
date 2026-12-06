// Tier 3 原生插件发版构建脚本与客户端验签模块的端到端契约测试：
// 验证 build-native-plugins-manifest.mjs 产出的清单可 100% 通过客户端 verifyReleaseManifest、
// verifyEntryBinarySignature 及 ClientNativePluginHost 线上按需下载安装全链路。

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DYNAMIC_ISLAND_PLUGIN_ID } from '@shared/native-plugins'
import { ISLAND_PROTOCOL } from '../island/protocol'
import {
  buildAndSignNativePluginsManifest,
  DYNAMIC_ISLAND_ASSET_NAME,
  NATIVE_PLUGINS_MANIFEST_FILE,
  readIslandProtocolVersion,
} from '../../../tools/workflow/build-native-plugins-manifest.mjs'
import {
  formatSigningIdentity,
  parseDeveloperIdIdentity,
} from '../../../tools/workflow/sign-native-plugin-mac.mjs'
import { ClientNativePluginHost } from './host'
import {
  exportRawEd25519PublicKey,
  verifyEntryBinarySignature,
  verifyReleaseManifest,
  type NativePluginFetchResponse,
} from './manifest'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-release-native-manifest-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeEd25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    rawPublicKey: exportRawEd25519PublicKey(publicKey),
  }
}

function makeResponse(body: Buffer | string, status = 200): NativePluginFetchResponse {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
    text: async () => buf.toString('utf8'),
  }
}

describe('Tier 3 原生插件发版清单构建与客户端验签闭环', () => {
  it('从 src/main/island/protocol.ts 准确解析与客户端一致的 ISLAND_PROTOCOL', () => {
    expect(readIslandProtocolVersion()).toBe(ISLAND_PROTOCOL)
  })

  it('构建出的 native-plugins-manifest.json 通过客户端验签、条目验签并可线上完整安装', async () => {
    const dir = await makeTempDir()
    const binaryPath = join(dir, DYNAMIC_ISLAND_ASSET_NAME)
    const binaryBytes = Buffer.from('#!/bin/sh\necho kettu-island-universal\n', 'utf8')
    await writeFile(binaryPath, binaryBytes)

    const { privateKeyPem, rawPublicKey } = makeEd25519KeyPair()
    const version = '0.1.53'
    const manifest = buildAndSignNativePluginsManifest({
      version,
      islandBinaryPath: binaryPath,
      privateKeyPem,
      publicKeyRawBase64: rawPublicKey,
      releasedAt: '2026-12-06T08:00:00.000Z',
      notarized: true,
      signingIdentity: 'KettuAI · Team 5PY8L3B2PV',
    })

    // 1. 客户端顶层 Ed25519 验签与结构校验必须通过。
    const verified = verifyReleaseManifest(manifest, {
      keys: [rawPublicKey],
      expectedKettuVersion: version,
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) return

    expect(verified.manifest.plugins).toHaveLength(1)
    const entry = verified.manifest.plugins[0]!
    expect(entry.id).toBe(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(entry.version).toBe(version)
    expect(entry.minProtocolVersion).toBe(ISLAND_PROTOCOL)
    expect(entry.maxProtocolVersion).toBe(ISLAND_PROTOCOL)
    expect(entry.arches).toEqual(['arm64', 'x64'])
    expect(entry.urls.mirror).toBe(
      `https://download.kettu.sh/download/v${version}/${DYNAMIC_ISLAND_ASSET_NAME}`,
    )
    expect(entry.urls.github).toBe(
      `https://github.com/KettuAI/Kettu/releases/download/v${version}/${DYNAMIC_ISLAND_ASSET_NAME}`,
    )

    // 2. 客户端条目级二进制签名校验必须通过。
    expect(entry.signature).toBeDefined()
    expect(
      verifyEntryBinarySignature(entry.binaryName, binaryBytes, entry.signature!, [rawPublicKey]),
    ).toBe(true)

    // 3. 篡改任意字段立即被客户端拒绝。
    const tampered = { ...manifest, kettuVersion: '0.1.54' }
    const tamperedResult = verifyReleaseManifest(tampered, { keys: [rawPublicKey] })
    expect(tamperedResult.ok).toBe(false)
    if (!tamperedResult.ok) expect(tamperedResult.reason).toBe('untrusted')

    // 4. 驱动 ClientNativePluginHost 无随包兜底时通过线上清单完整下载、校验并落盘。
    const hostBaseDir = join(dir, 'userData-native-plugins')
    const manifestJson = JSON.stringify(manifest)
    const requestedUrls: string[] = []
    const host = new ClientNativePluginHost({
      baseDir: hostBaseDir,
      appVersion: version,
      platform: 'darwin',
      arch: 'arm64',
      keys: [rawPublicKey],
      route: () => ({ downloadSource: 'auto', cloudEnabled: true }),
      bundledSource: () => null,
      fetcher: async (url) => {
        requestedUrls.push(url)
        if (url.endsWith(`/${NATIVE_PLUGINS_MANIFEST_FILE}`)) {
          return makeResponse(manifestJson, 200)
        }
        if (url.endsWith(`/${DYNAMIC_ISLAND_ASSET_NAME}`)) {
          return makeResponse(binaryBytes, 200)
        }
        return makeResponse('not found', 404)
      },
      spawnProcess: () => ({
        write: () => {},
        onStdout: () => {},
        onStderr: () => {},
        onExit: () => {},
        kill: () => {},
      }),
    })

    await host.init()
    const record = await host.install(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(record.installState).toBe('installed')
    expect(record.enabled).toBe(true)
    expect(record.installedVersion).toBe(version)
    expect(record.manifest.sha256).toBe(entry.sha256)
    expect(record.diskBytes).toBe(binaryBytes.length)
    expect(record.permissions.sha256Verified).toBe(true)
    expect(record.permissions.notarized).toBe(true)
    expect(requestedUrls).toEqual([
      `https://download.kettu.sh/download/v${version}/${NATIVE_PLUGINS_MANIFEST_FILE}`,
      `https://download.kettu.sh/download/v${version}/${DYNAMIC_ISLAND_ASSET_NAME}`,
    ])

    const installedPath = host.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(installedPath).not.toBeNull()
    const onDisk = await readFile(installedPath!)
    expect(onDisk.equals(binaryBytes)).toBe(true)
    await host.dispose()
  })

  it('当私钥与发布公钥不配对时拒绝签发清单', async () => {
    const dir = await makeTempDir()
    const binaryPath = join(dir, DYNAMIC_ISLAND_ASSET_NAME)
    await writeFile(binaryPath, Buffer.from('binary', 'utf8'))

    const signing = makeEd25519KeyPair()
    const other = makeEd25519KeyPair()
    expect(() =>
      buildAndSignNativePluginsManifest({
        version: '0.1.53',
        islandBinaryPath: binaryPath,
        privateKeyPem: signing.privateKeyPem,
        publicKeyRawBase64: other.rawPublicKey,
      }),
    ).toThrow(/公钥无法验证/)
  })

  it('正确解析与格式化 macOS Developer ID Application 签名身份', () => {
    const output = [
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Test (ABC1234567)"',
      '  2) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: KettuAI Inc. (5PY8L3B2PV)"',
      '     2 valid identities found',
    ].join('\n')
    const parsed = parseDeveloperIdIdentity(output)
    expect(parsed).toEqual({
      hash: 'FEDCBA9876543210FEDCBA9876543210FEDCBA98',
      name: 'Developer ID Application: KettuAI Inc. (5PY8L3B2PV)',
    })
    expect(formatSigningIdentity(parsed!.name)).toBe('KettuAI Inc. · Team 5PY8L3B2PV')
  })
})
