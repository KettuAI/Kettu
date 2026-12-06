// @ts-check
// 在 macOS 发版构建节点上对独立分发的 Tier 3 原生插件二进制执行 Developer ID 签名与 Apple 公证，
// 并写出元数据 JSON（signingIdentity、notarized）供 publish 阶段生成 native-plugins-manifest.json。
// 无签名演练构建（MAC_SIGNED != 'true'）时保持 ad-hoc 签名并写出 notarized: false。
// 零第三方依赖。

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/**
 * 从 `security find-identity -v -p codesigning` 输出中解析 Developer ID Application 身份。
 *
 * @param {string} output
 * @returns {{ hash: string, name: string } | null}
 */
export function parseDeveloperIdIdentity(output) {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(Developer ID Application:[^"]+)"/.exec(line)
    if (match) {
      return { hash: match[1], name: match[2] }
    }
  }
  return null
}

/**
 * 将 `Developer ID Application: Name (TEAMID)` 规范为清晰可读的签名方展示标签。
 *
 * @param {string} identityName
 * @returns {string}
 */
export function formatSigningIdentity(identityName) {
  const trimmed = identityName.replace(/^Developer ID Application:\s*/i, '').trim()
  const match = /^(.+?)\s*\(([A-Z0-9]{10})\)$/.exec(trimmed)
  if (match) return `${match[1].trim()} · Team ${match[2]}`
  return trimmed || identityName
}

/**
 * 解码 `CSC_LINK`（支持 base64 字符串或本地文件路径）为 `.p12` 字节。
 *
 * @param {string} rawLink
 * @returns {Buffer}
 */
function readCertificateBytes(rawLink) {
  const trimmed = rawLink.trim()
  if (trimmed.startsWith('file://')) {
    return readFileSync(new URL(trimmed))
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('.p12')) {
    return readFileSync(trimmed)
  }
  return Buffer.from(trimmed.replace(/\s+/g, ''), 'base64')
}

/**
 * 执行子进程并返回 stdout；失败时抛出带清晰信息的错误。
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
function run(command, args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

/**
 * 读取当前用户域的 keychain 搜索列表，便于在清理临时 keychain 后原样恢复。
 *
 * @returns {string[]}
 */
function listUserKeychains() {
  const out = run('security', ['list-keychains', '-d', 'user'])
  const keychains = []
  for (const line of out.split(/\r?\n/)) {
    const match = /^\s*"([^"]+)"\s*$/.exec(line)
    if (match) keychains.push(match[1])
  }
  return keychains
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv
 * @returns {{ binaryPath: string, metaPath: string | null }}
 */
function parseArgs(argv) {
  /** @type {string | null} */
  let binaryPath = null
  /** @type {string | null} */
  let metaPath = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--meta') {
      metaPath = argv[++i] ?? null
    } else if (arg.startsWith('--meta=')) {
      metaPath = arg.slice('--meta='.length)
    } else if (!arg.startsWith('-') && binaryPath === null) {
      binaryPath = arg
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (!binaryPath) {
    throw new Error('Usage: node sign-native-plugin-mac.mjs <binaryPath> [--meta <metaJsonPath>]')
  }
  return { binaryPath: resolve(binaryPath), metaPath: metaPath ? resolve(metaPath) : null }
}

/**
 * 写出签名与公证元数据 JSON。
 *
 * @param {string | null} metaPath
 * @param {{ notarized: boolean, signingIdentity: string }} meta
 */
function writeMeta(metaPath, meta) {
  if (!metaPath) return
  mkdirSync(dirname(metaPath), { recursive: true })
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

/**
 * 使用 Developer ID 证书对独立 macOS 原生二进制执行 codesign + notarytool 公证。
 *
 * @param {string} binaryPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ notarized: boolean, signingIdentity: string }}
 */
function signAndNotarizeBinary(binaryPath, env) {
  if (env.MAC_SIGNED !== 'true') {
    console.log(
      `[native-plugin-mac] MAC_SIGNED != true，跳过 Developer ID 签名与公证: ${basename(binaryPath)}`,
    )
    return { notarized: false, signingIdentity: 'Ad-hoc (unsigned)' }
  }

  const cscLink = env.CSC_LINK ?? ''
  const cscPassword = env.CSC_KEY_PASSWORD ?? ''
  if (!cscLink.trim() || !cscPassword) {
    throw new Error('MAC_SIGNED=true 时必须提供 CSC_LINK 与 CSC_KEY_PASSWORD')
  }

  const workDir = mkdtempSync(join(tmpdir(), 'kettu-native-sign-'))
  const keychainPath = join(workDir, 'signing.keychain-db')
  const keychainPass = randomBytes(24).toString('hex')
  const p12Path = join(workDir, 'cert.p12')
  const previousKeychains = listUserKeychains()
  let keychainCreated = false

  try {
    writeFileSync(p12Path, readCertificateBytes(cscLink), { mode: 0o600 })
    run('security', ['create-keychain', '-p', keychainPass, keychainPath])
    keychainCreated = true
    run('security', ['set-keychain-settings', '-lut', '21600', keychainPath])
    run('security', ['unlock-keychain', '-p', keychainPass, keychainPath])
    run('security', [
      'import',
      p12Path,
      '-k',
      keychainPath,
      '-P',
      cscPassword,
      '-T',
      '/usr/bin/codesign',
      '-T',
      '/usr/bin/security',
    ])
    run('security', [
      'set-key-partition-list',
      '-S',
      'apple-tool:,apple:,codesign:',
      '-s',
      '-k',
      keychainPass,
      keychainPath,
    ])
    run('security', ['list-keychains', '-d', 'user', '-s', keychainPath, ...previousKeychains])

    const identityOut = run('security', ['find-identity', '-v', '-p', 'codesigning', keychainPath])
    const identity = parseDeveloperIdIdentity(identityOut)
    if (!identity) {
      throw new Error('临时 keychain 中未找到 Developer ID Application 证书身份')
    }

    // 对独立 Mach-O 二进制签 hardened runtime + 安全时间戳，满足公证与 Gatekeeper 要求。
    run('codesign', [
      '--force',
      '--options',
      'runtime',
      '--timestamp',
      '--keychain',
      keychainPath,
      '--sign',
      identity.hash,
      binaryPath,
    ])
    run('codesign', ['--verify', '--strict', '--verbose=2', binaryPath])

    // 裸 Mach-O 二进制不支持 stapler，但需打包 zip 提交 notarytool --wait 登记 Apple 公证票据。
    const zipPath = join(workDir, `${basename(binaryPath)}.zip`)
    run('ditto', ['-c', '-k', '--keepParent', binaryPath, zipPath])

    /** @type {string[]} */
    const notaryArgs = ['notarytool', 'submit', zipPath, '--wait']
    if (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) {
      notaryArgs.push(
        '--key',
        env.APPLE_API_KEY,
        '--key-id',
        env.APPLE_API_KEY_ID,
        '--issuer',
        env.APPLE_API_ISSUER,
      )
    } else if (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) {
      notaryArgs.push(
        '--apple-id',
        env.APPLE_ID,
        '--password',
        env.APPLE_APP_SPECIFIC_PASSWORD,
        '--team-id',
        env.APPLE_TEAM_ID,
      )
    } else {
      throw new Error('MAC_SIGNED=true 时缺少 Apple 公证凭据（API Key 或 Apple ID）')
    }

    const notaryOut = run('xcrun', notaryArgs)
    if (!/status:\s*Accepted/i.test(notaryOut)) {
      throw new Error(`Apple notarytool 未返回 Accepted:\n${notaryOut}`)
    }

    const signingIdentity = formatSigningIdentity(identity.name)
    console.log(
      `[native-plugin-mac] 已完成 Developer ID 签名与 Apple 公证: ${basename(binaryPath)} (${signingIdentity})`,
    )
    return { notarized: true, signingIdentity }
  } finally {
    if (previousKeychains.length > 0) {
      try {
        run('security', ['list-keychains', '-d', 'user', '-s', ...previousKeychains])
      } catch {
        // 清理阶段容忍恢复失败，避免遮蔽主错误。
      }
    }
    if (keychainCreated) {
      try {
        run('security', ['delete-keychain', keychainPath])
      } catch {
        // 忽略已删除或无法删除的临时 keychain。
      }
    }
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { binaryPath, metaPath } = parseArgs(process.argv.slice(2))
    const meta = signAndNotarizeBinary(binaryPath, process.env)
    writeMeta(metaPath, meta)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
