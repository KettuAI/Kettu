// 轻量级 Claude Code 配置文件指纹计算，覆盖用户级与项目级 settings.json / settings.local.json。
// 对常规小文件结合字节长度与内容 SHA-256 哈希，防止原子替换或同秒/同 mtime 覆写漏检；
// 同时保留 stat 的最新 mtimeMs，以兼容首次升级时尚无持久化指纹的旧版 agent-options.json。

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { pathKey } from '../paths'

/** Claude Code 配置文件快照，用于检测外部设置变更（含原子替换与同秒覆写）。 */
export interface ClaudeConfigSnapshot {
  /** 覆盖配置目录路径与候选文件元数据/内容哈希的 SHA-256 十六进制摘要。 */
  fingerprint: string
  /** 已存在候选文件中的最新修改时间（毫秒），均不存在时为 0。 */
  latestMtimeMs: number
  /** 至少有一个候选配置文件存在于磁盘上。 */
  exists: boolean
  /** 实际解析出的配置根目录（用户级快照为用户配置目录，项目级快照为项目路径）。 */
  configDir: string
}

const SETTINGS_NAMES = ['settings.json', 'settings.local.json'] as const

/** 读取内容计算 SHA-256 的单文件体积上限（2 MiB）；超出时安全降级为 stat 元数据指纹。 */
const MAX_CONTENT_HASH_BYTES = 2 * 1024 * 1024

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function dedupePaths(files: readonly string[], platform: Platform): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const file of files) {
    const key = pathKey(file, platform)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(file)
  }
  return unique
}

/** 解析 Claude Code 用户配置目录，优先级与 Claude Code 及 Kettu 一致：chosen > CLAUDE_CONFIG_DIR > ~/.claude。 */
export function resolveClaudeConfigDir(options: {
  getEnv: (name: string) => string | undefined
  home: string
  platform: Platform
  chosen?: string | null
}): string {
  const p = pathModule(options.platform)
  const chosen = options.chosen?.trim()
  if (chosen) return p.resolve(options.home, chosen)
  const fromEnv = options.getEnv('CLAUDE_CONFIG_DIR')?.trim()
  if (fromEnv) return p.resolve(options.home, fromEnv)
  return p.join(options.home, '.claude')
}

/** 返回 Claude Code 用户级配置文件路径列表（settings.json 与 settings.local.json）。 */
export function claudeUserConfigFiles(options: {
  getEnv: (name: string) => string | undefined
  home: string
  platform: Platform
  chosen?: string | null
}): { configDir: string; files: string[] } {
  const p = pathModule(options.platform)
  const configDir = resolveClaudeConfigDir(options)
  const files = SETTINGS_NAMES.map((name) => p.join(configDir, name))
  return { configDir, files: dedupePaths(files, options.platform) }
}

/** 返回项目目录下 Claude Code 项目级配置文件路径列表（.claude/settings.json 与 .claude/settings.local.json）。 */
export function claudeProjectConfigFiles(folder: string, platform: Platform): string[] {
  const p = pathModule(platform)
  const dir = p.join(folder, '.claude')
  return dedupePaths(
    SETTINGS_NAMES.map((name) => p.join(dir, name)),
    platform,
  )
}

interface FileProbe {
  file: string
  entry: string
  exists: boolean
  mtimeMs: number
}

/** 安全探测单个配置文件，捕获缺失、权限拒绝或并发删除等异常，确保不阻断调用链。 */
async function probeConfigFile(file: string): Promise<FileProbe> {
  const info = await stat(file, { bigint: true }).catch(() => null)
  if (!info) {
    return { file, entry: 'missing\n', exists: false, mtimeMs: 0 }
  }
  const mtimeMs = Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
  if (!info.isFile()) {
    return {
      file,
      entry: `other:${info.ino}:${info.mtimeNs}\n`,
      exists: true,
      mtimeMs,
    }
  }
  if (info.size > BigInt(MAX_CONTENT_HASH_BYTES)) {
    return {
      file,
      entry: `large:${info.ino}:${info.size}:${info.mtimeNs}\n`,
      exists: true,
      mtimeMs,
    }
  }
  try {
    const content = await readFile(file)
    const contentDigest = createHash('sha256').update(content).digest('hex')
    return {
      file,
      entry: `file:${content.byteLength}:${contentDigest}\n`,
      exists: true,
      mtimeMs,
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      // stat 与 readFile 之间文件已被删除，按缺失处理，避免计入过时 mtime。
      return { file, entry: 'missing\n', exists: false, mtimeMs: 0 }
    }
    return {
      file,
      entry: `unreadable:${info.ino}:${info.size}:${info.mtimeNs}:${code ?? 'err'}\n`,
      exists: true,
      mtimeMs,
    }
  }
}

async function hashConfigFiles(
  scope: 'user' | 'project',
  baseDir: string,
  files: readonly string[],
  platform: Platform,
): Promise<ClaudeConfigSnapshot> {
  const probes = await Promise.all(files.map((file) => probeConfigFile(file)))
  const hash = createHash('sha256')
  hash.update(`${scope}:${pathKey(baseDir, platform)}\n`)
  let latestMtimeMs = 0
  let exists = false
  for (const probe of probes) {
    hash.update(pathKey(probe.file, platform))
    hash.update('\0')
    hash.update(probe.entry)
    if (probe.exists) {
      exists = true
      if (probe.mtimeMs > latestMtimeMs) latestMtimeMs = probe.mtimeMs
    }
  }
  return {
    fingerprint: hash.digest('hex'),
    latestMtimeMs,
    exists,
    configDir: baseDir,
  }
}

/** 计算 Claude Code 用户级配置文件（settings.json 与 settings.local.json）的稳定指纹快照。 */
export function fingerprintClaudeUserConfig(options: {
  getEnv: (name: string) => string | undefined
  home: string
  platform: Platform
  chosen?: string | null
}): Promise<ClaudeConfigSnapshot> {
  const { configDir, files } = claudeUserConfigFiles(options)
  return hashConfigFiles('user', configDir, files, options.platform)
}

/** 计算项目目录下 Claude Code 配置文件（.claude/settings.json 与 .claude/settings.local.json）的稳定指纹快照。 */
export function fingerprintClaudeProjectConfig(
  folder: string,
  platform: Platform,
): Promise<ClaudeConfigSnapshot> {
  const files = claudeProjectConfigFiles(folder, platform)
  return hashConfigFiles('project', folder, files, platform)
}
