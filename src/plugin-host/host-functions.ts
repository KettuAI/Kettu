// The host functions a plugin's script may call by name, answered in the plugin host itself. This
// object is the whole list: a name that is not an own key here goes to the agent host, which
// answers from a list of its own.

import { createHash, createHmac } from 'node:crypto'
import type { LogLevel } from '@shared/log/process-log'
import {
  PLUGIN_CRYPTO_MAX_BYTES,
  type PluginBase64DecodeResult,
  type PluginBase64EncodeResult,
  type PluginCryptoDigestResult,
} from '@shared/plugins'

export interface HostFunctionContext {
  pluginId: string
  log(level: LogLevel, text: string): void
}

export type HostFunction = (context: HostFunctionContext, args: unknown[]) => unknown

export type HostFunctions = Readonly<Record<string, HostFunction>>

const MAX_BASE64_CHARS = Math.ceil(PLUGIN_CRYPTO_MAX_BYTES / 3) * 4
const MAX_HEX_CHARS = PLUGIN_CRYPTO_MAX_BYTES * 2
const HEX_PATTERN = /^[0-9a-fA-F]*$/
const BASE64_STANDARD_CHARS = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64_URL_CHARS = /^[A-Za-z0-9_-]*={0,2}$/

function requireOptions(
  value: unknown,
  allowed: readonly string[],
  what: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what} must be an object`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`${what} has no option "${key.slice(0, 100)}"`)
    }
  }
  return record
}

function decodeBase64Strict(value: string, field: string): Buffer {
  if (value.length > MAX_BASE64_CHARS) {
    throw new Error(`${field} exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
  }
  if (value.length === 0) return Buffer.alloc(0)
  const standard = BASE64_STANDARD_CHARS.test(value)
  const urlSafe = !standard && BASE64_URL_CHARS.test(value)
  if (!standard && !urlSafe) {
    throw new Error(`${field} must be valid Base64`)
  }
  const padIndex = value.indexOf('=')
  if (padIndex >= 0 && value.length % 4 !== 0) {
    throw new Error(`${field} must be valid Base64`)
  }
  const unpaddedLen = padIndex >= 0 ? padIndex : value.length
  if (unpaddedLen % 4 === 1) {
    throw new Error(`${field} must be valid Base64`)
  }
  const normalized = urlSafe ? value.replace(/-/g, '+').replace(/_/g, '/') : value
  const padded =
    normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4))
  const buf = Buffer.from(padded, 'base64')
  if (buf.byteLength > PLUGIN_CRYPTO_MAX_BYTES) {
    throw new Error(`${field} exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
  }
  return buf
}

function decodeHexStrict(value: string, field: string): Buffer {
  if (value.length > MAX_HEX_CHARS) {
    throw new Error(`${field} exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
  }
  if (value.length % 2 !== 0 || !HEX_PATTERN.test(value)) {
    throw new Error(`${field} must be valid hexadecimal`)
  }
  return Buffer.from(value, 'hex')
}

function decodeEncodedString(
  value: unknown,
  encoding: unknown,
  allowedEncodings: readonly ('utf8' | 'base64' | 'hex')[],
  field: string,
  encodingField: string,
): Buffer {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a string`)
  }
  const resolved = encoding === undefined ? 'utf8' : encoding
  if (typeof resolved !== 'string' || !(allowedEncodings as readonly string[]).includes(resolved)) {
    throw new Error(`${encodingField} must be one of ${allowedEncodings.join(', ')}`)
  }
  if (resolved === 'utf8') {
    const byteLength = Buffer.byteLength(value, 'utf8')
    if (byteLength > PLUGIN_CRYPTO_MAX_BYTES) {
      throw new Error(`${field} exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
    }
    return Buffer.from(value, 'utf8')
  }
  if (resolved === 'base64') {
    return decodeBase64Strict(value, field)
  }
  return decodeHexStrict(value, field)
}

/** Zero-permission SHA-256 digest primitive (`crypto.sha256`). */
export function cryptoSha256(rawInput: unknown): PluginCryptoDigestResult {
  const input = requireOptions(rawInput, ['data', 'encoding'], 'crypto.sha256 input')
  const bytes = decodeEncodedString(
    input.data,
    input.encoding,
    ['utf8', 'base64'],
    'data',
    'encoding',
  )
  const digest = createHash('sha256').update(bytes).digest()
  return {
    hex: digest.toString('hex'),
    base64: digest.toString('base64'),
  }
}

/** Zero-permission HMAC-SHA256 primitive (`crypto.hmacSha256`). */
export function cryptoHmacSha256(rawInput: unknown): PluginCryptoDigestResult {
  const input = requireOptions(
    rawInput,
    ['key', 'keyEncoding', 'data', 'dataEncoding'],
    'crypto.hmacSha256 input',
  )
  const key = decodeEncodedString(
    input.key,
    input.keyEncoding,
    ['utf8', 'base64', 'hex'],
    'key',
    'keyEncoding',
  )
  const data = decodeEncodedString(
    input.data,
    input.dataEncoding,
    ['utf8', 'base64'],
    'data',
    'dataEncoding',
  )
  const digest = createHmac('sha256', key).update(data).digest()
  return {
    hex: digest.toString('hex'),
    base64: digest.toString('base64'),
  }
}

/** Zero-permission Base64 encoding primitive (`encoding.base64Encode`). */
export function encodingBase64Encode(rawInput: unknown): PluginBase64EncodeResult {
  const input = requireOptions(
    rawInput,
    ['data', 'bytes', 'urlSafe'],
    'encoding.base64Encode input',
  )
  if (input.urlSafe !== undefined && typeof input.urlSafe !== 'boolean') {
    throw new Error('urlSafe must be a boolean')
  }
  const hasData = input.data !== undefined
  const hasBytes = input.bytes !== undefined
  if (hasData === hasBytes) {
    throw new Error('Provide exactly one of data (string) or bytes (number[])')
  }
  let buf: Buffer
  if (hasData) {
    if (typeof input.data !== 'string') {
      throw new Error('data must be a string')
    }
    const byteLength = Buffer.byteLength(input.data, 'utf8')
    if (byteLength > PLUGIN_CRYPTO_MAX_BYTES) {
      throw new Error(`data exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
    }
    buf = Buffer.from(input.data, 'utf8')
  } else {
    if (!Array.isArray(input.bytes)) {
      throw new Error('bytes must be an array of integers from 0 to 255')
    }
    if (input.bytes.length > PLUGIN_CRYPTO_MAX_BYTES) {
      throw new Error(`bytes exceeds the ${PLUGIN_CRYPTO_MAX_BYTES}-byte limit`)
    }
    const arr = new Uint8Array(input.bytes.length)
    for (let i = 0; i < input.bytes.length; i++) {
      const value = input.bytes[i]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 255) {
        throw new Error(`bytes[${i}] must be an integer from 0 to 255`)
      }
      arr[i] = value
    }
    buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
  }
  return {
    base64: buf.toString(input.urlSafe ? 'base64url' : 'base64'),
    byteLength: buf.byteLength,
  }
}

/** Zero-permission Base64 decoding primitive (`encoding.base64Decode`). */
export function encodingBase64Decode(rawInput: unknown): PluginBase64DecodeResult {
  const input = requireOptions(rawInput, ['data', 'output'], 'encoding.base64Decode input')
  if (typeof input.data !== 'string') {
    throw new Error('data must be a string')
  }
  const output = input.output === undefined ? 'utf8' : input.output
  if (output !== 'utf8' && output !== 'bytes') {
    throw new Error('output must be "utf8" or "bytes"')
  }
  const buf = decodeBase64Strict(input.data, 'data')
  if (output === 'bytes') {
    return {
      bytes: Array.from(buf),
      byteLength: buf.byteLength,
    }
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    throw new Error('Decoded bytes are not valid UTF-8; pass output: "bytes" for binary data')
  }
  return {
    text,
    byteLength: buf.byteLength,
  }
}

export const HOST_FUNCTIONS: HostFunctions = Object.freeze({
  'crypto.sha256': (_, [input]) => cryptoSha256(input),
  'crypto.hmacSha256': (_, [input]) => cryptoHmacSha256(input),
  'encoding.base64Encode': (_, [input]) => encodingBase64Encode(input),
  'encoding.base64Decode': (_, [input]) => encodingBase64Decode(input),
})
