// @ts-check
// 在发版 publish 阶段生成并签名 Tier 3 客户端原生插件发版清单 `native-plugins-manifest.json`。
// 复用与客户端 `src/main/native-plugins/manifest.ts` 完全一致的规范化 JSON 与 Ed25519 签名规则：
//   - 条目二进制签名：sign("kettu-island\n" + binaryBytes, UPDATE_SIGNING_KEY)
//   - 清单顶层签名：sign("kettu-native-plugins-manifest-v1\n" + canonicalJson(unsigned), UPDATE_SIGNING_KEY)
// 并用 `src/main/update-keys.json` 内置的 `release.current` 公钥反向验签自检后落盘。
// 零第三方依赖。

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const NATIVE_PLUGINS_MANIFEST_FILE = 'native-plugins-manifest.json'
export const MANIFEST_SIGNING_DOMAIN = 'kettu-native-plugins-manifest-v1\n'
export const DYNAMIC_ISLAND_PLUGIN_ID = 'sh.kettu.dynamic-island'
export const DYNAMIC_ISLAND_ASSET_NAME = 'kettu-island-darwin-universal'
export const PROTOCOL_BRIDGE_PLUGIN_ID = 'sh.kettu.protocol-bridge'
/** Every target the protocol bridge is built for, as Node names the platform and architecture. */
export const PROTOCOL_BRIDGE_TARGETS = /** @type {const} */ ([
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
  ['linux', 'arm64'],
  ['linux', 'x64'],
  ['win32', 'arm64'],
  ['win32', 'x64'],
])
export const DOWNLOADS_BASE_URL = 'https://download.kettu.sh'
export const GITHUB_RELEASES_BASE_URL = 'https://github.com/KettuAI/Kettu/releases'
const DEFAULT_SIGNING_IDENTITY = 'KettuAI · Team 5PY8L3B2PV'
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

/**
 * 递归按字典序规范化序列化 JSON，与 `src/main/native-plugins/manifest.ts` 保持字节级一致。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value))
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
    .join(',')}}`
}

/**
 * 从 `src/main/island/protocol.ts` 解析 `ISLAND_PROTOCOL` 整数版本号，避免发版脚本与客户端协议漂移。
 *
 * @param {string} [protocolFilePath]
 * @returns {number}
 */
export function readIslandProtocolVersion(protocolFilePath) {
  const filePath =
    protocolFilePath ?? fileURLToPath(new URL('../../src/main/island/protocol.ts', import.meta.url))
  const text = readFileSync(filePath, 'utf8')
  const match = /\bexport\s+const\s+ISLAND_PROTOCOL\s*=\s*(\d+)\b/.exec(text)
  if (!match) {
    throw new Error(`无法在 ${filePath} 中解析 ISLAND_PROTOCOL`)
  }
  const version = Number(match[1])
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`解析到非法的 ISLAND_PROTOCOL: ${match[1]}`)
  }
  return version
}

/**
 * The bridge's own version from `native/bridge/version.json`, which the app pins too.
 *
 * @param {string} [versionFilePath]
 * @returns {string}
 */
export function readProtocolBridgeVersion(versionFilePath) {
  const filePath =
    versionFilePath ?? fileURLToPath(new URL('../../native/bridge/version.json', import.meta.url))
  /** @type {{ version?: unknown }} */
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  if (typeof parsed.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(parsed.version)) {
    throw new Error(`${filePath} holds no X.Y.Z version`)
  }
  return parsed.version
}

/**
 * The release asset of one bridge build, as `protocolBridgeAssetName` in
 * `src/shared/protocol-bridge.ts` names it.
 *
 * @param {string} version
 * @param {string} platform
 * @param {string} arch
 * @returns {string}
 */
export function protocolBridgeAssetName(version, platform, arch) {
  return `kettu-protocol-bridge-${version}-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
}

/**
 * 从 `src/main/update-keys.json` 读取当前发布公钥（32 字节原始 base64）。
 *
 * @param {string} [keysFilePath]
 * @returns {string}
 */
export function readCurrentReleasePublicKey(keysFilePath) {
  const filePath =
    keysFilePath ?? fileURLToPath(new URL('../../src/main/update-keys.json', import.meta.url))
  /** @type {{ release?: { current?: string } }} */
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  const current = parsed.release?.current
  if (typeof current !== 'string' || !current.trim()) {
    throw new Error(`无法从 ${filePath} 读取 release.current 公钥`)
  }
  return current.trim()
}

/**
 * 将 32 字节原始 base64 Ed25519 公钥转换为 Node `KeyObject`。
 *
 * @param {string} rawBase64
 * @returns {import('node:crypto').KeyObject}
 */
function toEd25519PublicKey(rawBase64) {
  return createPublicKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(rawBase64, 'base64').toString('base64url'),
    },
    format: 'jwk',
  })
}

/**
 * 拼装版本下载链接，与 `src/main/update-sources.ts` 的 `releaseFileUrl` 保持一致。
 *
 * @param {string} baseUrl
 * @param {string} version
 * @param {string} fileName
 * @returns {string}
 */
function releaseAssetUrl(baseUrl, version, fileName) {
  return `${baseUrl}/download/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`
}

/**
 * @typedef {{
 *   version: string
 *   islandBinaryPath?: string
 *   privateKeyPem: string
 *   publicKeyRawBase64?: string
 *   islandProtocol?: number
 *   releasedAt?: string
 *   notarized?: boolean
 *   signingIdentity?: string
 *   assetName?: string
 *   mirrorBaseUrl?: string
 *   githubBaseUrl?: string
 *   protocolBridgeDir: string
 *   protocolBridgeVersion?: string
 * }} BuildManifestOptions
 */

/**
 * 构建并签名完整的 `native-plugins-manifest.json` 对象，并用对应公钥做双向自检。
 *
 * @param {BuildManifestOptions} options
 */
export function buildAndSignNativePluginsManifest(options) {
  const version = options.version.trim()
  if (!SAFE_VERSION_RE.test(version) || version.includes('..')) {
    throw new Error(`非法的发版版本号: ${options.version}`)
  }

  const pem = options.privateKeyPem.trim()
  if (!pem) {
    throw new Error('UPDATE_SIGNING_KEY 未配置，发版绝不产出未签名的原生插件清单')
  }

  /** @type {import('node:crypto').KeyObject} */
  let privateKey
  try {
    privateKey = createPrivateKey(pem)
  } catch {
    throw new Error('UPDATE_SIGNING_KEY 不是合法的 PEM 私钥')
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('UPDATE_SIGNING_KEY 不是 Ed25519 私钥')
  }

  const publicKey = toEd25519PublicKey(options.publicKeyRawBase64 ?? readCurrentReleasePublicKey())
  const mirrorBase = options.mirrorBaseUrl ?? DOWNLOADS_BASE_URL
  const githubBase = options.githubBaseUrl ?? GITHUB_RELEASES_BASE_URL

  const islandEntries = []
  if (options.islandBinaryPath) {
    const islandProtocol = options.islandProtocol ?? readIslandProtocolVersion()
    const assetName = options.assetName ?? DYNAMIC_ISLAND_ASSET_NAME
    const binaryBytes = readFileSync(options.islandBinaryPath)
    if (binaryBytes.length === 0) {
      throw new Error(`原生插件二进制为空: ${options.islandBinaryPath}`)
    }
    const sha256 = createHash('sha256').update(binaryBytes).digest('hex')
    const binaryName = 'kettu-island'

    // 条目级二进制签名按 `binaryName\n + bytes` 签名，与客户端 verifyEntryBinarySignature 完全一致。
    const binaryMessage = Buffer.concat([Buffer.from(`${binaryName}\n`, 'utf8'), binaryBytes])
    const binarySignature = sign(null, binaryMessage, privateKey)
    if (!verify(null, binaryMessage, publicKey, binarySignature)) {
      throw new Error('当前内置 release 公钥无法验证 kettu-island 二进制签名，请检查密钥配对')
    }

    islandEntries.push({
      id: DYNAMIC_ISLAND_PLUGIN_ID,
      name: 'Dynamic Island',
      version,
      publisher: '@kettu-labs',
      official: true,
      runtimeTier: 3,
      category: 'desktop',
      platforms: ['darwin'],
      arches: ['arm64', 'x64'],
      binaryName,
      sizeBytes: binaryBytes.length,
      sha256,
      urls: {
        mirror: releaseAssetUrl(mirrorBase, version, assetName),
        github: releaseAssetUrl(githubBase, version, assetName),
      },
      minProtocolVersion: islandProtocol,
      maxProtocolVersion: islandProtocol,
      signature: binarySignature.toString('base64'),
      signingIdentity: options.signingIdentity ?? DEFAULT_SIGNING_IDENTITY,
      license: 'AGPL-3.0',
      notarized: options.notarized ?? true,
      locales: {
        en: {
          title: 'Dynamic Island',
          summary:
            'Shows live turn progress, stuck alerts, quota warnings, and interactive approval cards right in the macOS notch or pill cutout.',
          description:
            'Native Swift HUD anchored to the macOS notch, MacBook Pro floating pill cutout, or menu bar center. Displays running turns, stuck alerts, plan limits, updates, and lets you answer permission approvals without switching windows.',
        },
        'zh-CN': {
          title: '灵动岛',
          summary:
            '在 macOS 刘海屏、药丸屏或菜单栏顶部实时展示会话进度、卡住提醒、套餐额度与交互式审批卡。',
          description:
            '基于原生 Swift 编写的 macOS 顶部刘海与药丸屏扩展。无需切换窗口即可实时查看会话状态、处理授权审批、接收更新与套餐额度提醒；卸载后自动彻底清理二进制并恢复系统通知。',
        },
      },
    })
  }

  const bridgeVersion = options.protocolBridgeVersion ?? readProtocolBridgeVersion()
  const bridgeEntries = PROTOCOL_BRIDGE_TARGETS.map(([platform, arch]) => {
    const asset = protocolBridgeAssetName(bridgeVersion, platform, arch)
    const assetPath = join(options.protocolBridgeDir, asset)
    const bytes = readFileSync(assetPath)
    if (bytes.length === 0) throw new Error(`Protocol bridge build is empty: ${assetPath}`)
    const name = platform === 'win32' ? 'kettu-protocol-bridge.exe' : 'kettu-protocol-bridge'
    const message = Buffer.concat([Buffer.from(`${name}\n`, 'utf8'), bytes])
    const signature = sign(null, message, privateKey)
    if (!verify(null, message, publicKey, signature)) {
      throw new Error(`The release public key cannot verify the signature of ${asset}`)
    }
    /** @type {{ notarized?: boolean, signingIdentity?: string }} */
    const meta = existsSync(`${assetPath}.meta.json`)
      ? JSON.parse(readFileSync(`${assetPath}.meta.json`, 'utf8'))
      : {}
    return {
      id: PROTOCOL_BRIDGE_PLUGIN_ID,
      name: 'Protocol converter',
      version: bridgeVersion,
      publisher: '@kettu-labs',
      official: true,
      runtimeTier: 3,
      category: 'automation',
      headless: true,
      platforms: [platform],
      arches: [arch],
      binaryName: name,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      urls: {
        mirror: releaseAssetUrl(mirrorBase, version, asset),
        github: releaseAssetUrl(githubBase, version, asset),
      },
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
      signature: signature.toString('base64'),
      ...(typeof meta.signingIdentity === 'string' && meta.signingIdentity.trim()
        ? { signingIdentity: meta.signingIdentity.trim() }
        : {}),
      license: 'AGPL-3.0',
      notarized: platform === 'darwin' && meta.notarized === true,
      locales: {
        en: {
          title: 'Protocol converter',
          summary:
            'Lets agents use model providers that speak another API protocol. Downloaded the first time a provider needs it.',
          description:
            'Converts requests and responses between the protocol an agent speaks and the one its provider offers. Runs only while a session uses such a provider.',
        },
        'zh-CN': {
          title: '协议转换组件',
          summary: '让智能体使用 API 协议不同的模型服务商。首次需要时才下载。',
          description:
            '在智能体使用的协议与服务商提供的协议之间转换请求和响应。只在会话使用这类服务商时运行。',
        },
      },
    }
  })

  const unsignedManifest = {
    kettuVersion: version,
    releasedAt: options.releasedAt ?? new Date().toISOString(),
    plugins: [...islandEntries, ...bridgeEntries],
  }

  const manifestPayload = Buffer.concat([
    Buffer.from(MANIFEST_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(unsignedManifest), 'utf8'),
  ])
  const manifestSignature = sign(null, manifestPayload, privateKey)
  if (!verify(null, manifestPayload, publicKey, manifestSignature)) {
    throw new Error('当前内置 release 公钥无法验证 native-plugins-manifest.json 顶层签名')
  }

  return {
    ...unsignedManifest,
    signature: manifestSignature.toString('base64'),
  }
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`Unexpected positional argument: ${arg}`)
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
    } else {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      flags[arg.slice(2)] = value
    }
  }
  const version = flags.version
  const islandBinary = flags['island-binary']
  const bridgeDir = flags['bridge-dir']
  const out = flags.out
  if (!version || !bridgeDir || !out) {
    throw new Error(
      'Usage: node build-native-plugins-manifest.mjs --version <ver> --bridge-dir <dir> --out <path> [--island-binary <path>] [--island-meta <meta.json>] [--released-at <iso>]',
    )
  }
  return {
    version,
    islandBinaryPath: islandBinary ? resolve(islandBinary) : undefined,
    protocolBridgeDir: resolve(bridgeDir),
    outPath: resolve(out),
    islandMetaPath: flags['island-meta'] ? resolve(flags['island-meta']) : null,
    releasedAt: flags['released-at'],
  }
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2))
    /** @type {{ notarized?: boolean, signingIdentity?: string }} */
    let meta = {}
    if (args.islandMetaPath) {
      meta = JSON.parse(readFileSync(args.islandMetaPath, 'utf8'))
    }
    const manifest = buildAndSignNativePluginsManifest({
      version: args.version,
      islandBinaryPath: args.islandBinaryPath,
      protocolBridgeDir: args.protocolBridgeDir,
      privateKeyPem: process.env.UPDATE_SIGNING_KEY ?? '',
      releasedAt: args.releasedAt,
      notarized: typeof meta.notarized === 'boolean' ? meta.notarized : undefined,
      signingIdentity:
        typeof meta.signingIdentity === 'string' && meta.signingIdentity.trim()
          ? meta.signingIdentity.trim()
          : undefined,
    })
    mkdirSync(dirname(args.outPath), { recursive: true })
    writeFileSync(args.outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    console.log(
      `Generated and signed ${args.outPath} (kettuVersion=${manifest.kettuVersion}, plugins=${manifest.plugins.length})`,
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
