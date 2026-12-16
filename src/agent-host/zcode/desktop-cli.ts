// ZCode Desktop 自带 CLI 探测、Electron Node 运行时定位与 provider config 环境变量构造。
// ZCode 桌面版（如 Linux `/opt/ZCode`）在 `resources/glm/zcode.cjs` 附带了完整可用的 CLI，
// 需要配合宿主桌面版的 Electron 二进制（`ELECTRON_RUN_AS_NODE=1`）以及内置/个人 provider config
// 环境变量启动，避免命中 PATH 上的桌面 GUI 入口反复拉起窗口（#4760 / #1786）。

import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
  zcodeProviderConfigFile,
} from './credentials'

/** 与 `CliFiles` 兼容的最小文件访问接口，避免与 `installed-cli.ts` 产生循环依赖。 */
export interface ZCodeDesktopFiles {
  isFile(file: string): Promise<boolean>
  realpath(file: string): Promise<string>
  readText(file: string, limit?: number): Promise<string>
}

/** ZCode Desktop 自带 CLI 解析结果（与 `ResolvedCli` 结构对齐）。 */
export interface ResolvedZCodeDesktopCli {
  path: string
  env: Record<string, string>
  runner?: string
  runnerArgs?: string[]
}

const WRAPPER_READ_LIMIT = 8 * 1024

/**
 * Builds a base64 `--import` ESM resolve hook so `resources/glm/zcode.cjs` can resolve
 * `@napi-rs/keyring` from ZCode Desktop's `app.asar` (or unpacked `resources/app`) even when
 * Electron fuses disable `NODE_OPTIONS` and `NODE_PATH` does not apply to ESM `import()`.
 */
export function zcodeKeyringImportArg(keyringEntry: string): string {
  const source = [
    'import{existsSync}from"node:fs";',
    'import*as m from"node:module";',
    'import{pathToFileURL}from"node:url";',
    `const p=${JSON.stringify(keyringEntry)};`,
    'if(typeof m.registerHooks==="function"&&existsSync(p)){',
    'm.registerHooks({resolve(s,c,n){',
    'if(s!=="@napi-rs/keyring")return n(s,c);',
    'try{return n(s,c)}catch{return{shortCircuit:true,url:pathToFileURL(p).href}}',
    '}});',
    '}',
  ].join('')
  return `--import=data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`
}

function pathFor(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function nonEmpty(value: string | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function defaultHome(env: Env | undefined, platform: Platform): string {
  const fromEnv =
    platform === 'win32'
      ? nonEmpty(env ? getEnv(env, 'USERPROFILE', platform) : undefined)
      : nonEmpty(env ? getEnv(env, 'HOME', platform) : undefined)
  return fromEnv ?? os.homedir()
}

/** 返回各平台常见 ZCode Desktop 安装目录下的自带 CLI（`resources/glm/zcode.cjs`）候选路径。 */
export function zcodeDesktopCliCandidates(env: Env, platform: Platform): string[] {
  if (platform === 'win32') {
    const out: string[] = []
    const localAppData = nonEmpty(getEnv(env, 'LOCALAPPDATA', platform))
    if (localAppData) {
      out.push(path.win32.join(localAppData, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'))
    }
    const programFiles = nonEmpty(getEnv(env, 'PROGRAMFILES', platform))
    if (programFiles) {
      out.push(path.win32.join(programFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'))
    }
    const programFilesX86 = nonEmpty(getEnv(env, 'PROGRAMFILES(X86)', platform))
    if (programFilesX86) {
      out.push(path.win32.join(programFilesX86, 'ZCode', 'resources', 'glm', 'zcode.cjs'))
    }
    return out
  }

  const home = defaultHome(env, platform)
  if (platform === 'darwin') {
    return [
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      path.posix.join(
        home,
        'Applications',
        'ZCode.app',
        'Contents',
        'Resources',
        'glm',
        'zcode.cjs',
      ),
    ]
  }

  return [
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/opt/zcode/resources/glm/zcode.cjs',
    '/usr/lib/zcode/resources/glm/zcode.cjs',
    '/usr/lib/ZCode/resources/glm/zcode.cjs',
    '/usr/share/zcode/resources/glm/zcode.cjs',
    path.posix.join(home, '.local', 'opt', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.posix.join(home, '.local', 'share', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
  ]
}

/** 提取 ZCode Desktop 自带 CLI 入口所属的 `resources` 目录；非标准布局返回 null。 */
export function zcodeDesktopResourcesDir(file: string, platform: Platform): string | null {
  const p = pathFor(platform)
  const base = p.basename(file).toLowerCase()
  if (base !== 'zcode.cjs') return null
  const glmDir = p.dirname(file)
  if (p.basename(glmDir).toLowerCase() !== 'glm') return null
  const resourcesDir = p.dirname(glmDir)
  if (p.basename(resourcesDir).toLowerCase() !== 'resources') return null
  return resourcesDir
}

/** 构造与 `resourcesDir` 配对的 ZCode Desktop Electron 运行时二进制候选路径。 */
function electronRunnerCandidates(resourcesDir: string, platform: Platform): string[] {
  const p = pathFor(platform)
  const appDir = p.dirname(resourcesDir)
  if (platform === 'win32') {
    return [p.join(appDir, 'ZCode.exe'), p.join(appDir, 'zcode.exe')]
  }
  if (platform === 'darwin') {
    // macOS 上优先复用 LSUIElement Helper 避免跳出 Dock 图标，缺失时回退主应用二进制。
    return [
      p.join(appDir, 'Frameworks', 'ZCode Helper.app', 'Contents', 'MacOS', 'ZCode Helper'),
      p.join(appDir, 'MacOS', 'ZCode'),
      p.join(appDir, 'MacOS', 'zcode'),
    ]
  }
  return [p.join(appDir, 'zcode'), p.join(appDir, 'ZCode')]
}

/** 从简单 POSIX shell 包装脚本中静态提取 `exec` 转发的绝对路径，用于发现非标准路径安装的 ZCode Desktop。 */
function extractShellExecTargets(scriptText: string): string[] {
  const lines = scriptText.split(/\r?\n/)
  if (!lines[0]?.startsWith('#!')) return []
  const vars = new Map<string, string>()
  const targets: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line || line.startsWith('#')) continue
    const assign =
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;#&|]+))$/.exec(
        line,
      )
    if (assign) {
      const val = assign[2] ?? assign[3] ?? assign[4] ?? ''
      if (val.startsWith('/')) vars.set(assign[1]!, val)
      continue
    }
    const withoutLeadEnv = line.replace(
      /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;#&|]*)\s+)+/,
      '',
    )
    const execMatch = /^exec\s+(.+)$/.exec(withoutLeadEnv)
    if (!execMatch) continue
    const parts = execMatch[1]!.trim().split(/\s+/)
    for (const raw of parts) {
      const unquoted = raw.replace(/^['"]|['"]$/g, '')
      const expanded =
        vars.get(unquoted.replace(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/, '$1')) ?? unquoted
      if (expanded.startsWith('/')) {
        targets.push(expanded)
        break
      }
    }
  }
  return targets
}

/**
 * 从被拦截的 ZCode 桌面 GUI 二进制路径推导同安装目录下的自带 CLI 入口（`resources/glm/zcode.cjs`），
 * 支持自定义安装目录、软链与简单 POSIX shell 包装脚本。
 */
export async function zcodeBundledCliFromDesktopBinary(
  desktopFile: string,
  platform: Platform,
  files: ZCodeDesktopFiles,
): Promise<string | null> {
  const p = pathFor(platform)
  const checkBinary = async (binary: string): Promise<string | null> => {
    const real = await files.realpath(binary).catch(() => binary)
    const dirs = real !== binary ? [p.dirname(real), p.dirname(binary)] : [p.dirname(binary)]
    for (const dir of dirs) {
      const candidates =
        platform === 'darwin' && p.basename(dir).toLowerCase() === 'macos'
          ? [p.join(p.dirname(dir), 'Resources', 'glm', 'zcode.cjs')]
          : [p.join(dir, 'resources', 'glm', 'zcode.cjs')]
      for (const candidate of candidates) {
        if (await files.isFile(candidate)) return candidate
      }
    }
    return null
  }

  const direct = await checkBinary(desktopFile)
  if (direct) return direct

  if (platform === 'linux' || platform === 'darwin') {
    const head = await files.readText(desktopFile, WRAPPER_READ_LIMIT).catch(() => null)
    if (head && head.startsWith('#!')) {
      for (const target of extractShellExecTargets(head)) {
        const fromTarget = await checkBinary(target)
        if (fromTarget) return fromTarget
      }
    }
  }
  return null
}

/**
 * 解析 ZCode Desktop 自带 CLI 入口（`resources/glm/zcode.cjs`）：
 * 1. 优先搭配同目录 ZCode Desktop 的 Electron 二进制并以 `ELECTRON_RUN_AS_NODE=1` 运行
 *    （与 ZCode Desktop 自身启动方式一致，确保 `runtime: electron-node` 原生 ABI 兼容）；
 * 2. 若未找到 Electron 运行时则回退至用户 Node.js；
 * 3. 自动补齐内置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 与个人 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
 *    环境变量（若用户环境已显式配置则尊重用户配置，不覆盖）。
 */
export async function resolveZCodeDesktopCli(
  found: string,
  platform: Platform,
  files: ZCodeDesktopFiles,
  node: string | null,
  env?: Env,
): Promise<ResolvedZCodeDesktopCli | null> {
  const real = await files.realpath(found).catch(() => found)
  const resourcesDir =
    zcodeDesktopResourcesDir(real, platform) ?? zcodeDesktopResourcesDir(found, platform)
  if (!resourcesDir) return null

  const p = pathFor(platform)
  let electronRunner: string | null = null
  for (const candidate of electronRunnerCandidates(resourcesDir, platform)) {
    if (await files.isFile(candidate)) {
      electronRunner = candidate
      break
    }
  }

  const runner = electronRunner ?? node
  if (!runner) return null

  const resolvedEnv: Record<string, string> = {}
  if (electronRunner) {
    resolvedEnv.ELECTRON_RUN_AS_NODE = '1'
  }
  resolvedEnv.NODE_NO_WARNINGS = '1'

  const existingBuiltin = nonEmpty(
    env ? getEnv(env, ZCODE_BUILTIN_PROVIDER_CONFIG_VAR, platform) : undefined,
  )
  if (!existingBuiltin) {
    const builtinConfig = p.join(resourcesDir, 'config', 'provider', 'zcode-builtin.json')
    if (await files.isFile(builtinConfig)) {
      resolvedEnv[ZCODE_BUILTIN_PROVIDER_CONFIG_VAR] = builtinConfig
    }
  }

  const existingPersonal = nonEmpty(
    env ? getEnv(env, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, platform) : undefined,
  )
  if (!existingPersonal) {
    const home = defaultHome(env, platform)
    resolvedEnv[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
      env ?? {},
      home,
      platform,
    )
  }

  // ZCode Desktop bundles `@napi-rs/keyring` inside `app.asar` (or unpacked `resources/app`), not
  // beside `resources/glm/zcode.cjs`. Check both the inner entry (when the host itself runs under
  // Electron's asar-patched fs, where `stat(app.asar).isFile()` is false) and the archive path
  // (when the host runs under plain Node.js, as in the daemon or tests).
  const unpackedKeyring = p.join(
    resourcesDir,
    'app',
    'node_modules',
    '@napi-rs',
    'keyring',
    'index.js',
  )
  const asarKeyring = p.join(
    resourcesDir,
    'app.asar',
    'node_modules',
    '@napi-rs',
    'keyring',
    'index.js',
  )
  const asarArchive = p.join(resourcesDir, 'app.asar')
  let keyringEntry: string | null = null
  if (await files.isFile(unpackedKeyring)) {
    keyringEntry = unpackedKeyring
  } else if (
    electronRunner &&
    ((await files.isFile(asarKeyring)) || (await files.isFile(asarArchive)))
  ) {
    keyringEntry = asarKeyring
  }
  const runnerArgs = keyringEntry ? [zcodeKeyringImportArg(keyringEntry)] : undefined

  return {
    path: found,
    env: resolvedEnv,
    runner,
    ...(runnerArgs ? { runnerArgs } : {}),
  }
}
