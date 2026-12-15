// 外部 MCP 本地 HTTP 端点的独立 Bearer Token 持久化管理。
// 令牌保存在 `<userDataPath>/external-mcp-token`（0600 仅本人可读），绝不写入 settings.json，
// 并注册到进程日志脱敏表，防止意外落盘到诊断日志。

import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { addLogSecret } from '@shared/log/process-log'
import { uniqueAtomicTempPath } from './settings-file'

export const EXTERNAL_TOKEN_FILE = 'external-mcp-token'
const TOKEN_PREFIX = 'kettu_mcp_'
const TOKEN_PATTERN = /^kettu_mcp_[A-Za-z0-9_-]{32,128}$/
const MAX_TOKEN_BYTES = 256

/** 生成一把全新的高熵外部 MCP Bearer Token。 */
export function newExternalMcpToken(): string {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  addLogSecret(token)
  return token
}

function isPrivateMode(mode: number): boolean {
  if (process.platform === 'win32') return true
  return (mode & 0o077) === 0
}

/** 原子写入 0600 权限的外部 MCP 令牌文件。 */
async function writeTokenFile(file: string, token: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = uniqueAtomicTempPath(file)
  try {
    await writeFile(temp, `${token}\n`, { mode: 0o600 })
    if (process.platform !== 'win32') await chmod(temp, 0o600)
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 读取已存在的外部 MCP 令牌；若文件不存在、权限不安全或格式非法则返回 null。
 */
export async function readExternalMcpToken(userDataPath: string): Promise<string | null> {
  const file = path.join(userDataPath, EXTERNAL_TOKEN_FILE)
  let stat
  try {
    stat = await lstat(file)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size > MAX_TOKEN_BYTES || !isPrivateMode(stat.mode)) {
    return null
  }
  try {
    const token = (await readFile(file, 'utf8')).trim()
    if (!TOKEN_PATTERN.test(token)) return null
    addLogSecret(token)
    return token
  } catch {
    return null
  }
}

/** 读取或首次生成并持久化外部 MCP 令牌。 */
export async function loadOrCreateExternalMcpToken(userDataPath: string): Promise<string> {
  const existing = await readExternalMcpToken(userDataPath)
  if (existing) return existing
  return rotateExternalMcpToken(userDataPath)
}

/** 强制轮换外部 MCP 令牌并覆盖落盘。 */
export async function rotateExternalMcpToken(userDataPath: string): Promise<string> {
  const token = newExternalMcpToken()
  await writeTokenFile(path.join(userDataPath, EXTERNAL_TOKEN_FILE), token)
  return token
}
