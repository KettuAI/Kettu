// Claude Code's settings file in an agent's folder: read as a JSON object and written back whole,
// so what a caller does not touch stays as the user left it.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { t } from './i18n'
import { notifyStorageWrite } from './storage'

let atomicWriteSeq = 0
const fileLocks = new Map<string, Promise<void>>()

function fileLockKey(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Generates a per-write unique temporary filename beside `file` so concurrent atomic writes
 * within the same process never overwrite or rename each other's staging file.
 */
export function uniqueAtomicTempPath(file: string, prefix = 'kettu'): string {
  return `${file}.${prefix}-${process.pid}-${++atomicWriteSeq}-${Date.now().toString(36)}.tmp`
}

/** Serializes read-modify-write sequences targeting the same file within this process. */
export async function withSettingsFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = fileLockKey(file)
  const previous = fileLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  fileLocks.set(key, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (fileLocks.get(key) === tail) fileLocks.delete(key)
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readSettings(file: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (normalized.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    // Rewriting a file Kettu cannot read would lose what the user wrote in it.
    throw new Error(t('agentConfig.invalidFile', { file, format: 'JSON' }))
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(t('agentConfig.notJsonObject', { file }))
  }
  return parsed as Record<string, unknown>
}

/** Writes the settings as JSON beside the file and renames it over. */
export async function writeSettings(
  file: string,
  settings: Record<string, unknown>,
): Promise<void> {
  await writeTextAtomic(file, `${JSON.stringify(settings, null, 2)}\n`)
}

/** Writes beside the file and renames it over, so a crash never leaves half a settings file. */
export async function writeTextAtomic(file: string, text: string): Promise<void> {
  const temp = uniqueAtomicTempPath(file)
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(temp, text, { mode: 0o600 })
    await rename(temp, file)
    notifyStorageWrite(file, true)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    notifyStorageWrite(file, false, error)
    throw error
  }
}
