// 通过官方 `agy conversations clean --yes <id>` 静默清理 Antigravity 临时隐藏会话，
// 并顺手移除 `agy conversations clean` 可能残留的空 `brain/<id>` 目录。

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import type { LaunchSpec } from '../catalog'
import type { Env } from '../find-command'
import { withHome } from '../shell-env'
import { agyGeminiDir, DEFAULT_AGY_APP_DATA_DIR, isSafeAgySessionId } from './agy-store'

/** 通知 session-router 在返回 `session/close` 前等待子进程彻底退出，避免清理命中活跃锁。 */
export const WAIT_EXIT_META = 'sh.kettu/wait-exit'

/** 单次调用 `agy conversations clean` 的超时上限（毫秒）。 */
const CLEAN_TIMEOUT_MS = 15_000
/** 命中刚退出瞬时活跃锁或 SQLite 忙状态时的重试退避序列（毫秒）。 */
const DEFAULT_RETRY_DELAYS_MS = [150, 500] as const
/** 禁用 agy 后台自动更新检查，避免 Windows 弹出 `--bg-updater` 控制台窗口。 */
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

const NOT_FOUND_RE = /conversation\b.*not found|\bnot found\b/i
const ACTIVE_SKIP_RE = /\bactive\b.*\bskip|\bskip.*\bactive\b|is still active|status\s+active/i
const DELETED_ZERO_RE = /\bDeleted\s+0\b/i
const TRANSIENT_BUSY_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|resource busy/i

export type AgySessionCleaner = (sessionId: string) => Promise<void>

export interface AgyDirectCli {
  program: string
  args: string[]
}

export interface AgySessionCleanerOptions {
  /** 直接指向 `agy` 可执行文件的路径（绕过 session-router 包装脚本）。 */
  program: string
  /** 置于子命令前的额外基础参数（已过滤 `acp` 与 `--gemini-dir`）。 */
  args?: readonly string[]
  /** 启动代理时继承的基础环境变量。 */
  env?: Env
  /** 宿主操作系统平台。 */
  platform?: Platform
  /** 多账号隔离目录；设置后以该目录作为子命令的 `HOME` / `USERPROFILE`。 */
  home?: string
  /** 可注入的程序执行器，便于单元测试。 */
  run?: (options: ProgramOptions) => Promise<ProgramRun>
  /** 可注入的目录清理器，便于单元测试。 */
  removeDir?: (dir: string) => Promise<void>
  /** 瞬时活跃锁重试退避序列（毫秒），便于单元测试注入 0ms。 */
  retryDelaysMs?: readonly number[]
}

/** 从代理启动规格中提取直接调用 `agy` 子命令的可执行路径与过滤后的基础参数。 */
export function agyDirectCli(spec: LaunchSpec | undefined): AgyDirectCli | null {
  const program = spec?.display.command ?? spec?.command
  if (!program) return null
  const rawArgs = spec?.display.args ?? spec?.args ?? []
  const args: string[] = []
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!
    if (arg === 'acp') continue
    if (arg === '--gemini-dir') {
      i++
      continue
    }
    if (arg.startsWith('--gemini-dir=')) continue
    args.push(arg)
  }
  return { program, args }
}

function silentCliEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === DISABLE_AUTO_UPDATE) continue
    next[key] = value
  }
  next[DISABLE_AUTO_UPDATE] = 'true'
  return next
}

function combinedOutput(run: ProgramRun): string {
  const output = run.output.toString().trim()
  const stdout = run.stdout.trim()
  if (output && stdout && !output.includes(stdout)) return `${stdout}\n${output}`
  return output || stdout
}

function isRetryableClean(run: ProgramRun, text: string): boolean {
  if (run.code === 0) {
    return ACTIVE_SKIP_RE.test(text) || (DELETED_ZERO_RE.test(text) && /\bactive\b/i.test(text))
  }
  return ACTIVE_SKIP_RE.test(text) || TRANSIENT_BUSY_RE.test(text)
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 构造基于 `agy conversations clean --yes <id>` 的 Antigravity 隐藏会话静默清理器。
 * 清理成功后会顺手删除 `brain/<id>` 残余目录；若会话本身未落盘（`not found`）则幂等通过。
 */
export function createAgySessionCleaner(options: AgySessionCleanerOptions): AgySessionCleaner {
  const platform = options.platform ?? (process.platform as Platform)
  const baseArgs = options.args ? [...options.args] : []
  const run = options.run ?? runProgram
  const removeDir =
    options.removeDir ?? ((dir: string) => rm(dir, { recursive: true, force: true }))
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  return async (sessionId: string): Promise<void> => {
    if (!isSafeAgySessionId(sessionId)) {
      throw new Error(`Refused to clean unsafe Antigravity session id: ${sessionId}`)
    }
    const baseEnv = options.env ?? process.env
    const scopedEnv = options.home ? withHome(baseEnv, options.home, platform) : baseEnv
    const env = silentCliEnv(scopedEnv, platform)
    const cwd = options.home ?? os.homedir()
    const paths = platform === 'win32' ? path.win32 : platform ? path.posix : path
    const brainDir = paths.join(
      agyGeminiDir(options.home ?? os.homedir(), platform),
      DEFAULT_AGY_APP_DATA_DIR,
      'brain',
      sessionId,
    )

    let lastFailure = 'unknown error'
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      const result = await run({
        program: options.program,
        args: [...baseArgs, 'conversations', 'clean', '--yes', sessionId],
        cwd,
        env,
        platform,
        timeoutMs: CLEAN_TIMEOUT_MS,
      })
      const text = combinedOutput(result)

      if (result.error) {
        throw new Error(`agy conversations clean failed to start: ${result.error}`)
      }
      if (result.timedOut) {
        throw new Error(`agy conversations clean timed out after ${CLEAN_TIMEOUT_MS}ms`)
      }

      // 目标会话未写盘或已被删除，按幂等成功处理并尝试擦除可能存在的空 brain 目录。
      if (result.code !== 0 && NOT_FOUND_RE.test(text)) {
        await removeDir(brainDir).catch(() => {})
        return
      }

      // 命中刚退出瞬时活跃锁或 SQLite 忙状态时进行有限次退避重试。
      if (isRetryableClean(result, text)) {
        lastFailure = text || `exit code ${result.code ?? 'null'}`
        if (attempt < retryDelays.length) {
          await delay(retryDelays[attempt]!)
          continue
        }
        throw new Error(`agy conversations clean skipped active/busy session: ${lastFailure}`)
      }

      if (result.code === 0) {
        await removeDir(brainDir).catch(() => {})
        return
      }

      lastFailure = text || `exit code ${result.code ?? 'null'}`
      throw new Error(`agy conversations clean failed: ${lastFailure}`)
    }

    throw new Error(`agy conversations clean failed: ${lastFailure}`)
  }
}
