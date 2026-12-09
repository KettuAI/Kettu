// 无项目（Scratch）会话工作目录管理与安全目录校验。

import { randomBytes } from 'node:crypto'
import { mkdir, realpath, rmdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, isAbsolutePath, pathKey } from './paths'

const pad = (n: number) => String(n).padStart(2, '0')

/** 自定义无项目会话根目录允许的最大字符长度。 */
export const MAX_SCRATCH_ROOT_LENGTH = 4096

/** Kettu 在自定义根目录下创建的单次无项目会话子目录命名格式。 */
const SCRATCH_FOLDER_NAME = /^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/

/** 无项目会话根目录安全校验失败原因码。 */
export type ScratchRootIssue =
  | 'empty'
  | 'control'
  | 'relative'
  | 'traversal'
  | 'system-root'
  | 'drive-root'
  | 'home-root'
  | 'not-directory'

export interface ScratchRootValidationOptions {
  platform?: Platform
  homedir?: string
}

export interface ScratchFoldersOptions {
  /** 用户在「设置 › 高级」配置的自定义无项目会话根目录；null 表示使用默认数据目录。 */
  customRoot?: string | null
  /** 可选覆盖用户主目录，用于跨平台单元测试。 */
  homedir?: string
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function stripWindowsPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizeForPlatform(value: string, platform: Platform): string {
  const api = pathApi(platform)
  if (platform === 'win32') {
    return api.resolve(stripWindowsPrefix(value).replace(/\//g, '\\'))
  }
  return api.resolve(value)
}

function isRootDirectory(resolved: string, platform: Platform): boolean {
  const api = pathApi(platform)
  const parsedRoot = api.parse(resolved).root
  if (!parsedRoot) return false
  return pathKey(resolved, platform) === pathKey(parsedRoot, platform)
}

/**
 * 纯路径层的严格安全校验：
 * 禁止空值/控制字符、非绝对路径、含 `..` 的相对穿越路径、系统根（`/`）、
 * Windows 盘符根/UNC 共享根（如 `C:\`、`\\server\share`）以及用户主目录根（`~` / `os.homedir()`）。
 */
export function validateScratchRootPath(
  value: unknown,
  options: ScratchRootValidationOptions = {},
): ScratchRootIssue | null {
  if (typeof value !== 'string') return 'empty'
  if (value.length === 0 || value.length > MAX_SCRATCH_ROOT_LENGTH || value.trim().length === 0) {
    return 'empty'
  }
  if (hasControlChars(value)) return 'control'

  const trimmed = value.trim()
  // 显式拦截仅指向用户主目录根的 `~`、`~/`、`~\` 写法，返回更清晰的主目录根报错。
  if (/^~[\\/]*$/.test(trimmed)) return 'home-root'

  // 禁止任何显式 `..` 路径穿越段，即使规范化后可能仍落在某子目录内。
  if (value.split(/[\\/]/).includes('..')) return 'traversal'

  const platform = options.platform ?? process.platform
  const candidate = platform === 'win32' ? stripWindowsPrefix(value) : value
  if (!isAbsolutePath(candidate, platform)) return 'relative'

  const resolved = normalizeForPlatform(candidate, platform)
  if (isRootDirectory(resolved, platform)) {
    return platform === 'win32' ? 'drive-root' : 'system-root'
  }

  const home = options.homedir ?? os.homedir()
  if (home && isAbsolutePath(home, platform)) {
    const resolvedHome = normalizeForPlatform(home, platform)
    if (pathKey(resolved, platform) === pathKey(resolvedHome, platform)) {
      return 'home-root'
    }
  }

  return null
}

/**
 * 规范化一个可能尚未创建的绝对目录路径：向上定位最近已存在的祖先目录并执行 `realpath`，
 * 再将不存在的尾部子目录段按原顺序拼回。
 */
export async function canonicalizeExistingOrMissing(
  target: string,
  platform: Platform,
  realpathFn: (value: string) => Promise<string> = realpath,
): Promise<string> {
  const api = pathApi(platform)
  const resolved = normalizeForPlatform(target, platform)
  let current = resolved
  const tail: string[] = []
  for (;;) {
    try {
      const canonicalAncestor = await canonicalizePath(current, platform, realpathFn)
      return tail.length === 0 ? canonicalAncestor : api.join(canonicalAncestor, ...tail)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = api.dirname(current)
      if (parent === current) return resolved
      tail.unshift(api.basename(current))
      current = parent
    }
  }
}

/**
 * 磁盘与符号链接层安全复核：
 * 在通过纯路径校验后，校验目标（或最近已存在祖先）不能是普通文件，
 * 并将 `realpath` 解析后的真实路径与真实主目录再复核一次，防止经符号链接绕过根目录或主目录限制。
 */
export async function validateScratchRootOnDisk(
  value: string,
  options: ScratchRootValidationOptions = {},
): Promise<{ ok: true; canonical: string } | { ok: false; issue: ScratchRootIssue }> {
  const platform = options.platform ?? process.platform
  const initialIssue = validateScratchRootPath(value, { ...options, platform })
  if (initialIssue) return { ok: false, issue: initialIssue }

  const api = pathApi(platform)
  const resolved = normalizeForPlatform(value, platform)

  // 检查目标本身或最近已存在的祖先是否为目录，拒绝普通文件。
  let probe = resolved
  for (;;) {
    try {
      const info = await stat(probe)
      if (!info.isDirectory()) return { ok: false, issue: 'not-directory' }
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTDIR') return { ok: false, issue: 'not-directory' }
      if (code !== 'ENOENT') break
      const parent = api.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }

  let canonical: string
  try {
    canonical = await canonicalizeExistingOrMissing(resolved, platform, realpath)
  } catch {
    canonical = resolved
  }

  const rawHome = options.homedir ?? os.homedir()
  let canonicalHome = rawHome
  if (rawHome && isAbsolutePath(rawHome, platform)) {
    canonicalHome = await canonicalizePath(rawHome, platform, realpath).catch(() => rawHome)
  }

  // 同时对比规范化主目录与原始主目录，覆盖符号链接与 macOS 大小写不敏感变体。
  const postIssue =
    validateScratchRootPath(canonical, { platform, homedir: canonicalHome }) ??
    validateScratchRootPath(canonical, { platform, homedir: rawHome })
  if (postIssue) return { ok: false, issue: postIssue }

  return { ok: true, canonical }
}

/**
 * 为每个无项目（Scratch）会话分配独立空目录。
 * 支持自定义新建根目录，同时通过「默认根目录 + 已记忆的历史无项目会话目录 + 当前自定义根下
 * 严格命名子目录」三层匹配，确保老无项目会话原路径完全兼容，且不会暴露自定义根目录中的无关文件夹。
 */
export class ScratchFolders {
  private defaultCanonicalRoot: string | null = null
  private customRootRaw: string | null
  private customCanonicalRoot: string | null = null
  private readonly homedir: string | undefined
  private readonly knownFolders = new Set<string>()

  constructor(
    private readonly defaultRoot: string,
    private readonly platform: Platform,
    private readonly now: () => Date = () => new Date(),
    options: ScratchFoldersOptions = {},
  ) {
    this.customRootRaw = options.customRoot ?? null
    this.homedir = options.homedir
  }

  /** 解析默认根与当前自定义根的规范路径，不创建任何目录。 */
  async ready(): Promise<void> {
    if (this.defaultCanonicalRoot === null) {
      this.defaultCanonicalRoot = await canonicalizeExistingOrMissing(
        this.defaultRoot,
        this.platform,
        realpath,
      )
    }
    if (this.customRootRaw !== null && this.customCanonicalRoot === null) {
      await this.resolveCustomRoot(this.customRootRaw)
    }
  }

  /** 动态更新新建无项目会话使用的自定义根目录；仅作用于后续新建目录，不影响已有老会话识别。 */
  async setCustomRoot(customRoot: string | null): Promise<void> {
    this.customRootRaw = customRoot
    if (customRoot === null) {
      this.customCanonicalRoot = null
      return
    }
    await this.resolveCustomRoot(customRoot)
  }

  /** 记忆既有无项目会话的具体目录，确保切换自定义根目录或重启后历史会话仍保持兼容。 */
  remember(folder: string): void {
    if (!folder) return
    this.knownFolders.add(pathKey(folder, this.platform))
  }

  /** 在当前生效根目录下新建空会话目录 `scratch-YYYY-MM-DD-xxxxxx`，返回规范路径。 */
  async create(): Promise<string> {
    await this.ready()
    let targetRoot: string
    if (this.customRootRaw !== null) {
      const checked = await validateScratchRootOnDisk(this.customRootRaw, {
        platform: this.platform,
        ...(this.homedir !== undefined ? { homedir: this.homedir } : {}),
      })
      if (!checked.ok) {
        throw new Error(`Unsafe custom scratch root (${checked.issue}): ${this.customRootRaw}`)
      }
      await mkdir(checked.canonical, { recursive: true, mode: 0o700 })
      // 落盘后再次 realpath 校验，杜绝符号链接竞争条件。
      const realRoot = await canonicalizePath(checked.canonical, this.platform, realpath)
      const realChecked = await validateScratchRootOnDisk(realRoot, {
        platform: this.platform,
        ...(this.homedir !== undefined ? { homedir: this.homedir } : {}),
      })
      if (!realChecked.ok) {
        throw new Error(`Unsafe custom scratch root (${realChecked.issue}): ${realRoot}`)
      }
      this.customCanonicalRoot = realRoot
      targetRoot = realRoot
    } else {
      targetRoot = this.defaultCanonicalRoot!
      await mkdir(targetRoot, { recursive: true, mode: 0o700 })
    }

    const d = this.now()
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const folder = path.join(targetRoot, `scratch-${day}-${randomBytes(3).toString('hex')}`)
    await mkdir(folder, { mode: 0o700 })
    this.knownFolders.add(pathKey(folder, this.platform))
    return folder
  }

  /** 清理未曾发送消息的预热空会话目录；非空目录保留，且绝不删除根目录自身。 */
  async removeIfEmpty(folder: string): Promise<void> {
    if (!this.contains(folder)) return
    const key = pathKey(folder, this.platform)
    if (
      (this.defaultCanonicalRoot !== null &&
        key === pathKey(this.defaultCanonicalRoot, this.platform)) ||
      (this.customCanonicalRoot !== null &&
        key === pathKey(this.customCanonicalRoot, this.platform))
    ) {
      return
    }
    try {
      await rmdir(folder)
      this.knownFolders.delete(key)
    } catch {
      // 目录非空或已被删除时静默保留。
    }
  }

  /**
   * 判断规范路径是否属于无项目会话目录（或其内部子路径）：
   * 1. 默认 `<userData>/scratch` 下的任意子路径（100% 兼容历史无项目会话与定时任务临时目录）；
   * 2. 已记忆的历史无项目会话具体目录（切换自定义目录或重启后仍有效，且隔离同级无关目录）；
   * 3. 当前自定义根目录下符合 `scratch-YYYY-MM-DD-xxxxxx` 格式的子目录及其内部路径。
   */
  contains(canonical: string): boolean {
    const key = pathKey(canonical, this.platform)
    const sep = this.platform === 'win32' ? '\\' : '/'

    if (this.defaultCanonicalRoot !== null) {
      const defKey = pathKey(this.defaultCanonicalRoot, this.platform)
      if (key.startsWith(defKey + sep)) return true
    }

    for (const known of this.knownFolders) {
      if (key === known || key.startsWith(known + sep)) return true
    }

    if (this.customCanonicalRoot !== null) {
      const customKey = pathKey(this.customCanonicalRoot, this.platform)
      const prefix = customKey + sep
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length)
        const firstSep = rest.indexOf(sep)
        const firstSegment = firstSep < 0 ? rest : rest.slice(0, firstSep)
        if (SCRATCH_FOLDER_NAME.test(firstSegment)) return true
      }
    }

    return false
  }

  private async resolveCustomRoot(customRoot: string): Promise<void> {
    const checked = await validateScratchRootOnDisk(customRoot, {
      platform: this.platform,
      ...(this.homedir !== undefined ? { homedir: this.homedir } : {}),
    })
    this.customCanonicalRoot = checked.ok ? checked.canonical : null
  }
}
