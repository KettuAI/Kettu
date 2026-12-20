// Decodes child-process output streams without corrupting Windows ANSI/OEM code-page messages
// (such as `cmd.exe`'s CP936/GBK errors) while leaving valid UTF-8 output untouched.

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from './find-command'

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })
const UTF8_LOOSE = new TextDecoder('utf-8', { fatal: false })
const NEWLINE = 0x0a
/** Caps buffered unterminated bytes so a non-UTF-8 stream without newlines never grows unbounded. */
const MAX_PENDING_BYTES = 8 * 1024
const REG_TIMEOUT_MS = 1_500
const CODEPAGE_REG_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage'

/** Maps Windows ANSI/OEM code page numbers to WHATWG TextDecoder labels supported by Node/ICU. */
const CODE_PAGE_ENCODINGS: Readonly<Record<number, string>> = {
  65001: 'utf-8',
  936: 'gb18030',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  874: 'windows-874',
  866: 'ibm866',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
}

/** Returns the WHATWG `TextDecoder` encoding label for a Windows code page, or null if unsupported. */
export function codePageToEncoding(codePage: number): string | null {
  if (!Number.isInteger(codePage) || codePage <= 0) return null
  return CODE_PAGE_ENCODINGS[codePage] ?? null
}

/** Parses `reg.exe query HKLM\...\Nls\CodePage /v <ACP|OEMCP>` output into a code page number. */
export function parseWindowsCodePageRegOutput(output: string): number | null {
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s*(?:OEMCP|ACP)\s+REG_(?:SZ|DWORD)\s+(0x[0-9a-f]+|\d+)\s*$/i.exec(rawLine)
    if (!match?.[1]) continue
    const token = match[1]
    const parsed = /^0x/i.test(token)
      ? Number.parseInt(token.slice(2), 16)
      : Number.parseInt(token, 10)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return null
}

/** Infers the standard Windows single/multi-byte ANSI encoding from a BCP-47 / POSIX locale tag. */
export function localeToWindowsEncoding(locale: string): string {
  const cleaned = locale.trim().split('.')[0]?.replace(/_/g, '-').toLowerCase() ?? ''
  if (!cleaned) return 'windows-1252'
  if (
    cleaned.startsWith('zh-tw') ||
    cleaned.startsWith('zh-hk') ||
    cleaned.startsWith('zh-mo') ||
    cleaned.startsWith('zh-hant')
  ) {
    return 'big5'
  }
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'gb18030'
  if (cleaned === 'ja' || cleaned.startsWith('ja-')) return 'shift_jis'
  if (cleaned === 'ko' || cleaned.startsWith('ko-')) return 'euc-kr'
  if (
    cleaned === 'ru' ||
    cleaned.startsWith('ru-') ||
    cleaned === 'uk' ||
    cleaned.startsWith('uk-') ||
    cleaned === 'be' ||
    cleaned.startsWith('be-') ||
    cleaned === 'bg' ||
    cleaned.startsWith('bg-') ||
    cleaned === 'mk' ||
    cleaned.startsWith('mk-') ||
    cleaned.startsWith('sr-cyrl')
  ) {
    return 'windows-1251'
  }
  if (
    cleaned === 'pl' ||
    cleaned.startsWith('pl-') ||
    cleaned === 'cs' ||
    cleaned.startsWith('cs-') ||
    cleaned === 'sk' ||
    cleaned.startsWith('sk-') ||
    cleaned === 'hu' ||
    cleaned.startsWith('hu-') ||
    cleaned === 'ro' ||
    cleaned.startsWith('ro-') ||
    cleaned === 'hr' ||
    cleaned.startsWith('hr-') ||
    cleaned === 'sl' ||
    cleaned.startsWith('sl-') ||
    cleaned === 'bs' ||
    cleaned.startsWith('bs-') ||
    cleaned === 'sq' ||
    cleaned.startsWith('sq-')
  ) {
    return 'windows-1250'
  }
  if (cleaned === 'el' || cleaned.startsWith('el-')) return 'windows-1253'
  if (
    cleaned === 'tr' ||
    cleaned.startsWith('tr-') ||
    cleaned === 'az' ||
    cleaned.startsWith('az-')
  ) {
    return 'windows-1254'
  }
  if (
    cleaned === 'he' ||
    cleaned.startsWith('he-') ||
    cleaned === 'iw' ||
    cleaned.startsWith('iw-')
  ) {
    return 'windows-1255'
  }
  if (
    cleaned === 'ar' ||
    cleaned.startsWith('ar-') ||
    cleaned === 'fa' ||
    cleaned.startsWith('fa-') ||
    cleaned === 'ur' ||
    cleaned.startsWith('ur-')
  ) {
    return 'windows-1256'
  }
  if (
    cleaned === 'lt' ||
    cleaned.startsWith('lt-') ||
    cleaned === 'lv' ||
    cleaned.startsWith('lv-') ||
    cleaned === 'et' ||
    cleaned.startsWith('et-')
  ) {
    return 'windows-1257'
  }
  if (cleaned === 'vi' || cleaned.startsWith('vi-')) return 'windows-1258'
  if (cleaned === 'th' || cleaned.startsWith('th-')) return 'windows-874'
  return 'windows-1252'
}

export interface WindowsCodePageDeps {
  /** Overrides `process.platform` when testing code-page probing cross-platform. */
  hostPlatform?: Platform
  /** Queries `HKLM\...\Nls\CodePage` value (`OEMCP` or `ACP`) and returns raw `reg.exe` stdout. */
  queryRegistry?(valueName: 'OEMCP' | 'ACP'): string | null
  /** Locale override used when the Windows registry lookup is unavailable or maps to UTF-8. */
  locale?: string
  /** Optional process environment for `SystemRoot` and locale fallback. */
  env?: Env
}

let cachedWindowsEncoding: string | null = null

function queryWindowsRegistryCodePage(valueName: 'OEMCP' | 'ACP', env?: Env): string | null {
  const systemRoot =
    (env ? getEnv(env, 'SystemRoot', 'win32') : process.env.SystemRoot)?.trim() || 'C:\\Windows'
  const regExe = path.win32.join(systemRoot, 'System32', 'reg.exe')
  try {
    return execFileSync(regExe, ['query', CODEPAGE_REG_KEY, '/v', valueName], {
      encoding: 'utf8',
      timeout: REG_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

function runtimeLocale(env?: Env): string {
  const fromEnv = env?.LC_ALL?.trim() || env?.LC_CTYPE?.trim() || env?.LANG?.trim() || ''
  if (fromEnv) return fromEnv
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}

/**
 * Resolves the fallback single/multi-byte encoding used when Windows child output is not valid
 * UTF-8 (for example, `cmd.exe` writing CP936/GBK errors). Queries `HKLM\...\Nls\CodePage` once
 * per process on real Windows hosts (`OEMCP` first since console/cmd.exe uses OEMCP, then `ACP`),
 * and falls back to the runtime locale.
 */
export function detectWindowsFallbackEncoding(deps?: WindowsCodePageDeps): string {
  const useCache = deps === undefined
  if (useCache && cachedWindowsEncoding !== null) return cachedWindowsEncoding

  const hostPlatform = deps?.hostPlatform ?? (process.platform as Platform)
  let resolved: string | null = null

  if (hostPlatform === 'win32') {
    const query = deps?.queryRegistry ?? ((name) => queryWindowsRegistryCodePage(name, deps?.env))
    for (const valueName of ['OEMCP', 'ACP'] as const) {
      const raw = query(valueName)
      const cp = raw === null ? null : parseWindowsCodePageRegOutput(raw)
      const enc = cp === null ? null : codePageToEncoding(cp)
      if (enc && enc !== 'utf-8') {
        resolved = enc
        break
      }
    }
  }

  if (!resolved) {
    resolved = localeToWindowsEncoding(deps?.locale ?? runtimeLocale(deps?.env))
  }

  if (useCache) cachedWindowsEncoding = resolved
  return resolved
}

type Decoder = InstanceType<typeof TextDecoder>

const fallbackDecoders = new Map<string, Decoder>()

function decoderFor(encoding: string): Decoder {
  let decoder = fallbackDecoders.get(encoding)
  if (!decoder) {
    try {
      decoder = new TextDecoder(encoding, { fatal: false })
    } catch {
      decoder = UTF8_LOOSE
    }
    fallbackDecoders.set(encoding, decoder)
  }
  return decoder
}

export interface DecodeChildOutputOptions {
  platform: Platform
  /** Explicit non-UTF-8 fallback encoding (e.g. `'gb18030'`); probed automatically on Windows. */
  fallbackEncoding?: string
  /** Optional environment passed to the locale/registry fallback resolver. */
  env?: Env
}

function decodeSegment(bytes: Uint8Array, options: DecodeChildOutputOptions): string {
  if (bytes.length === 0) return ''
  try {
    return UTF8_FATAL.decode(bytes)
  } catch {
    // Not valid UTF-8; fall back below.
  }
  if (options.platform !== 'win32' && !options.fallbackEncoding) {
    return UTF8_LOOSE.decode(bytes)
  }
  const encoding =
    options.fallbackEncoding ??
    (options.env && process.platform !== 'win32'
      ? detectWindowsFallbackEncoding({ env: options.env })
      : detectWindowsFallbackEncoding())
  if (encoding === 'utf-8') return UTF8_LOOSE.decode(bytes)
  return decoderFor(encoding).decode(bytes)
}

/**
 * Decodes raw child-process bytes line by line so valid UTF-8 lines stay intact while non-UTF-8
 * Windows system/cmd.exe lines decode with the Windows ANSI/OEM code page instead of mojibake.
 */
export function decodeChildOutput(bytes: Uint8Array, options: DecodeChildOutputOptions): string {
  if (bytes.length === 0) return ''
  // Fast path: the whole buffer is valid UTF-8.
  try {
    return UTF8_FATAL.decode(bytes)
  } catch {
    // Fall through to per-line decoding so valid UTF-8 lines next to ANSI lines stay intact.
  }
  if (options.platform !== 'win32' && !options.fallbackEncoding) {
    return UTF8_LOOSE.decode(bytes)
  }
  let out = ''
  let start = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === NEWLINE) {
      out += decodeSegment(bytes.subarray(start, i + 1), options)
      start = i + 1
    }
  }
  if (start < bytes.length) {
    out += decodeSegment(bytes.subarray(start), options)
  }
  return out
}

/**
 * Incremental decoder for child-process `stderr` streams.
 *
 * Keeps multi-byte UTF-8 and Windows DBCS (GBK/Big5/Shift_JIS/EUC-KR) sequences intact across
 * arbitrary chunk boundaries while decoding complete valid UTF-8 chunks immediately.
 */
export class ChildOutputDecoder {
  private readonly utf8Stream: Decoder | null
  private pending: Buffer | null = null

  constructor(private readonly options: DecodeChildOutputOptions) {
    this.utf8Stream =
      options.platform !== 'win32' && !options.fallbackEncoding
        ? new TextDecoder('utf-8', { fatal: false })
        : null
  }

  push(chunk: Buffer | Uint8Array | string): string {
    if (typeof chunk === 'string') {
      const prior = this.flush()
      return prior + chunk
    }
    if (chunk.length === 0) return ''
    if (this.utf8Stream) {
      return this.utf8Stream.decode(chunk, { stream: true })
    }

    const buf =
      this.pending && this.pending.length > 0
        ? Buffer.concat([
            this.pending,
            Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          ])
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    this.pending = null

    let out = ''
    let start = 0
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === NEWLINE) {
        out += decodeSegment(buf.subarray(start, i + 1), this.options)
        start = i + 1
      }
    }

    const tail = buf.subarray(start)
    if (tail.length === 0) return out

    // Emit valid complete UTF-8 tails (including pure ASCII) immediately with zero buffering delay.
    try {
      out += UTF8_FATAL.decode(tail)
      return out
    } catch {
      // Incomplete UTF-8 sequence or non-UTF-8 ANSI bytes: wait for newline, next chunk, or flush().
    }

    if (tail.length >= MAX_PENDING_BYTES) {
      out += decodeSegment(tail, this.options)
      return out
    }

    this.pending = Buffer.from(tail)
    return out
  }

  flush(): string {
    if (this.utf8Stream) {
      return this.utf8Stream.decode()
    }
    if (!this.pending || this.pending.length === 0) return ''
    const remaining = this.pending
    this.pending = null
    return decodeSegment(remaining, this.options)
  }
}
