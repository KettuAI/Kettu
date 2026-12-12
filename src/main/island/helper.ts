// 灵动岛原生 Swift helper 启动器：
// 作为 Tier 3 客户端原生插件（sh.kettu.dynamic-island），优先从 ClientNativePluginHost
// 管理的受管版本目录启动；若用户已卸载该原生插件则返回 null 且绝不启动随包旧文件。
// 进程环境变量经过最小净化，不泄漏任何用户或 Agent 凭据。

import { spawn } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { app } from 'electron'
import { sanitizedNativeEnv } from '../native-plugins/host'
import type { HelperProcess } from './bridge'

const NAME = 'kettu-island'

/**
 * 解析本地开发或历史遗留随包 `kettu-island` 路径：
 * - 非打包开发态：优先 `KETTU_ISLAND_BIN`，其次同级独立插件仓 `../plugins/dynamic-island/out/kettu-island`，
 *   最后回退历史 `out/helpers/kettu-island`；
 * - 打包正式版：灵动岛已迁至独立发版通道，仅在存在历史随包文件时返回以支持老用户迁移，否则返回 null。
 */
export function bundledIslandHelperFile(): string | null {
  if (app.isPackaged) {
    const legacy = join(process.resourcesPath, 'helpers', NAME)
    return existsSync(legacy) ? legacy : null
  }
  const explicit = process.env.KETTU_ISLAND_BIN?.trim()
  if (explicit) return resolve(explicit)
  const siblingPlugins = resolve(app.getAppPath(), '..', 'plugins', 'dynamic-island', 'out', NAME)
  if (existsSync(siblingPlugins)) return siblingPlugins
  const legacyDev = join(app.getAppPath(), 'out', 'helpers', NAME)
  return existsSync(legacyDev) ? legacyDev : null
}

function helperEnv(): NodeJS.ProcessEnv {
  return sanitizedNativeEnv({
    platform: 'darwin',
    // 非打包开发态下允许按需开启灵动岛调试日志。
    allowDebugEnvKeys: app.isPackaged ? [] : ['KETTU_ISLAND_DEBUG'],
  })
}

export interface SpawnIslandHelperOptions {
  /**
   * 由 ClientNativePluginHost 注入的受管二进制解析器。
   * 传入时严格以其返回值为准：返回 null（未安装或已卸载）时直接拒绝启动。
   */
  resolveBinary?: () => string | null
}

/** 启动受管的灵动岛原生进程；非 macOS、插件已卸载或二进制缺失时返回 null。 */
export async function spawnIslandHelper(
  options?: SpawnIslandHelperOptions,
): Promise<HelperProcess | null> {
  if (process.platform !== 'darwin') return null
  const file = options?.resolveBinary ? options.resolveBinary() : bundledIslandHelperFile()
  if (!file) return null
  try {
    await access(file, constants.X_OK)
  } catch {
    return null
  }
  const child = spawn(file, [], { stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() })
  const exits: ((code: number | null, signal: string | null) => void)[] = []
  let exited = false
  const exit = (code: number | null, signal: string | null): void => {
    if (exited) return
    exited = true
    for (const listener of exits) listener(code, signal)
  }
  child.on('exit', (code, signal) => exit(code, signal))
  // 无法启动的程序只会触发 `error` 而非 `exit`。
  child.on('error', () => exit(null, 'error'))
  // helper 退出后会关闭其标准输入，避免主进程后续写入抛出未捕获异常。
  child.stdin.on('error', () => undefined)
  child.stderr.setEncoding('utf8')
  return {
    write: (line) => {
      if (!child.stdin.destroyed) child.stdin.write(line)
    },
    unread: () => child.stdin.writableLength,
    onStdout: (listener) => child.stdout.on('data', (chunk: Buffer) => listener(chunk)),
    onStderr: (listener) => child.stderr.on('data', (text: string) => listener(text)),
    onExit: (listener) => {
      exits.push(listener)
    },
    kill: () => {
      if (!exited) child.kill('SIGKILL')
    },
  }
}
