import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginManifestEntry,
  type NativePluginPlatform,
  type SignedReleaseManifest,
} from '@shared/native-plugins'
import { protocolBridgeAssetName } from '@shared/protocol-bridge'
import {
  buildAndSignNativePluginsManifest,
  PROTOCOL_BRIDGE_TARGETS,
} from '../../../tools/workflow/build-native-plugins-manifest.mjs'
import { createDaemonNativePlugins } from '../../daemon/native-plugins'
import { updateFileMessage } from '../update-sources'
import { ClientNativePluginHost } from './host'
import {
  exportRawEd25519PublicKey,
  NativePluginError,
  pluginRootDir,
  signReleaseManifest,
  verifyEntryBinarySignature,
  verifyReleaseManifest,
  type NativePluginFetcher,
  type NativePluginFetchResponse,
} from './manifest'
import {
  ensureProtocolBridge,
  PROTOCOL_BRIDGE_VERSION,
  registerProtocolBridge,
} from './protocol-bridge'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-protocol-bridge-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeKeys(): { privateKey: KeyObject; raw: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { privateKey, raw: exportRawEd25519PublicKey(publicKey) }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function response(bytes: Uint8Array | string): NativePluginFetchResponse {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes)
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    text: async () => buf.toString('utf8'),
    body: null,
  }
}

const APP_VERSION = '0.1.65'

function bridgeEntry(
  platform: NativePluginPlatform,
  arch: 'arm64' | 'x64',
  bytes: Uint8Array,
  options: { version?: string; signer: KeyObject; signedBytes?: Uint8Array },
): NativePluginManifestEntry {
  const version = options.version ?? PROTOCOL_BRIDGE_VERSION
  const asset = protocolBridgeAssetName(version, platform, arch)
  const binaryName = platform === 'win32' ? 'kettu-protocol-bridge.exe' : 'kettu-protocol-bridge'
  const signature = sign(
    null,
    updateFileMessage(binaryName, options.signedBytes ?? bytes),
    options.signer,
  ).toString('base64')
  return {
    id: PROTOCOL_BRIDGE_PLUGIN_ID,
    name: 'Protocol converter',
    version,
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'automation',
    headless: true,
    platforms: [platform],
    arches: [arch],
    binaryName,
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    urls: {
      mirror: `https://download.kettu.sh/download/v${APP_VERSION}/${asset}`,
      github: `https://github.com/KettuAI/Kettu/releases/download/v${APP_VERSION}/${asset}`,
    },
    minProtocolVersion: 1,
    maxProtocolVersion: 1,
    signature,
  }
}

/** A release serving a signed manifest and the binaries it lists, recording every request. */
function release(
  manifest: SignedReleaseManifest,
  binaries: Record<string, Uint8Array>,
): { fetcher: NativePluginFetcher; requested: string[] } {
  const requested: string[] = []
  const fetcher: NativePluginFetcher = async (url) => {
    requested.push(url)
    if (url.endsWith('/native-plugins-manifest.json')) return response(JSON.stringify(manifest))
    const name = url.slice(url.lastIndexOf('/') + 1)
    const bytes = binaries[name]
    if (!bytes) throw new Error(`unexpected request ${url}`)
    return response(bytes)
  }
  return { fetcher, requested }
}

function makeHost(
  baseDir: string,
  keys: { raw: string },
  fetcher: NativePluginFetcher,
  options: { appVersion?: string; spawnProcess?: () => never } = {},
): ClientNativePluginHost {
  const host = new ClientNativePluginHost({
    baseDir,
    appVersion: options.appVersion ?? APP_VERSION,
    platform: 'linux',
    arch: 'x64',
    route: () => ({ downloadSource: 'auto', cloudEnabled: true }),
    keys: [keys.raw],
    fetcher,
    spawnProcess: options.spawnProcess,
  })
  registerProtocolBridge(host, { appVersion: options.appVersion ?? APP_VERSION })
  return host
}

const X64 = Buffer.from('#!/bin/sh\necho bridge linux x64\n')
const ARM64 = Buffer.from('#!/bin/sh\necho bridge linux arm64\n')
const X64_ASSET = protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, 'linux', 'x64')
const ARM64_ASSET = protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, 'linux', 'arm64')

function signedRelease(
  keys: { privateKey: KeyObject },
  entries: NativePluginManifestEntry[],
  signer: KeyObject = keys.privateKey,
): SignedReleaseManifest {
  return signReleaseManifest(
    { kettuVersion: APP_VERSION, releasedAt: '2026-12-11T00:00:00Z', plugins: entries },
    signer,
  )
}

describe('protocol bridge install', () => {
  it("downloads this computer's build once, checked, and never starts it itself", async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'arm64', ARM64, { signer: keys.privateKey }),
      bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
    ])
    const { fetcher, requested } = release(manifest, { [X64_ASSET]: X64, [ARM64_ASSET]: ARM64 })
    const spawnProcess = vi.fn(() => {
      throw new Error('the component host must not start the bridge')
    })
    const host = makeHost(baseDir, keys, fetcher, { spawnProcess })
    await host.init()

    const progress: number[] = []
    const binary = await ensureProtocolBridge(host, (p) => progress.push(p.percent))
    expect(await readFile(binary)).toEqual(X64)
    expect(binary).toContain(join(PROTOCOL_BRIDGE_PLUGIN_ID, PROTOCOL_BRIDGE_VERSION))
    expect(progress.at(-1)).toBe(100)
    expect(requested.filter((url) => url.endsWith(X64_ASSET))).toHaveLength(1)
    expect(requested.some((url) => url.endsWith(ARM64_ASSET))).toBe(false)

    // Installed at the pinned version: asked again, nothing is requested.
    const before = requested.length
    expect(await ensureProtocolBridge(host)).toBe(binary)
    expect(requested).toHaveLength(before)
    expect(spawnProcess).not.toHaveBeenCalled()
    await host.dispose()
  })

  it('a Kettu update that keeps the bridge version downloads nothing', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
    ])
    const first = makeHost(baseDir, keys, release(manifest, { [X64_ASSET]: X64 }).fetcher)
    await first.init()
    const binary = await ensureProtocolBridge(first)
    await first.dispose()

    const offline = vi.fn<NativePluginFetcher>(async () => {
      throw new Error('offline')
    })
    const spawnProcess = vi.fn(() => {
      throw new Error('the component host must not start the bridge')
    })
    const updated = makeHost(baseDir, keys, offline, { appVersion: '0.1.66', spawnProcess })
    await updated.init()
    expect(await ensureProtocolBridge(updated)).toBe(binary)
    expect(offline).not.toHaveBeenCalled()
    expect(spawnProcess).not.toHaveBeenCalled()
    await updated.dispose()
  })

  it('a bridge of another version than the pinned one is downloaded again', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const old = Buffer.from('#!/bin/sh\necho old bridge\n')
    const oldManifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', old, { version: '0.0.9', signer: keys.privateKey }),
    ])
    const oldAsset = protocolBridgeAssetName('0.0.9', 'linux', 'x64')
    const first = makeHost(baseDir, keys, release(oldManifest, { [oldAsset]: old }).fetcher)
    await first.init()
    await first.install(PROTOCOL_BRIDGE_PLUGIN_ID)
    await first.dispose()

    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
    ])
    const { fetcher, requested } = release(manifest, { [X64_ASSET]: X64 })
    const updated = makeHost(baseDir, keys, fetcher)
    await updated.init()
    const binary = await ensureProtocolBridge(updated)
    expect(await readFile(binary)).toEqual(X64)
    expect(requested.some((url) => url.endsWith(X64_ASSET))).toBe(true)
    await updated.dispose()
  })

  it('rejects a build that does not match its signed checksum and keeps nothing', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
    ])
    const tampered = Buffer.from('#!/bin/sh\necho tampered bridge!\n')
    const host = makeHost(baseDir, keys, release(manifest, { [X64_ASSET]: tampered }).fetcher)
    await host.init()

    await expect(ensureProtocolBridge(host)).rejects.toMatchObject({ code: 'integrity' })
    expect(host.getInstalledBinaryPath(PROTOCOL_BRIDGE_PLUGIN_ID)).toBeNull()
    expect(
      await readdir(pluginRootDir(baseDir, PROTOCOL_BRIDGE_PLUGIN_ID)).catch(() => []),
    ).toEqual([])
    await host.dispose()
  })

  it('rejects a build whose own signature does not verify', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const attacker = makeKeys()
    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', X64, { signer: attacker.privateKey }),
    ])
    const host = makeHost(baseDir, keys, release(manifest, { [X64_ASSET]: X64 }).fetcher)
    await host.init()

    await expect(ensureProtocolBridge(host)).rejects.toMatchObject({ code: 'untrusted' })
    expect(host.getInstalledBinaryPath(PROTOCOL_BRIDGE_PLUGIN_ID)).toBeNull()
    await host.dispose()
  })

  it('downloads nothing when the manifest is signed by another key', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const attacker = makeKeys()
    const manifest = signedRelease(
      keys,
      [bridgeEntry('linux', 'x64', X64, { signer: attacker.privateKey })],
      attacker.privateKey,
    )
    const { fetcher, requested } = release(manifest, { [X64_ASSET]: X64 })
    const host = makeHost(baseDir, keys, fetcher)
    await host.init()

    await expect(ensureProtocolBridge(host)).rejects.toMatchObject({ code: 'untrusted' })
    expect(requested.some((url) => url.endsWith(X64_ASSET))).toBe(false)
    await host.dispose()
  })

  it('offline, fails with a network error without trying a download', async () => {
    const baseDir = await makeTempDir()
    const keys = makeKeys()
    const requested: string[] = []
    const host = makeHost(baseDir, keys, async (url) => {
      requested.push(url)
      throw new Error('getaddrinfo ENOTFOUND')
    })
    await host.init()

    const error = await ensureProtocolBridge(host).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NativePluginError)
    expect(error).toMatchObject({ code: 'network' })
    expect(requested.length).toBeGreaterThan(0)
    expect(requested.every((url) => url.endsWith('/native-plugins-manifest.json'))).toBe(true)
    expect(host.get(PROTOCOL_BRIDGE_PLUGIN_ID)?.installState).toBe('error')
    await host.dispose()
  })

  it('the daemon installs it the same way', async () => {
    const dataPath = await makeTempDir()
    const keys = makeKeys()
    const manifest = signedRelease(keys, [
      bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
    ])
    const spawnProcess = vi.fn(() => {
      throw new Error('the component host must not start the bridge')
    })
    const daemon = createDaemonNativePlugins({
      dataPath,
      version: APP_VERSION,
      platform: 'linux',
      arch: 'x64',
      route: () => ({ downloadSource: 'auto', cloudEnabled: true }),
      keys: [keys.raw],
      fetcher: release(manifest, { [X64_ASSET]: X64 }).fetcher,
      spawnProcess,
    })
    registerProtocolBridge(daemon, { appVersion: APP_VERSION, platform: 'linux', arch: 'x64' })
    await daemon.init()

    const binary = await ensureProtocolBridge(daemon)
    expect(await readFile(binary)).toEqual(X64)
    expect(daemon.list().map((record) => record.id)).toContain(PROTOCOL_BRIDGE_PLUGIN_ID)
    expect(spawnProcess).not.toHaveBeenCalled()
    await daemon.dispose()
  })
})

describe('release manifest with a build per target', () => {
  it('takes one ID across targets but never two builds for one target or two versions', () => {
    const keys = makeKeys()
    const sign = (entries: NativePluginManifestEntry[]) =>
      verifyReleaseManifest(signedRelease(keys, entries), { keys: [keys.raw] })

    expect(
      sign([
        bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
        bridgeEntry('linux', 'arm64', ARM64, { signer: keys.privateKey }),
      ]),
    ).toMatchObject({ ok: true })
    expect(
      sign([
        bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
        bridgeEntry('linux', 'x64', ARM64, { signer: keys.privateKey }),
      ]),
    ).toMatchObject({ ok: false, reason: 'invalid' })
    expect(
      sign([
        bridgeEntry('linux', 'x64', X64, { signer: keys.privateKey }),
        bridgeEntry('linux', 'arm64', ARM64, { version: '0.0.9', signer: keys.privateKey }),
      ]),
    ).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it("the release run's manifest passes the app's checks for every target", async () => {
    const dir = await makeTempDir()
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = exportRawEd25519PublicKey(publicKey)
    const island = join(dir, 'kettu-island-darwin-universal')
    await writeFile(island, 'island')
    const builds = new Map<string, Buffer>()
    for (const [platform, arch] of PROTOCOL_BRIDGE_TARGETS) {
      const asset = protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, platform, arch)
      const bytes = Buffer.from(`bridge ${platform} ${arch}`)
      builds.set(`${platform}-${arch}`, bytes)
      await writeFile(join(dir, asset), bytes)
    }
    await writeFile(
      join(dir, `${protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, 'darwin', 'arm64')}.meta.json`),
      JSON.stringify({ notarized: true, signingIdentity: 'KettuAI · Team TEST' }),
    )

    const manifest = buildAndSignNativePluginsManifest({
      version: APP_VERSION,
      islandBinaryPath: island,
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      publicKeyRawBase64: raw,
      protocolBridgeDir: dir,
    })
    const verified = verifyReleaseManifest(manifest, {
      keys: [raw],
      expectedKettuVersion: APP_VERSION,
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) return

    const bridges = verified.manifest.plugins.filter((p) => p.id === PROTOCOL_BRIDGE_PLUGIN_ID)
    expect(bridges).toHaveLength(PROTOCOL_BRIDGE_TARGETS.length)
    for (const entry of bridges) {
      const [platform] = entry.platforms
      const [arch] = entry.arches ?? []
      const bytes = builds.get(`${platform}-${arch}`)!
      expect(entry.version).toBe(PROTOCOL_BRIDGE_VERSION)
      expect(entry.headless).toBe(true)
      expect(entry.sha256).toBe(sha256Hex(bytes))
      expect(entry.urls.github).toBe(
        `https://github.com/KettuAI/Kettu/releases/download/v${APP_VERSION}/${protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, platform!, arch!)}`,
      )
      expect(verifyEntryBinarySignature(entry.binaryName, bytes, entry.signature!, [raw])).toBe(
        true,
      )
    }
    const macArm = bridges.find((e) => e.platforms[0] === 'darwin' && e.arches?.[0] === 'arm64')
    expect(macArm).toMatchObject({ notarized: true, signingIdentity: 'KettuAI · Team TEST' })
    const winX64 = bridges.find((e) => e.platforms[0] === 'win32' && e.arches?.[0] === 'x64')
    expect(winX64).toMatchObject({ binaryName: 'kettu-protocol-bridge.exe', notarized: false })
  })
})
