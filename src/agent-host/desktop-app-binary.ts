// 静态识别桌面 GUI 应用可执行文件（例如 Windows PE GUI 子系统程序 `Antigravity.exe`，或 macOS
// 桌面 `.app/Contents/MacOS/*` 主程序），全程不启动目标进程，防止 Kettu 在探测版本或运行 CLI
// harness 时误拉起桌面 IDE 窗口；同时放行显式声明为纯后台无界面的 macOS CLI `.app` 包（例如
// Claude Code 2.1.339+ 打包的 `claude.app`）。

import { execFile } from 'node:child_process'
import { open, realpath } from 'node:fs/promises'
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

// 表明 macOS `.app` 包具备桌面图形界面、菜单栏入口或桌面图标的顶层 Info.plist 键。
const MAC_GUI_PRESENCE_KEYS = [
  'NSPrincipalClass',
  'NSMainNibFile',
  'NSMainStoryboardFile',
  'CFBundleIconFile',
  'CFBundleIconName',
  'CFBundleIcons',
] as const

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

/**
 * 判断 XML `Info.plist` 是否声明了一个纯后台无界面（faceless background-only）的 macOS `.app` 包。
 * 仅当 `LSBackgroundOnly` 为真，且不包含任何桌面 GUI 类 / 界面入口 / 桌面图标 / `LSUIElement` 声明时
 * 返回 true；缺失、畸形或包含任意 GUI 特征时一律保守返回 false。
 */
export function isBackgroundOnlyMacPlist(xml: string): boolean {
  const entries = parsePlistTopLevelDict(xml)
  if (!entries) return false
  if (!isPlistTruthy(entries.get('LSBackgroundOnly'))) return false
  if (isPlistTruthy(entries.get('LSUIElement'))) return false
  for (const key of MAC_GUI_PRESENCE_KEYS) {
    if (hasNonEmptyPlistValue(entries.get(key))) return false
  }
  return true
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
 * 判断位于 macOS `.app/Contents/MacOS/` 下的路径是否为桌面 GUI 应用二进制。
 * 若所在 `.app` 包的 `Contents/Info.plist` 明确声明为纯后台无界面程序包则放行，其余情况（包括
 * `Info.plist` 缺失或无法解析）均按桌面应用拦截。
 */
async function isMacDesktopBundleExecutable(file: string): Promise<boolean> {
  const bundleRoot = macAppBundleRoot(file)
  if (!bundleRoot) return false
  const plistXml = await readBundleInfoPlistXml(bundleRoot)
  if (plistXml === null) return true
  return !isBackgroundOnlyMacPlist(plistXml)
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
  return false
}
