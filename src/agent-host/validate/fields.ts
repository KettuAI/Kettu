// Reading one field of a request: ids, texts, numbers, paths and flags, each checked or refused.

import { isHarnessId, type HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { isExternalAgent } from '@shared/agents'
import { isAgentId, type AgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isAbsolutePath } from '../paths'

export const ID_CHARS = 256

export const ACP_ID_CHARS = 1_024

export function harnessIdField(o: Record<string, unknown>, key: string): HarnessId {
  const value = o[key]
  if (!isHarnessId(value)) throw invalidParams(`${key} must be a valid harness id`)
  return value
}

export function agentIdField(o: Record<string, unknown>, key: string): AgentId {
  const value = o[key]
  if (!isAgentId(value) || isExternalAgent(value)) {
    throw invalidParams(`${key} must be a valid agent id`)
  }
  return value
}

// Windows extended-length paths go up to 32,767 characters.
export const PATH_CHARS = 32_767

export const TEXT_CHARS = 4_096

export const URL_CHARS = 2_048

export type Fields = Record<string, unknown>

export function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function fields(params: unknown): Fields {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw invalidParams('params must be an object')
  }
  return params as Fields
}

export function none(params: unknown): void {
  if (params === undefined || params === null) return
  if (Object.keys(fields(params)).length > 0) throw invalidParams('This method takes no params')
}

export function string(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length === 0) throw invalidParams(t('validate.empty', { key }))
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  return value
}

export function optionalString(o: Fields, key: string, max: number): string | undefined {
  return o[key] === undefined ? undefined : string(o, key, max)
}

const LANGUAGE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

export function languageTag(o: Fields): string {
  const value = string(o, 'language', 35)
  if (!LANGUAGE_TAG.test(value)) throw invalidParams('language must be a language tag')
  return value
}

export function optionalLanguageTag(o: Fields): string | undefined {
  return o.language === undefined ? undefined : languageTag(o)
}

/** The client's id of a message it sends, by which one sent again runs once. */
export function optionalRequestId(o: Fields): { requestId?: string } {
  if (o.requestId === undefined) return {}
  const requestId = string(o, 'requestId', ID_CHARS)
  if (!requestId.trim()) throw invalidParams('requestId must not be blank')
  return { requestId }
}

export function agentId(o: Fields, key = 'agentId'): AgentId {
  const value = string(o, key, ID_CHARS)
  // An external account is only ever reached through its own Bot.
  if (!isAgentId(value) || isExternalAgent(value)) {
    throw invalidParams(t('agent.unknown', { agent: value }))
  }
  return value
}

export function nonNegInt(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a non-negative integer`)
  }
  return value
}

export function nullableNumber(o: Fields, key: string): number | null {
  const value = o[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidParams(`${key} must be a number or null`)
  }
  return value
}

export function absolutePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (!isAbsolutePath(value, platform)) throw invalidParams(`${key} must be an absolute path`)
  return value
}

export function hostFsPath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.trim().length === 0) throw invalidParams(`${key} must be a non-empty path`)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return value
  if (!isAbsolutePath(value, platform))
    throw invalidParams(`${key} must be an absolute path or ~/...`)
  return value
}

export function hostFsPaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => hostFsPath(value as unknown as Fields, String(index), platform))
}

export function relativePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (isAbsolutePath(value, platform) || value.startsWith('/') || value.startsWith('\\')) {
    throw invalidParams(`${key} must be a relative path`)
  }
  return value
}

// The rows a file operation takes at once, as many as a selection in the tree may hold.
const FILE_OPERATION_PATHS = 10_000

export function relativePaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => relativePath(value as unknown as Fields, String(index), platform))
}

/** A folder of the project, relative to it; '' is the project's own. */
export function relativeFolder(o: Fields, key: string, platform: Platform): string {
  return o[key] === '' ? '' : relativePath(o, key, platform)
}

/** 校验 Bot 专属工作域的相对路径：禁止 NUL、绝对路径以及任何 `..` 穿越段。 */
export function botWorkspacePath(o: Fields, key: string, platform: Platform): string {
  const value = relativePath(o, key, platform)
  if (value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must stay inside Bot workspace`)
  }
  return value
}

/** 可选的 Bot 专属工作域相对路径（省略或空字符串表示工作域根目录）。 */
export function optionalBotWorkspacePath(
  o: Fields,
  key: string,
  platform: Platform,
): string | undefined {
  if (o[key] === undefined || o[key] === '') return undefined
  return botWorkspacePath(o, key, platform)
}

export function optionalNote(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(`${key} is longer than ${max} characters`)
  return value
}

export function count(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a whole number from 0`)
  }
  return value
}

export function position(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a position, a whole number from 0`)
  }
  return value
}

export function time(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a time in ms, a whole number from 0`)
  }
  return value
}

/** Validates an optional string field with a maximum length. */
export function boundedText(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length > max) {
    throw invalidParams(`${key} must be a string of at most ${max} characters`)
  }
  return value
}

export function sessionId(o: Fields): string {
  return string(o, 'sessionId', ID_CHARS)
}

export function optionalFlag(o: Fields, key: string): boolean | undefined {
  const value = o[key]
  if (value !== undefined && typeof value !== 'boolean')
    throw invalidParams(`${key} must be a boolean`)
  return value
}

export function flag(o: Fields, key: string): boolean {
  const value = optionalFlag(o, key)
  if (value === undefined) throw invalidParams(`${key} must be a boolean`)
  return value
}

/** A browser call's or a site question's id, which the side that made it gave. */
export function callId(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a whole number from 1`)
  }
  return value
}

export function version(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a version, a whole number from 1`)
  }
  return value
}

export function bytes(o: Fields, key: string, max: number, empty = false): ArrayBuffer {
  const value = o[key]
  if (!(value instanceof ArrayBuffer)) throw invalidParams(`${key} must be an ArrayBuffer`)
  if (value.byteLength === 0 && !empty) throw invalidParams(`${key} must not be empty`)
  if (value.byteLength > max) throw invalidParams(`${key} is larger than ${max} bytes`)
  return value
}
