// Windows 桌面端通过资源管理器启动时不会加载终端配置（如 PowerShell $PROFILE），
// 因此静态探测 fnm 等版本管理器及常见工具链的持久默认目录，以低优先级追加到 PATH 末尾。

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { deleteEnv, getEnv, pathEntries, type Env } from './find-command'
import { compareVersions, normalizeVersion } from './versions'

/** 探测 Windows 工具链目录所需的文件系统接口，方便在任意系统下进行单元测试。 */
export interface WindowsToolchainFs {
  isDir(dir: string): Promise<boolean>
  isFile(file: string): Promise<boolean>
  readDir(dir: string): Promise<string[]>
}

export const DEFAULT_WINDOWS_TOOLCHAIN_FS: WindowsToolchainFs = {
  isDir: async (dir) => {
    try {
      return (await stat(dir)).isDirectory()
    } catch {
      return false
    }
  },
  isFile: async (file) => {
    try {
      return (await stat(file)).isFile()
    } catch {
      return false
    }
  },
  readDir: async (dir) => {
    try {
      return await readdir(dir)
    } catch {
      return []
    }
  },
}

/** 统一生成 Windows PATH 去重键：忽略大小写并去除末尾多余分隔符。 */
function pathKey(entry: string): string {
  return entry.toLowerCase().replace(/[\\/]+$/, '')
}

/** 读取环境变量中的 Windows 绝对目录路径，自动去除空白和成对双引号。 */
function envDir(env: Env, name: string): string | null {
  const raw = getEnv(env, name, 'win32')
  if (!raw) return null
  const trimmed = raw
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim()
  if (!trimmed || !path.win32.isAbsolute(trimmed)) return null
  return trimmed
}

/** 对候选路径列表按 Windows 大小写不敏感规则保序去重。 */
function uniqueDirs(dirs: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of dirs) {
    if (!dir) continue
    const key = pathKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

/** 检查目录中是否直接包含 node.exe，用于确认 Node 版本目录可直接运行。 */
function hasNodeExe(dir: string, fs: WindowsToolchainFs): Promise<boolean> {
  return fs.isFile(path.win32.join(dir, 'node.exe'))
}

/** 返回候选列表中第一个存在且包含 node.exe 的目录。 */
async function firstNodeDir(
  candidates: readonly string[],
  fs: WindowsToolchainFs,
): Promise<string | null> {
  for (const dir of candidates) {
    if (await hasNodeExe(dir, fs)) return dir
  }
  return null
}

/** 返回候选列表中第一个存在的目录。 */
async function firstExistingDir(
  candidates: readonly string[],
  fs: WindowsToolchainFs,
): Promise<string | null> {
  for (const dir of candidates) {
    if (await fs.isDir(dir)) return dir
  }
  return null
}

/**
 * 探测单个 fnm 根目录下的可用 Node 目录：
 * 优先使用持久别名（default / lts-latest），未设置别名时回退至 node-versions 下最新版本。
 */
async function resolveFnmRoot(root: string, fs: WindowsToolchainFs): Promise<string | null> {
  const aliasMatch = await firstNodeDir(
    [
      path.win32.join(root, 'aliases', 'default'),
      path.win32.join(root, 'aliases', 'default', 'installation'),
      path.win32.join(root, 'aliases', 'lts-latest'),
      path.win32.join(root, 'aliases', 'lts-latest', 'installation'),
    ],
    fs,
  )
  if (aliasMatch) return aliasMatch

  const versionsDir = path.win32.join(root, 'node-versions')
  const entries = (await fs.readDir(versionsDir))
    .filter((name) => normalizeVersion(name) !== null)
    .sort((a, b) => compareVersions(b, a))

  for (const version of entries) {
    const versionDir = path.win32.join(versionsDir, version)
    const found = await firstNodeDir([path.win32.join(versionDir, 'installation'), versionDir], fs)
    if (found) return found
  }
  return null
}

/** 按官方优先级探测 fnm 根目录（FNM_DIR -> APPDATA -> LOCALAPPDATA -> USERPROFILE）。 */
async function detectFnmDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const fnmDir = envDir(env, 'FNM_DIR')
  const appData = envDir(env, 'APPDATA')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const userProfile = envDir(env, 'USERPROFILE')
  const roots = uniqueDirs([
    fnmDir,
    appData ? path.win32.join(appData, 'fnm') : null,
    localAppData ? path.win32.join(localAppData, 'fnm') : null,
    userProfile ? path.win32.join(userProfile, '.fnm') : null,
  ])
  for (const root of roots) {
    const found = await resolveFnmRoot(root, fs)
    if (found) return [found]
  }
  return []
}

/** 解析 Windows 系统盘根目录（优先 SystemDrive，其次 SystemRoot 盘符，默认 C:\）。 */
function systemDriveRoot(env: Env): string {
  const drive = getEnv(env, 'SystemDrive', 'win32')?.trim()
  if (drive && /^[A-Za-z]:$/.test(drive)) return `${drive}\\`
  const systemRoot = envDir(env, 'SystemRoot')
  return systemRoot ? path.win32.parse(systemRoot).root : 'C:\\'
}

/** 探测 nvm-windows 的激活符号链接目录，未激活时依次回退检查 NVM_HOME 与常见默认目录下的最新版本。 */
async function detectNvmDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const nvmSymlink = envDir(env, 'NVM_SYMLINK')
  const nvmHome = envDir(env, 'NVM_HOME')
  const appData = envDir(env, 'APPDATA')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const direct = await firstNodeDir(
    uniqueDirs([nvmSymlink, path.win32.join(systemDriveRoot(env), 'nvm4w', 'nodejs')]),
    fs,
  )
  if (direct) return [direct]

  const nvmRoots = uniqueDirs([
    nvmHome,
    appData ? path.win32.join(appData, 'nvm') : null,
    localAppData ? path.win32.join(localAppData, 'nvm') : null,
  ])
  for (const root of nvmRoots) {
    const entries = (await fs.readDir(root))
      .filter((name) => normalizeVersion(name) !== null)
      .sort((a, b) => compareVersions(b, a))
    for (const version of entries) {
      const candidate = path.win32.join(root, version)
      if (await hasNodeExe(candidate, fs)) return [candidate]
    }
  }
  return []
}

/** 探测 Volta 的 shims/bin 目录。 */
async function detectVoltaDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const voltaHome = envDir(env, 'VOLTA_HOME')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const found = await firstExistingDir(
    uniqueDirs([
      voltaHome ? path.win32.join(voltaHome, 'bin') : null,
      localAppData ? path.win32.join(localAppData, 'Volta', 'bin') : null,
    ]),
    fs,
  )
  return found ? [found] : []
}

/** 探测 mise 的 shims 目录。 */
async function detectMiseDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const miseDataDir = envDir(env, 'MISE_DATA_DIR')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const found = await firstExistingDir(
    uniqueDirs([
      miseDataDir ? path.win32.join(miseDataDir, 'shims') : null,
      localAppData ? path.win32.join(localAppData, 'mise', 'shims') : null,
    ]),
    fs,
  )
  return found ? [found] : []
}

/** 探测 proto 的 shims 与 bin 目录。 */
async function detectProtoDirs(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const protoHome = envDir(env, 'PROTO_HOME')
  const userProfile = envDir(env, 'USERPROFILE')
  const roots = uniqueDirs([protoHome, userProfile ? path.win32.join(userProfile, '.proto') : null])
  for (const root of roots) {
    const candidates = [path.win32.join(root, 'shims'), path.win32.join(root, 'bin')]
    const checks = await Promise.all(candidates.map((dir) => fs.isDir(dir)))
    const existing = candidates.filter((_, index) => checks[index])
    if (existing.length > 0) return existing
  }
  return []
}

/** 探测 Scoop 的 shims 目录。 */
async function detectScoopDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const scoop = envDir(env, 'SCOOP')
  const userProfile = envDir(env, 'USERPROFILE')
  const found = await firstExistingDir(
    uniqueDirs([
      scoop ? path.win32.join(scoop, 'shims') : null,
      userProfile ? path.win32.join(userProfile, 'scoop', 'shims') : null,
    ]),
    fs,
  )
  return found ? [found] : []
}

/** 探测 Chocolatey 的 bin 目录。 */
async function detectChocolateyDir(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const choco = envDir(env, 'ChocolateyInstall')
  const programData =
    envDir(env, 'ProgramData') ?? path.win32.join(systemDriveRoot(env), 'ProgramData')
  const found = await firstExistingDir(
    uniqueDirs([
      choco ? path.win32.join(choco, 'bin') : null,
      path.win32.join(programData, 'chocolatey', 'bin'),
    ]),
    fs,
  )
  return found ? [found] : []
}

/** 探测 npm、pnpm、Yarn、bun、Cargo、Go、用户 .local\bin 与 WinGet Links 等常见全局 CLI 目录。 */
async function detectUserToolDirs(env: Env, fs: WindowsToolchainFs): Promise<string[]> {
  const appData = envDir(env, 'APPDATA')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const userProfile = envDir(env, 'USERPROFILE')
  const pnpmHome = envDir(env, 'PNPM_HOME')
  const bunInstall = envDir(env, 'BUN_INSTALL')
  const cargoHome = envDir(env, 'CARGO_HOME')
  const goPath = envDir(env, 'GOPATH')
  const candidates = uniqueDirs([
    appData ? path.win32.join(appData, 'npm') : null,
    pnpmHome,
    localAppData ? path.win32.join(localAppData, 'pnpm') : null,
    localAppData ? path.win32.join(localAppData, 'Yarn', 'bin') : null,
    bunInstall ? path.win32.join(bunInstall, 'bin') : null,
    userProfile ? path.win32.join(userProfile, '.bun', 'bin') : null,
    cargoHome ? path.win32.join(cargoHome, 'bin') : null,
    userProfile ? path.win32.join(userProfile, '.cargo', 'bin') : null,
    goPath ? path.win32.join(goPath, 'bin') : null,
    userProfile ? path.win32.join(userProfile, 'go', 'bin') : null,
    userProfile ? path.win32.join(userProfile, '.local', 'bin') : null,
    localAppData ? path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links') : null,
  ])
  const checks = await Promise.all(candidates.map((dir) => fs.isDir(dir)))
  return candidates.filter((_, index) => checks[index])
}

/**
 * 并发探测 Windows 本机存在的版本管理器与全局 CLI 目录，按稳定优先级去重返回。
 */
export async function discoverWindowsToolchainPaths(
  env: Env,
  fs: WindowsToolchainFs = DEFAULT_WINDOWS_TOOLCHAIN_FS,
): Promise<string[]> {
  const groups = await Promise.all([
    detectFnmDir(env, fs),
    detectNvmDir(env, fs),
    detectVoltaDir(env, fs),
    detectMiseDir(env, fs),
    detectProtoDirs(env, fs),
    detectScoopDir(env, fs),
    detectChocolateyDir(env, fs),
    detectUserToolDirs(env, fs),
  ])
  return uniqueDirs(groups.flat())
}

/**
 * 将探测到的 Windows 工具链目录低优先级追加到 env 的 PATH 末尾（保留原有 PATH 顺序与键名）。
 * `lookupEnv` 可传入合并了最新注册表变量的环境对象，仅用于定位 FNM_DIR 等变量位置。
 */
export async function withWindowsToolchainPaths(
  env: Env,
  fs: WindowsToolchainFs = DEFAULT_WINDOWS_TOOLCHAIN_FS,
  lookupEnv: Env = env,
): Promise<Env> {
  const discovered = await discoverWindowsToolchainPaths(lookupEnv, fs)
  if (discovered.length === 0) return env

  const existing = pathEntries(env, 'win32')
  const known = new Set(existing.map(pathKey))
  const additions = discovered.filter((dir) => !known.has(pathKey(dir)))
  if (additions.length === 0) return env

  const name = Object.keys(env).find((candidate) => candidate.toUpperCase() === 'PATH') ?? 'Path'
  const out = { ...env }
  deleteEnv(out, 'PATH', 'win32')
  out[name] = [...existing, ...additions].join(';')
  return out
}
