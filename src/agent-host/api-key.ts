// An API key the user gives a vendor-specific agent (such as Codebuddy Code, DeepSeek Harness,
// or GLM Agent). Kettu hands the key directly to the harness and never keeps a separate copy.

import { t } from './i18n'
import { isObject, readSettings, writeSettings } from './settings-file'

/** What the user typed for a vendor-specific API key sign-in. */
export interface ApiKeyInput {
  key: string
  baseUrl?: string
  model?: string
}

// The variable Codebuddy Code reads its key from in its settings.json `env`.
const CODEBUDDY_KEYS = ['CODEBUDDY_API_KEY'] as const

const MAX_KEY_CHARS = 4096

/** Checks what was typed, ensuring the key is a single non-empty token. */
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

/** Sets Codebuddy Code's key in the settings file, keeping everything else in it. */
export async function writeCodebuddyKey(file: string, input: ApiKeyInput): Promise<void> {
  const settings = await readSettings(file)
  const env = isObject(settings.env) ? { ...settings.env } : {}
  env.CODEBUDDY_API_KEY = input.key
  await writeSettings(file, { ...settings, env })
}

/** Removes the variable `writeCodebuddyKey` sets, and `env` too once nothing else is in it. */
export async function clearCodebuddyKey(file: string): Promise<void> {
  await clearEnvKeys(file, CODEBUDDY_KEYS)
}

async function clearEnvKeys(file: string, names: readonly string[]): Promise<void> {
  const settings = await readSettings(file)
  if (!isObject(settings.env)) return
  const env = { ...settings.env }
  if (!names.some((name) => name in env)) return
  for (const name of names) delete env[name]
  const next = { ...settings }
  if (Object.keys(env).length > 0) next.env = env
  else delete next.env
  await writeSettings(file, next)
}
