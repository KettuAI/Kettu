// 静态识别桌面 GUI 应用可执行文件（例如 Windows PE GUI 子系统程序 `Antigravity.exe`、macOS
// 桌面 `.app/Contents/MacOS/*` 主程序，或 Linux Electron/GTK/Qt/WebKitGTK/`.desktop` 桌面应用），
// 全程不启动目标进程，防止 Kettu 在探测版本或运行 CLI harness 时误拉起桌面 IDE/应用窗口；同时放行
// 显式声明为纯后台无界面的 macOS CLI `.app` 包（例如 Claude Code 2.1.339+ 打包的 `claude.app`）、
// Linux 下 `NoDisplay=true` / `Hidden=true` 的非菜单 `.desktop` 条目（例如 Claude Code 自动注册的
// `claude-code-url-handler.desktop`）以及显式以 `ELECTRON_RUN_AS_NODE` 运行的 Linux CLI 包装脚本。

import { execFile } from 'node:child_process'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Platform } from '@shared/platform'

const execFileAsync = promisify(execFile)

const DOS_MAGIC = 0x5a4d // 'MZ'
const PE_SIGNATURE = 0x00004550 // 'PE\0\0'
const PE32_MAGIC = 0x010b
const PE32_PLUS_MAGIC = 0x020b
const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2

const DOS_HEADER_BYTES = 64
const PE_OFFSET_FIELD = 0x3c
const PE_HEADER_BYTES = 96
const MIN_OPTIONAL_HEADER_SIZE = 70
const MAX_PE_OFFSET = 16 * 1024 * 1024

// 贪婪前缀确保嵌套 `.app`（如 `Foo.app/Contents/Frameworks/Foo Helper.app/Contents/MacOS/...`）
// 精确匹配到最内层 `.app` 包根目录。
const MAC_APP_BUNDLE_BINARY = /^(.*\/)?([^/]+\.app)\/Contents\/MacOS\//i

const MAX_PLIST_BYTES = 256 * 1024
const BPLIST_MAGIC = Buffer.from('bplist', 'ascii')
const PLUTIL_TIMEOUT_MS = 2_000

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
const ELF_CLASS_32 = 1
const ELF_CLASS_64 = 2
const ELF_DATA_LSB = 1
const ELF_DATA_MSB = 2
const SHT_STRTAB = 3
const SHT_DYNAMIC = 6
const DT_NULL = 0n
const DT_NEEDED = 1n
const MAX_ELF_SECTIONS = 4_096
const MAX_ELF_DYNAMIC_BYTES = 256 * 1024
const MAX_ELF_DYNSTR_BYTES = 2 * 1024 * 1024

const MAX_WRAPPER_SCRIPT_BYTES = 8 * 1024
const MAX_DESKTOP_ENTRY_BYTES = 64 * 1024
const MAX_WRAPPER_DEPTH = 2

// 明确归属 Linux 桌面 GUI 工具包或桌面运行时的 ELF DT_NEEDED 共享库名；刻意排除
// libX11 / libdbus / libsecret 等纯命令行工具也可能间接依赖的基础系统库，避免误杀合法 CLI。
const LINUX_GUI_SHARED_LIB_RE =
  /^(?:libgtk-(?:x11-)?\d|libgdk-\d|libQt[56](?:Widgets|Quick|WebEngine)|libwebkit2?gtk-|libcef\.so|libelectron\.so|libflutter_linux_gtk\.so|libwx_gtk)/i

// Electron 应用根目录下高度独有的资源包路径（相对二进制所在目录）。
const LINUX_ELECTRON_ASAR_FILES = [
  'resources/app.asar',
  'resources/default_app.asar',
  'resources/electron.asar',
] as const

// Chromium / Electron 桌面运行时专属的 PAK 资源文件。
const LINUX_CHROMIUM_PAK_FILES = ['chrome_100_percent.pak', 'resources.pak'] as const

// Electron / Chromium 桌面运行时常见的同级伴生文件。
const LINUX_ELECTRON_RUNTIME_MARKERS = [
  'chrome-sandbox',
  'chrome_crashpad_handler',
  'icudtl.dat',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'libffmpeg.so',
  'libvk_swiftshader.so',
  'libelectron.so',
] as const

// 系统级应用目录前缀，用于限定 `.desktop` 裸命令名匹配范围，防止误杀 `~/.local/bin/*` 个人 CLI。
const LINUX_SYSTEM_APP_PREFIXES = [
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/',
  '/usr/lib/',
  '/usr/share/',
  '/snap/',
  '/var/lib/flatpak/',
] as const

const POSIX_SHELL_RE = /(?:^|[/\s])(?:sh|bash|dash|zsh|ash|ksh)(?:\s|$)/i
const NON_DESKTOP_SCRIPT_EXT_RE = /\.(?:cjs|mjs|js|ts|py|rb|pl)$/i

/** 解析后的 Linux `.desktop`（`[Desktop Entry]`）关键字段。 */
export interface LinuxDesktopEntry {
  type: string | null
  terminal: boolean
  noDisplay: boolean
  hidden: boolean
  execProgram: string | null
  tryExec: string | null
  workDir: string | null
  electronRunAsNode: boolean
}

/** Linux 静态桌面二进制检测的可选参数（主要供单元测试注入隔离的 `.desktop` 目录）。 */
export interface LinuxDesktopCheckOptions {
  desktopEntryDirs?: readonly string[]
  env?: Record<string, string | undefined>
}

// Top-level Info.plist keys indicating a macOS `.app` bundle has a desktop GUI, menu-bar entry,
// scene manifest, or desktop icon.
const MAC_GUI_PRESENCE_KEYS = [
  'NSPrincipalClass',
  'NSMainNibFile',
  'NSMainStoryboardFile',
  'CFBundleIconFile',
  'CFBundleIconName',
  'CFBundleIcons',
  'UIApplicationSceneManifest',
] as const

// Additional desktop-app Info.plist keys (document/URL handlers, Retina UI) that disqualify a
// bundle without `LSBackgroundOnly` from being treated as a headless CLI wrapper.
const MAC_DESKTOP_APP_EXTRA_KEYS = [
  'CFBundleDocumentTypes',
  'CFBundleURLTypes',
  'NSHighResolutionCapable',
] as const

// Known headless macOS CLI `.app` bundle identifiers whose Info.plist intentionally omits
// `LSBackgroundOnly` (for example OpenAI's provisioned `CodexCLI.app`, packaged as a minimal
// `.app` bundle for `keychain-access-groups` and notarization).
const KNOWN_HEADLESS_CLI_MAC_BUNDLE_IDS = new Set(['com.openai.codex.cli'])

type PlistValue =
  { kind: 'boolean'; value: boolean } | { kind: 'string'; value: string } | { kind: 'other' }

/**
 * 提取路径所属的最内层 macOS `.app` 包根目录（仅限 `Contents/MacOS/` 下的路径）；
 * 不匹配时返回 null（例如常规 CLI 或 `Contents/Resources/` 下的辅助工具）。
 */
export function macAppBundleRoot(file: string): string | null {
  const match = MAC_APP_BUNDLE_BINARY.exec(file)
  return match ? `${match[1] ?? ''}${match[2]}` : null
}

/**
 * 判断路径是否位于 macOS `.app` 包的 `Contents/MacOS/` 目录下。
 * `Contents/Resources/` 下的 CLI 辅助工具不会被匹配。
 */
export function isMacAppBundleExecutable(file: string): boolean {
  return macAppBundleRoot(file) !== null
}

/**
 * Whether `bundleRoot` is a `.app` bundle nested directly under an enclosing `.app` bundle's
 * `Contents/Resources/` tree (such as
 * `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app`), with no intermediate
 * `.app` bundle in between.
 */
export function isNestedResourcesMacAppBundle(bundleRoot: string): boolean {
  const normalized = path.posix.normalize(bundleRoot).replace(/\/+$/, '')
  const match = /^(.*\/)?([^/]+\.app)\/Contents\/Resources\/(.+\.app)$/i.exec(normalized)
  if (!match) return false
  const relativeInner = match[3]!
  const segments = relativeInner.split('/')
  const innerBundle = segments.at(-1) ?? ''
  if (innerBundle.length <= 4) return false
  return segments
    .slice(0, -1)
    .every((seg) => seg.length > 0 && seg !== '..' && !seg.toLowerCase().endsWith('.app'))
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

/**
 * 静态解析标准 XML `Info.plist` 的顶层 `<dict>` 键值对（跳过嵌套子容器和 XML 注释）。
 * 非 XML plist 或标签结构畸形时返回 null，由调用方按保守策略（fail-closed）处理。
 */
export function parsePlistTopLevelDict(xml: string): Map<string, PlistValue> | null {
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '')
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:_-]*)(?:\s[^>]*|\/)?>/g
  const entries = new Map<string, PlistValue>()
  const containerStack: Array<'dict' | 'array'> = []

  let seenPlist = false
  let inRootDict = false
  let pendingKey: string | null = null
  let captureTextTag: { tag: 'key' | 'string' | 'integer'; start: number } | null = null
  let openBoolTag: 'true' | 'false' | null = null
  let skipScalarTag: 'real' | 'data' | 'date' | null = null

  for (const match of cleaned.matchAll(tagRe)) {
    const isClosing = match[1] === '/'
    const tag = match[2] ?? ''
    const hasTrailingSlash = /\/\s*>$/.test(match[0])
    if (isClosing && hasTrailingSlash) return null
    const isSelfClosing = !isClosing && hasTrailingSlash
    const tagStart = match.index ?? 0
    const tagEnd = tagStart + match[0].length

    if (!seenPlist) {
      if (!isClosing && tag === 'plist') seenPlist = true
      continue
    }

    if (!inRootDict) {
      if (isClosing) return null
      if (tag === 'dict') {
        if (isSelfClosing) return entries
        inRootDict = true
        containerStack.push('dict')
        continue
      }
      return null
    }

    // 正在读取顶层标量文本内容时，仅允许对应的闭合标签。
    if (captureTextTag) {
      if (!isClosing || isSelfClosing || tag !== captureTextTag.tag) return null
      const rawText = cleaned.slice(captureTextTag.start, tagStart)
      const text = decodeXmlEntities(rawText)
      if (captureTextTag.tag === 'key') {
        pendingKey = text.trim()
      } else {
        if (pendingKey === null) return null
        entries.set(pendingKey, { kind: 'string', value: text })
        pendingKey = null
      }
      captureTextTag = null
      continue
    }

    if (openBoolTag) {
      if (!isClosing || isSelfClosing || tag !== openBoolTag) return null
      if (pendingKey === null) return null
      entries.set(pendingKey, { kind: 'boolean', value: openBoolTag === 'true' })
      pendingKey = null
      openBoolTag = null
      continue
    }

    if (skipScalarTag) {
      if (!isClosing || isSelfClosing || tag !== skipScalarTag) return null
      skipScalarTag = null
      continue
    }

    // 嵌套在子 `<dict>` / `<array>` 内部时仅维护容器栈深度，不污染顶层键。
    if (containerStack.length > 1) {
      if (tag === 'dict' || tag === 'array') {
        if (isSelfClosing) continue
        if (isClosing) {
          if (containerStack.pop() !== tag) return null
        } else {
          containerStack.push(tag)
        }
      }
      continue
    }

    // 顶层 `<dict>` 闭合。
    if (isClosing) {
      if (isSelfClosing || tag !== 'dict' || pendingKey !== null) return null
      containerStack.pop()
      return entries
    }

    if (tag === 'key') {
      if (isSelfClosing || pendingKey !== null) return null
      captureTextTag = { tag: 'key', start: tagEnd }
      continue
    }

    if (pendingKey === null) return null

    if (tag === 'true' || tag === 'false') {
      if (isSelfClosing) {
        entries.set(pendingKey, { kind: 'boolean', value: tag === 'true' })
        pendingKey = null
      } else {
        openBoolTag = tag
      }
      continue
    }

    if (tag === 'string' || tag === 'integer') {
      if (isSelfClosing) {
        entries.set(pendingKey, { kind: 'string', value: '' })
        pendingKey = null
      } else {
        captureTextTag = { tag, start: tagEnd }
      }
      continue
    }

    if (tag === 'dict' || tag === 'array') {
      entries.set(pendingKey, { kind: 'other' })
      pendingKey = null
      if (!isSelfClosing) containerStack.push(tag)
      continue
    }

    if (tag === 'real' || tag === 'data' || tag === 'date') {
      entries.set(pendingKey, { kind: 'other' })
      pendingKey = null
      if (!isSelfClosing) skipScalarTag = tag
      continue
    }

    return null
  }

  return null
}

function isPlistTruthy(entry: PlistValue | undefined): boolean {
  if (!entry) return false
  if (entry.kind === 'boolean') return entry.value
  if (entry.kind === 'string') {
    const normalized = entry.value.trim().toLowerCase()
    return normalized === '1' || normalized === 'true' || normalized === 'yes'
  }
  return false
}

function hasNonEmptyPlistValue(entry: PlistValue | undefined): boolean {
  if (!entry) return false
  if (entry.kind === 'string') return entry.value.trim().length > 0
  if (entry.kind === 'boolean') return entry.value
  return true
}

function nonEmptyPlistString(entry: PlistValue | undefined): string | null {
  if (!entry || entry.kind !== 'string') return null
  const trimmed = entry.value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function hasMacGuiPresenceKeys(entries: ReadonlyMap<string, PlistValue>): boolean {
  for (const key of MAC_GUI_PRESENCE_KEYS) {
    if (hasNonEmptyPlistValue(entries.get(key))) return true
  }
  return false
}

function hasMacDesktopAppExtraKeys(entries: ReadonlyMap<string, PlistValue>): boolean {
  for (const key of MAC_DESKTOP_APP_EXTRA_KEYS) {
    if (hasNonEmptyPlistValue(entries.get(key))) return true
  }
  return false
}

function isBackgroundOnlyMacPlistEntries(entries: ReadonlyMap<string, PlistValue>): boolean {
  if (!isPlistTruthy(entries.get('LSBackgroundOnly'))) return false
  if (isPlistTruthy(entries.get('LSUIElement'))) return false
  return !hasMacGuiPresenceKeys(entries)
}

function isHeadlessCliMacPlistEntries(entries: ReadonlyMap<string, PlistValue>): boolean {
  if (!nonEmptyPlistString(entries.get('CFBundleExecutable'))) return false
  if (isPlistTruthy(entries.get('LSUIElement'))) return false
  if (hasMacGuiPresenceKeys(entries)) return false
  if (hasMacDesktopAppExtraKeys(entries)) return false
  return true
}

/**
 * Whether an XML `Info.plist` declares a faceless background-only macOS `.app` bundle.
 * Returns true only when `LSBackgroundOnly` is truthy and no GUI, icon, or `LSUIElement`
 * markers are present; missing, malformed, or GUI-bearing plists fail closed (false).
 */
export function isBackgroundOnlyMacPlist(xml: string): boolean {
  const entries = parsePlistTopLevelDict(xml)
  return entries !== null && isBackgroundOnlyMacPlistEntries(entries)
}

/**
 * Whether `bundleRoot` with the given XML `Info.plist` is a genuine headless CLI `.app` bundle
 * rather than a desktop GUI app or UI helper:
 * 1. Explicit `LSBackgroundOnly` bundle without GUI markers (e.g. Claude Code `claude.app`).
 * 2. Minimal headless bundle (`CFBundleExecutable` set, no `LSUIElement` or GUI/document/URL/
 *    Retina markers) nested directly under an enclosing `.app`'s `Contents/Resources/` tree
 *    (e.g. `ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app`) or matching a known headless
 *    CLI bundle identifier (`com.openai.codex.cli`).
 */
export function isHeadlessCliMacBundlePlist(xml: string, bundleRoot: string): boolean {
  const entries = parsePlistTopLevelDict(xml)
  if (!entries) return false
  if (isBackgroundOnlyMacPlistEntries(entries)) return true
  if (!isHeadlessCliMacPlistEntries(entries)) return false
  if (isNestedResourcesMacAppBundle(bundleRoot)) return true
  const bundleId = nonEmptyPlistString(entries.get('CFBundleIdentifier'))?.toLowerCase()
  return bundleId !== undefined && KNOWN_HEADLESS_CLI_MAC_BUNDLE_IDS.has(bundleId)
}

/**
 * 读取 `.app/Contents/Info.plist` 的 XML 文本；对罕见的二进制 plist（`bplist`）仅在 macOS 本机
 * 调用 `/usr/bin/plutil` 只读转换，绝不执行目标二进制。读取或转换失败时返回 null。
 */
async function readBundleInfoPlistXml(bundleRoot: string): Promise<string | null> {
  const plistPath = `${bundleRoot}/Contents/Info.plist`
  let handle
  try {
    handle = await open(plistPath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0 || info.size > MAX_PLIST_BYTES) return null
    const data = await handle.readFile()
    if (data.length === 0 || data.length > MAX_PLIST_BYTES) return null
    if (
      data.length >= BPLIST_MAGIC.length &&
      data.subarray(0, BPLIST_MAGIC.length).equals(BPLIST_MAGIC)
    ) {
      if (process.platform !== 'darwin') return null
      const { stdout } = await execFileAsync(
        '/usr/bin/plutil',
        ['-convert', 'xml1', '-o', '-', '--', plistPath],
        { timeout: PLUTIL_TIMEOUT_MS, maxBuffer: MAX_PLIST_BYTES },
      )
      return stdout
    }
    return data.toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Whether a path under a macOS `.app/Contents/MacOS/` directory is a desktop GUI app binary.
 * Allows genuine headless CLI `.app` bundles (explicit `LSBackgroundOnly` bundles or minimal
 * headless CLI bundles under `Contents/Resources/` / known CLI bundle IDs) and fails closed on
 * missing, unreadable, or GUI-bearing bundles.
 */
async function isMacDesktopBundleExecutable(file: string): Promise<boolean> {
  const bundleRoot = macAppBundleRoot(file)
  if (!bundleRoot) return false
  const plistXml = await readBundleInfoPlistXml(bundleRoot)
  if (plistXml === null) return true
  if (isHeadlessCliMacBundlePlist(plistXml, bundleRoot)) return false
  const realBundleRoot = await realpath(bundleRoot).catch(() => null)
  if (
    realBundleRoot !== null &&
    realBundleRoot !== bundleRoot &&
    isHeadlessCliMacBundlePlist(plistXml, realBundleRoot)
  ) {
    return false
  }
  return true
}

/**
 * 读取 Windows `.exe` 的 PE OptionalHeader，仅当其明确声明为 Windows GUI 子系统
 * (`IMAGE_SUBSYSTEM_WINDOWS_GUI = 2`) 时返回 true；非 PE 文件、控制台程序（CUI = 3）及
 * 不可读文件均返回 false。
 */
export async function isWindowsGuiExecutable(file: string): Promise<boolean> {
  if (path.win32.extname(file).toLowerCase() !== '.exe') return false
  let handle
  try {
    handle = await open(file, 'r')
    const dos = Buffer.alloc(DOS_HEADER_BYTES)
    const dosRead = await handle.read(dos, 0, DOS_HEADER_BYTES, 0)
    if (dosRead.bytesRead < DOS_HEADER_BYTES) return false
    if (dos.readUInt16LE(0) !== DOS_MAGIC) return false
    const peOffset = dos.readUInt32LE(PE_OFFSET_FIELD)
    if (peOffset < DOS_HEADER_BYTES || peOffset > MAX_PE_OFFSET) return false

    const pe = Buffer.alloc(PE_HEADER_BYTES)
    const peRead = await handle.read(pe, 0, PE_HEADER_BYTES, peOffset)
    if (peRead.bytesRead < 94) return false
    if (pe.readUInt32LE(0) !== PE_SIGNATURE) return false
    // COFF FileHeader（20 字节）始于 peOffset + 4，SizeOfOptionalHeader 位于偏移 20。
    if (pe.readUInt16LE(20) < MIN_OPTIONAL_HEADER_SIZE) return false
    // OptionalHeader 始于 peOffset + 24，在 PE32 (0x10b) 与 PE32+ (0x20b) 中 Subsystem 均位于偏移 92。
    const magic = pe.readUInt16LE(24)
    if (magic !== PE32_MAGIC && magic !== PE32_PLUS_MAGIC) return false
    return pe.readUInt16LE(92) === IMAGE_SUBSYSTEM_WINDOWS_GUI
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** 读取二进制整数（兼容小端/大端），确保偏移合法且不越界。 */
function readUInt16(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset)
}

function readUInt32(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset)
}

function readInt32(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readInt32LE(offset) : buf.readInt32BE(offset)
}

function readBigUInt64(buf: Buffer, offset: number, littleEndian: boolean): bigint {
  return littleEndian ? buf.readBigUInt64LE(offset) : buf.readBigUInt64BE(offset)
}

function readBigInt64(buf: Buffer, offset: number, littleEndian: boolean): bigint {
  return littleEndian ? buf.readBigInt64LE(offset) : buf.readBigInt64BE(offset)
}

function safeBigIntOffset(value: bigint, fileSize: number): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const num = Number(value)
  return num <= fileSize ? num : null
}

/**
 * 纯静态解析 Linux ELF32 / ELF64 文件的 `DT_NEEDED` 动态链接库名称列表（绝不执行目标二进制）。
 * 非 ELF 文件返回 null；静态链接、无节头表或结构异常的 ELF 文件安全返回空数组。
 */
export async function readElfNeededLibraries(file: string): Promise<string[] | null> {
  let handle
  try {
    handle = await open(file, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size < 52) return null

    const header = Buffer.alloc(64)
    const { bytesRead } = await handle.read(header, 0, Math.min(64, info.size), 0)
    if (bytesRead < 52 || !header.subarray(0, 4).equals(ELF_MAGIC)) return null

    const elfClass = header[4]
    const elfData = header[5]
    if (
      (elfClass !== ELF_CLASS_32 && elfClass !== ELF_CLASS_64) ||
      (elfData !== ELF_DATA_LSB && elfData !== ELF_DATA_MSB)
    ) {
      return []
    }
    const is64 = elfClass === ELF_CLASS_64
    if (is64 && bytesRead < 64) return []
    const le = elfData === ELF_DATA_LSB

    const shoff = is64
      ? safeBigIntOffset(readBigUInt64(header, 40, le), info.size)
      : readUInt32(header, 32, le)
    const shentsize = is64 ? readUInt16(header, 58, le) : readUInt16(header, 46, le)
    const shnum = is64 ? readUInt16(header, 60, le) : readUInt16(header, 48, le)
    const minEntrySize = is64 ? 64 : 40
    if (
      shoff === null ||
      shoff === 0 ||
      shnum === 0 ||
      shnum > MAX_ELF_SECTIONS ||
      shentsize < minEntrySize ||
      shentsize > 1024
    ) {
      return []
    }
    const shTableBytes = shnum * shentsize
    if (shoff + shTableBytes > info.size) return []

    const shTable = Buffer.alloc(shTableBytes)
    const shRead = await handle.read(shTable, 0, shTableBytes, shoff)
    if (shRead.bytesRead < shTableBytes) return []

    const readSection = (
      index: number,
    ): { type: number; offset: number; size: number; link: number; entsize: number } | null => {
      if (index < 0 || index >= shnum) return null
      const base = index * shentsize
      const type = readUInt32(shTable, base + 4, le)
      const offset = is64
        ? safeBigIntOffset(readBigUInt64(shTable, base + 24, le), info.size)
        : readUInt32(shTable, base + 16, le)
      const size = is64
        ? safeBigIntOffset(readBigUInt64(shTable, base + 32, le), info.size)
        : readUInt32(shTable, base + 20, le)
      const link = readUInt32(shTable, base + (is64 ? 40 : 24), le)
      const entsize = is64
        ? (safeBigIntOffset(readBigUInt64(shTable, base + 56, le), info.size) ?? 0)
        : readUInt32(shTable, base + 36, le)
      if (offset === null || size === null || offset + size > info.size) return null
      return { type, offset, size, link, entsize }
    }

    const needed: string[] = []
    for (let i = 0; i < shnum; i++) {
      const dynSec = readSection(i)
      if (!dynSec || dynSec.type !== SHT_DYNAMIC) continue
      if (dynSec.size === 0 || dynSec.size > MAX_ELF_DYNAMIC_BYTES) continue
      const strSec = readSection(dynSec.link)
      if (!strSec || strSec.type !== SHT_STRTAB) continue
      if (strSec.size === 0 || strSec.size > MAX_ELF_DYNSTR_BYTES) continue

      const dynBuf = Buffer.alloc(dynSec.size)
      const dynRead = await handle.read(dynBuf, 0, dynSec.size, dynSec.offset)
      if (dynRead.bytesRead < dynSec.size) continue

      const strBuf = Buffer.alloc(strSec.size)
      const strRead = await handle.read(strBuf, 0, strSec.size, strSec.offset)
      if (strRead.bytesRead < strSec.size) continue

      const entrySize = dynSec.entsize >= (is64 ? 16 : 8) ? dynSec.entsize : is64 ? 16 : 8
      for (let off = 0; off + (is64 ? 16 : 8) <= dynBuf.length; off += entrySize) {
        const tag = is64 ? readBigInt64(dynBuf, off, le) : BigInt(readInt32(dynBuf, off, le))
        if (tag === DT_NULL) break
        if (tag !== DT_NEEDED) continue
        const strOff = is64
          ? safeBigIntOffset(readBigUInt64(dynBuf, off + 8, le), strBuf.length)
          : readUInt32(dynBuf, off + 4, le)
        if (strOff === null || strOff >= strBuf.length) continue
        const nul = strBuf.indexOf(0, strOff)
        const end = nul === -1 ? strBuf.length : nul
        if (end > strOff) {
          needed.push(strBuf.subarray(strOff, end).toString('utf8'))
        }
      }
    }
    return needed
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * 检查二进制所在目录是否具备 Electron / Chromium Linux 桌面应用的相邻静态文件特征
 * （如 `resources/app.asar`、未打包 `resources/app/package.json` 搭配 Chromium 运行库，或
 * Chromium PAK 与运行库伴生文件）。
 */
async function hasAdjacentLinuxElectronLayout(dir: string): Promise<boolean> {
  for (const rel of LINUX_ELECTRON_ASAR_FILES) {
    if (await isRegularFile(path.posix.join(dir, rel))) return true
  }

  let hasPak = false
  for (const rel of LINUX_CHROMIUM_PAK_FILES) {
    if (await isRegularFile(path.posix.join(dir, rel))) {
      hasPak = true
      break
    }
  }

  const hasUnpackedApp = !hasPak
    ? await isRegularFile(path.posix.join(dir, 'resources', 'app', 'package.json'))
    : false
  if (!hasPak && !hasUnpackedApp) return false

  for (const rel of LINUX_ELECTRON_RUNTIME_MARKERS) {
    if (await isRegularFile(path.posix.join(dir, rel))) return true
  }
  return false
}

/** 按 FreeDesktop Exec 规则拆分命令行参数（支持单/双引号及反斜杠转义）。 */
function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let inToken = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (escaped) {
      current += ch
      escaped = false
      inToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      inToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) tokens.push(current)
  return tokens
}

function isEnvTruthy(value: string): boolean {
  const normalized = value
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .toLowerCase()
  return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'no'
}

/** 从带可选 `env KEY=VAL` 前导的命令 token 列表中提取实际执行程序与是否设置 ELECTRON_RUN_AS_NODE。 */
function extractProgramFromTokens(tokens: readonly string[]): {
  program: string | null
  args: string[]
  electronRunAsNode: boolean
} {
  let idx = 0
  let electronRunAsNode = false

  while (idx < tokens.length) {
    const token = tokens[idx]!
    if (token === 'env' || token === '/usr/bin/env' || token === '/bin/env') {
      idx++
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flag = tokens[idx]!
        idx++
        if (
          (flag === '-u' || flag === '--unset' || flag === '-C' || flag === '--chdir') &&
          idx < tokens.length
        ) {
          idx++
        }
      }
      continue
    }
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token)
    if (assign) {
      if (assign[1] === 'ELECTRON_RUN_AS_NODE' && isEnvTruthy(assign[2]!)) {
        electronRunAsNode = true
      }
      idx++
      continue
    }
    return { program: token, args: tokens.slice(idx + 1), electronRunAsNode }
  }
  return { program: null, args: [], electronRunAsNode }
}

/** 静态解析 FreeDesktop `.desktop` 文件的 `[Desktop Entry]` 节。 */
export function parseDesktopEntry(text: string): LinuxDesktopEntry | null {
  let inDesktopEntry = false
  let seenDesktopEntry = false
  let type: string | null = null
  let terminal = false
  let noDisplay = false
  let hidden = false
  let execRaw: string | null = null
  let tryExec: string | null = null
  let workDir: string | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      if (line === '[Desktop Entry]') {
        inDesktopEntry = true
        seenDesktopEntry = true
      } else if (inDesktopEntry) {
        break
      }
      continue
    }
    if (!inDesktopEntry) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (key === 'Type') type = value
    else if (key === 'Terminal') terminal = value.toLowerCase() === 'true'
    else if (key === 'NoDisplay') noDisplay = value.toLowerCase() === 'true'
    else if (key === 'Hidden') hidden = value.toLowerCase() === 'true'
    else if (key === 'Exec') execRaw = value
    else if (key === 'TryExec') tryExec = value || null
    else if (key === 'Path') workDir = value || null
  }

  if (!seenDesktopEntry) return null
  const execParsed = execRaw ? extractProgramFromTokens(tokenizeCommandLine(execRaw)) : null
  return {
    type,
    terminal,
    noDisplay,
    hidden,
    execProgram: execParsed?.program ?? null,
    tryExec,
    workDir,
    electronRunAsNode: execParsed?.electronRunAsNode ?? false,
  }
}

/** 按 XDG 规范返回 Linux `.desktop` 应用菜单目录列表。 */
export function linuxDesktopEntryDirs(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const add = (dir: string): void => {
    const normalized = path.posix.normalize(dir)
    if (!normalized.startsWith('/') || seen.has(normalized)) return
    seen.add(normalized)
    dirs.push(normalized)
  }

  const dataHome = env.XDG_DATA_HOME?.trim()
  if (dataHome) {
    add(path.posix.join(dataHome, 'applications'))
  } else {
    const home = env.HOME?.trim() || os.homedir()
    if (home) add(path.posix.join(home, '.local', 'share', 'applications'))
  }

  const dataDirs = env.XDG_DATA_DIRS?.trim() || '/usr/local/share:/usr/share'
  for (const dir of dataDirs.split(':')) {
    const trimmed = dir.trim()
    if (trimmed) add(path.posix.join(trimmed, 'applications'))
  }

  add('/var/lib/flatpak/exports/share/applications')
  add('/var/lib/snapd/desktop/applications')
  return dirs
}

function isSystemAppPath(file: string): boolean {
  return LINUX_SYSTEM_APP_PREFIXES.some((prefix) => file.startsWith(prefix))
}

/** 检查给定的 Linux `.desktop` 目录中是否存在明确指向目标二进制的可见非终端桌面应用条目。 */
async function matchesLinuxDesktopEntry(
  targetPaths: ReadonlySet<string>,
  targetDirs: ReadonlySet<string>,
  entryDirs: readonly string[],
): Promise<boolean> {
  const adjacentBasenamesByDir = new Map<string, Set<string>>()
  const systemBareBasenames = new Set<string>()
  for (const targetPath of targetPaths) {
    const dir = path.posix.dirname(targetPath)
    const base = path.posix.basename(targetPath)
    let names = adjacentBasenamesByDir.get(dir)
    if (!names) {
      names = new Set()
      adjacentBasenamesByDir.set(dir, names)
    }
    names.add(base)
    if (isSystemAppPath(targetPath) && !targetPath.includes('/node_modules/')) {
      systemBareBasenames.add(base)
    }
  }

  const dirsToScan: Array<{ dir: string; adjacent: boolean }> = []
  const seenDirs = new Set<string>()
  for (const dir of targetDirs) {
    if (!seenDirs.has(dir)) {
      seenDirs.add(dir)
      dirsToScan.push({ dir, adjacent: true })
    }
  }
  for (const dir of entryDirs) {
    const norm = path.posix.normalize(dir)
    if (!seenDirs.has(norm)) {
      seenDirs.add(norm)
      dirsToScan.push({ dir: norm, adjacent: false })
    }
  }

  const matchesAbsoluteCandidate = async (candidate: string): Promise<boolean> => {
    const normalized = path.posix.resolve(candidate)
    if (targetPaths.has(normalized)) return true
    const resolved = await realpath(normalized).catch(() => null)
    return resolved !== null && targetPaths.has(path.posix.resolve(resolved))
  }

  // 按 FreeDesktop 规范，高优先级 XDG 目录中的同名 `.desktop` 文件（含 Hidden=true / NoDisplay=true）
  // 会覆盖低优先级系统目录中的同名条目。
  const seenXdgEntryNames = new Set<string>()

  for (const { dir, adjacent } of dirsToScan) {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      continue
    }
    const desktopFiles = entries.filter((name) => name.endsWith('.desktop'))
    for (const name of desktopFiles) {
      if (!adjacent && seenXdgEntryNames.has(name)) continue
      const fullPath = path.posix.join(dir, name)
      let text: string
      try {
        const info = await stat(fullPath)
        if (!info.isFile() || info.size === 0 || info.size > MAX_DESKTOP_ENTRY_BYTES) continue
        text = await readFile(fullPath, 'utf8')
      } catch {
        continue
      }
      if (!adjacent) seenXdgEntryNames.add(name)
      const parsed = parseDesktopEntry(text)
      if (
        !parsed ||
        parsed.type !== 'Application' ||
        parsed.terminal ||
        parsed.noDisplay ||
        parsed.hidden ||
        parsed.electronRunAsNode
      ) {
        continue
      }
      if (parsed.tryExec?.startsWith('/') && (await matchesAbsoluteCandidate(parsed.tryExec))) {
        return true
      }
      const prog = parsed.execProgram
      if (!prog) continue
      if (prog.startsWith('/')) {
        if (await matchesAbsoluteCandidate(prog)) return true
        continue
      }
      if (parsed.workDir?.startsWith('/')) {
        if (await matchesAbsoluteCandidate(path.posix.join(parsed.workDir, prog))) return true
      }
      // 同目录 `.desktop` 允许按文件名匹配便携包二进制；系统菜单目录仅限系统应用路径（且排除 node_modules），
      // 防止误杀 ~/.local/bin/* 个人 CLI 或指向 /usr/lib/node_modules 的 npm CLI。
      if (!prog.includes('/')) {
        if (adjacent && adjacentBasenamesByDir.get(dir)?.has(prog)) return true
        if (systemBareBasenames.has(prog)) return true
      }
    }
  }
  return false
}

/** 判断脚本文本是否在非注释行中显式启用了 `ELECTRON_RUN_AS_NODE`（例如 ZCode/VS Code CLI wrapper）。 */
function setsElectronRunAsNode(scriptText: string): boolean {
  for (const rawLine of scriptText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /\bELECTRON_RUN_AS_NODE\s*=\s*([^\s;#&|]+)/.exec(line)
    if (match && isEnvTruthy(match[1]!)) return true
  }
  return false
}

/**
 * 静态分析简单 POSIX shell 包装脚本的 `exec` 目标（如发行版 `/usr/bin/zcode` 转发至
 * `/opt/ZCode/zcode` 或 `electron /usr/lib/app/app.asar`）。
 */
function inspectPosixShellWrapper(scriptText: string): {
  isPosixShell: boolean
  launchesAsar: boolean
  execTargets: string[]
} {
  const lines = scriptText.split(/\r?\n/)
  const firstLine = lines[0] ?? ''
  if (!firstLine.startsWith('#!') || !POSIX_SHELL_RE.test(firstLine.slice(2))) {
    return { isPosixShell: false, launchesAsar: false, execTargets: [] }
  }

  const vars = new Map<string, string>()
  const execTargets: string[] = []
  let launchesAsar = false

  const expandVar = (token: string): string => {
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(token)
    if (braced) return vars.get(braced[1]!) ?? token
    const simple = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(token)
    if (simple) return vars.get(simple[1]!) ?? token
    return token
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line || line.startsWith('#')) continue
    const assign =
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;#&|]+))$/.exec(
        line,
      )
    if (assign) {
      const value = assign[2] ?? assign[3] ?? assign[4] ?? ''
      if (value.startsWith('/')) vars.set(assign[1]!, value)
      continue
    }
    const withoutLeadEnv = line.replace(
      /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;#&|]*)\s+)+/,
      '',
    )
    const execMatch = /^exec\s+(.+)$/.exec(withoutLeadEnv)
    if (!execMatch) continue
    let tokens = tokenizeCommandLine(execMatch[1]!)
    // 跳过 `exec` 自身标志（例如 `-a argv0`、`-l`、`-c`、`--`）。
    let idx = 0
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const flag = tokens[idx]!
      idx++
      if (flag === '--') break
      if (flag === '-a' && idx < tokens.length) idx++
    }
    tokens = tokens.slice(idx).map(expandVar)
    const parsed = extractProgramFromTokens(tokens)
    if (parsed.electronRunAsNode || !parsed.program) continue
    if (parsed.args.some((arg) => /\.asar$/i.test(arg))) {
      launchesAsar = true
    }
    if (parsed.program.startsWith('/')) {
      execTargets.push(parsed.program)
    }
  }

  return { isPosixShell: true, launchesAsar, execTargets }
}

async function checkLinuxDesktopExecutable(
  file: string,
  options: LinuxDesktopCheckOptions,
  depth: number,
): Promise<boolean> {
  let handle
  let head: Buffer
  try {
    handle = await open(file, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) return false
    const readLen = Math.min(info.size, MAX_WRAPPER_SCRIPT_BYTES)
    head = Buffer.alloc(readLen)
    const { bytesRead } = await handle.read(head, 0, readLen, 0)
    head = head.subarray(0, bytesRead)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }

  const isElf = head.length >= 4 && head.subarray(0, 4).equals(ELF_MAGIC)
  const isShebang = head.length >= 2 && head[0] === 0x23 && head[1] === 0x21

  if (!isElf && !isShebang) return false

  const real = await realpath(file).catch(() => null)
  const candidates = real && real !== file ? [file, real] : [file]
  const targetPaths = new Set(candidates.map((p) => path.posix.resolve(p)))
  const targetDirs = new Set(candidates.map((p) => path.posix.dirname(path.posix.resolve(p))))
  const entryDirs = options.desktopEntryDirs ?? linuxDesktopEntryDirs(options.env)

  if (isShebang) {
    const scriptText = head.toString('utf8')
    // 显式以 ELECTRON_RUN_AS_NODE=1 启动的 CLI wrapper（如 ZCode / VS Code CLI）必须放行。
    if (setsElectronRunAsNode(scriptText)) return false
    if (NON_DESKTOP_SCRIPT_EXT_RE.test(real ?? file)) return false

    const wrapper = inspectPosixShellWrapper(scriptText)
    if (wrapper.launchesAsar) return true
    if (wrapper.isPosixShell) {
      for (const dir of targetDirs) {
        if (await hasAdjacentLinuxElectronLayout(dir)) return true
      }
      if (depth < MAX_WRAPPER_DEPTH) {
        for (const target of wrapper.execTargets) {
          if (targetPaths.has(path.posix.resolve(target))) continue
          if (await checkLinuxDesktopExecutable(target, options, depth + 1)) return true
        }
      }
    }

    return matchesLinuxDesktopEntry(targetPaths, targetDirs, entryDirs)
  }

  // ELF 二进制三层静态检测：1) 相邻 Electron/Chromium 目录布局；2) DT_NEEDED GUI 共享库；3) .desktop 指向。
  for (const dir of targetDirs) {
    if (await hasAdjacentLinuxElectronLayout(dir)) return true
  }

  const needed = await readElfNeededLibraries(real ?? file)
  if (needed?.some((lib) => LINUX_GUI_SHARED_LIB_RE.test(lib))) return true

  return matchesLinuxDesktopEntry(targetPaths, targetDirs, entryDirs)
}

/**
 * 纯静态判断 Linux 可执行文件是否为桌面 GUI 应用二进制或 GUI 启动包装脚本（全程不执行目标文件）。
 * 支持通过 `options.desktopEntryDirs` 注入隔离的 `.desktop` 目录，便于跨平台单元测试。
 */
export async function isLinuxDesktopExecutable(
  file: string,
  options: LinuxDesktopCheckOptions = {},
): Promise<boolean> {
  return checkLinuxDesktopExecutable(file, options, 0)
}

/**
 * 判断 `file` 在 `platform` 平台上是否为桌面 GUI 应用二进制（而非命令行程序）。
 * 在不执行文件的前提下解析符号链接，确保指向桌面应用的软链也能被准确拦截。
 */
export async function isDesktopAppBinary(file: string, platform: Platform): Promise<boolean> {
  if (platform === 'darwin') {
    if (await isMacDesktopBundleExecutable(file)) return true
    const real = await realpath(file).catch(() => null)
    return real !== null && real !== file && (await isMacDesktopBundleExecutable(real))
  }
  if (platform === 'win32') {
    if (await isWindowsGuiExecutable(file)) return true
    const real = await realpath(file).catch(() => null)
    return real !== null && real !== file && (await isWindowsGuiExecutable(real))
  }
  if (platform === 'linux') {
    return isLinuxDesktopExecutable(file)
  }
  return false
}
