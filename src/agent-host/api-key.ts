// 厂商专属智能体（Codebuddy Code、DeepSeek Harness、GLM Agent）的独立 API Key 写入辅助。
// Claude Code、Codex、OpenCode、Pi 统一由静态模型服务商库管理。

import { t } from './i18n'
import { isObject, readSettings, withSettingsFileLock, writeSettings } from './settings-file'

/** 厂商专属 API Key 表单输入。 */
export interface ApiKeyInput {
  key: string
  baseUrl?: string
  model?: string
}

// Codebuddy Code 从 settings.json 的 env 字段读取其密钥。
const CODEBUDDY_KEYS = ['CODEBUDDY_API_KEY'] as const

const MAX_KEY_CHARS = 4096

/** 校验密钥为非空、无空白的单个令牌。 */
export function checkApiKey(input: ApiKeyInput): ApiKeyInput {
  const key = input.key.trim()
  if (key.length === 0 || key.length > MAX_KEY_CHARS || /\s/.test(key)) {
    throw new Error(t('apiKey.oneWord'))
  }
  if (input.baseUrl?.trim() || input.model?.trim()) {
    throw new Error(t('apiKey.keyOnly'))
  }
  return { key }
}

/** 将 Codebuddy Code 的密钥写入其 settings.json，保留其它字段。 */
export async function writeCodebuddyKey(file: string, input: ApiKeyInput): Promise<void> {
  await withSettingsFileLock(file, async () => {
    const settings = await readSettings(file)
    const env = isObject(settings.env) ? { ...settings.env } : {}
    env.CODEBUDDY_API_KEY = input.key
    await writeSettings(file, { ...settings, env })
  })
}

/** 清理 writeCodebuddyKey 写入的变量；若 env 变空则一并移除 env 键。 */
export async function clearCodebuddyKey(file: string): Promise<void> {
  await clearEnvKeys(file, CODEBUDDY_KEYS)
}

async function clearEnvKeys(file: string, names: readonly string[]): Promise<void> {
  await withSettingsFileLock(file, async () => {
    const settings = await readSettings(file)
    if (!isObject(settings.env)) return
    const env = { ...settings.env }
    if (!names.some((name) => name in env)) return
    for (const name of names) delete env[name]
    const next = { ...settings }
    if (Object.keys(env).length > 0) next.env = env
    else delete next.env
    await writeSettings(file, next)
  })
}
