// 静态识别桌面 GUI 应用二进制与放行纯后台 macOS CLI `.app` 包（如 Claude Code 2.1.339+）的回归测试。

import { execFile } from 'node:child_process'
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { runnableProgram } from '../main/host-admin'
import {
  isBackgroundOnlyMacPlist,
  isDesktopAppBinary,
  isLinuxDesktopExecutable,
  isMacAppBundleExecutable,
  isWindowsGuiExecutable,
  macAppBundleRoot,
  parseDesktopEntry,
  parsePlistTopLevelDict,
  readElfNeededLibraries,
} from './desktop-app-binary'
import { CLAUDE_CLI, CLI_FILES, findInstalledCli } from './installed-cli'
import { tempFolder } from './testing/temp'

const execFileAsync = promisify(execFile)

/** Claude Code 2.1.339 真实打包的 `claude.app/Contents/Info.plist` 内容。 */
const CLAUDE_CODE_BUNDLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>com.anthropic.claude-code</string>
\t<key>CFBundleName</key>
\t<string>Claude Code</string>
\t<key>CFBundleExecutable</key>
\t<string>claude</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>CFBundleInfoDictionaryVersion</key>
\t<string>6.0</string>
\t<key>CFBundleVersion</key>
\t<string>2.1.339</string>
\t<key>CFBundleShortVersionString</key>
\t<string>2.1.339</string>
\t<key>LSMinimumSystemVersion</key>
\t<string>13.0</string>
\t<key>LSBackgroundOnly</key>
\t<true/>
\t<key>NSMicrophoneUsageDescription</key>
\t<string>Claude Code uses the microphone for voice dictation.</string>
\t<key>NSAppleEventsUsageDescription</key>
\t<string>Claude Code needs to send Apple Events to open URLs and control applications you authorize.</string>
\t<key>NSLocalNetworkUsageDescription</key>
\t<string>Claude Code connects to servers and devices on your local network when commands you run need to reach them.</string>
</dict>
</plist>
`

/** 典型 Electron 桌面应用（如 Claude Desktop / Antigravity）的 `Info.plist`。 */
const DESKTOP_ELECTRON_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>com.anthropic.claudefordesktop</string>
\t<key>CFBundleExecutable</key>
\t<string>Claude</string>
\t<key>CFBundleIconFile</key>
\t<string>electron.icns</string>
\t<key>CFBundleIconName</key>
\t<string>Claude</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>NSMainNibFile</key>
\t<string>MainMenu</string>
\t<key>NSPrincipalClass</key>
\t<string>AtomApplication</string>
</dict>
</plist>
`

/** 典型 Electron Helper（仅设置 `LSUIElement`，无图标和 `NSPrincipalClass`）的 `Info.plist`。 */
const ELECTRON_HELPER_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>com.google.antigravity.helper</string>
\t<key>CFBundleExecutable</key>
\t<string>Antigravity Helper</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>LSUIElement</key>
\t<true/>
</dict>
</plist>
`

/** 同时声明 `LSBackgroundOnly` 与界面/图标键的菜单栏 GUI 应用（如 BetterDisplay）。 */
const MENUBAR_GUI_WITH_BG_FLAG_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>pro.betterdisplay.BetterDisplay</string>
\t<key>CFBundleExecutable</key>
\t<string>BetterDisplay</string>
\t<key>CFBundleIconFile</key>
\t<string>BetterDisplay</string>
\t<key>NSPrincipalClass</key>
\t<string>NSApplication</string>
\t<key>LSBackgroundOnly</key>
\t<true/>
\t<key>LSUIElement</key>
\t<true/>
</dict>
</plist>
`

/** 构造最小合法 Windows PE32 / PE32+ 头部缓冲区用于测试 GUI/CUI 识别。 */
function makePeHeader({
  pe32Plus = true,
  subsystem,
  peOffset = 0x80,
}: {
  pe32Plus?: boolean
  subsystem: number
  peOffset?: number
}): Buffer {
  const buf = Buffer.alloc(peOffset + 128, 0)
  buf.writeUInt16LE(0x5a4d, 0)
  buf.writeUInt32LE(peOffset, 0x3c)
  buf.writeUInt32LE(0x00004550, peOffset)
  buf.writeUInt16LE(pe32Plus ? 240 : 224, peOffset + 20)
  buf.writeUInt16LE(pe32Plus ? 0x020b : 0x010b, peOffset + 24)
  buf.writeUInt16LE(subsystem, peOffset + 92)
  return buf
}

/** 构造最小合法 Linux ELF32 / ELF64 二进制缓冲区（可选包含 `.dynamic` + `.dynstr` DT_NEEDED）。 */
function makeElfBinary({
  is64 = true,
  littleEndian = true,
  needed = [],
}: {
  is64?: boolean
  littleEndian?: boolean
  needed?: readonly string[]
} = {}): Buffer {
  const headerSize = is64 ? 64 : 52
  const shEntSize = is64 ? 64 : 40
  const dynEntSize = is64 ? 16 : 8

  const writeU16 = (buf: Buffer, off: number, v: number): void => {
    if (littleEndian) buf.writeUInt16LE(v, off)
    else buf.writeUInt16BE(v, off)
  }
  const writeU32 = (buf: Buffer, off: number, v: number): void => {
    if (littleEndian) buf.writeUInt32LE(v, off)
    else buf.writeUInt32BE(v, off)
  }
  const writeU64 = (buf: Buffer, off: number, v: number): void => {
    if (littleEndian) buf.writeBigUInt64LE(BigInt(v), off)
    else buf.writeBigUInt64BE(BigInt(v), off)
  }

  // 构建 `.dynstr`：首字节为 NUL，随后依次存放每个库名及 NUL 终止符。
  const strChunks: Buffer[] = [Buffer.from([0])]
  const offsets: number[] = []
  let cursor = 1
  for (const name of needed) {
    offsets.push(cursor)
    const encoded = Buffer.from(`${name}\0`, 'utf8')
    strChunks.push(encoded)
    cursor += encoded.length
  }
  const dynstr = Buffer.concat(strChunks)

  // 构建 `.dynamic`：每个 DT_NEEDED 一项，最后以 DT_NULL 结束。
  const dynamic = Buffer.alloc((offsets.length + 1) * dynEntSize, 0)
  for (let i = 0; i < offsets.length; i++) {
    const off = i * dynEntSize
    if (is64) {
      writeU64(dynamic, off, 1) // DT_NEEDED
      writeU64(dynamic, off + 8, offsets[i]!)
    } else {
      writeU32(dynamic, off, 1)
      writeU32(dynamic, off + 4, offsets[i]!)
    }
  }

  const dynOffset = headerSize
  const strOffset = dynOffset + dynamic.length
  const shOffset = strOffset + dynstr.length
  const shNum = needed.length > 0 ? 3 : 0
  const totalSize = shOffset + shNum * shEntSize
  const buf = Buffer.alloc(totalSize, 0)

  // ELF Header
  buf[0] = 0x7f
  buf[1] = 0x45
  buf[2] = 0x4c
  buf[3] = 0x46
  buf[4] = is64 ? 2 : 1
  buf[5] = littleEndian ? 1 : 2
  buf[6] = 1

  if (shNum > 0) {
    if (is64) {
      writeU64(buf, 40, shOffset)
      writeU16(buf, 58, shEntSize)
      writeU16(buf, 60, shNum)
    } else {
      writeU32(buf, 32, shOffset)
      writeU16(buf, 46, shEntSize)
      writeU16(buf, 48, shNum)
    }

    dynamic.copy(buf, dynOffset)
    dynstr.copy(buf, strOffset)

    // Section 1: SHT_DYNAMIC (6), sh_link = 2 (.dynstr)
    const s1 = shOffset + shEntSize
    writeU32(buf, s1 + 4, 6)
    if (is64) {
      writeU64(buf, s1 + 24, dynOffset)
      writeU64(buf, s1 + 32, dynamic.length)
      writeU32(buf, s1 + 40, 2)
      writeU64(buf, s1 + 56, dynEntSize)
    } else {
      writeU32(buf, s1 + 16, dynOffset)
      writeU32(buf, s1 + 20, dynamic.length)
      writeU32(buf, s1 + 24, 2)
      writeU32(buf, s1 + 36, dynEntSize)
    }

    // Section 2: SHT_STRTAB (3)
    const s2 = shOffset + 2 * shEntSize
    writeU32(buf, s2 + 4, 3)
    if (is64) {
      writeU64(buf, s2 + 24, strOffset)
      writeU64(buf, s2 + 32, dynstr.length)
    } else {
      writeU32(buf, s2 + 16, strOffset)
      writeU32(buf, s2 + 20, dynstr.length)
    }
  }

  return buf
}

/** 在临时目录中创建包含指定 `Info.plist` 和可执行占位文件的 `.app` 包。 */
async function createMacAppBundle(
  parentDir: string,
  appName: string,
  execName: string,
  plistXml?: string,
): Promise<string> {
  const contentsDir = path.join(parentDir, appName, 'Contents')
  const macosDir = path.join(contentsDir, 'MacOS')
  await mkdir(macosDir, { recursive: true })
  if (plistXml !== undefined) {
    await writeFile(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8')
  }
  const binary = path.join(macosDir, execName)
  await writeFile(binary, '#!/bin/sh\necho "2.1.339 (Claude Code)"\n', 'utf8')
  await chmod(binary, 0o755)
  return binary
}

describe('desktop-app-binary 静态检测', () => {
  it('正确提取最内层 macOS .app 包根目录并区分 Contents/Resources 辅助脚本', () => {
    expect(macAppBundleRoot('/Applications/Antigravity.app/Contents/MacOS/Antigravity')).toBe(
      '/Applications/Antigravity.app',
    )
    expect(
      macAppBundleRoot(
        '/Applications/Kettu.app/Contents/Frameworks/Kettu Helper.app/Contents/MacOS/Kettu Helper',
      ),
    ).toBe('/Applications/Kettu.app/Contents/Frameworks/Kettu Helper.app')
    expect(macAppBundleRoot('claude.app/Contents/MacOS/claude')).toBe('claude.app')
    expect(macAppBundleRoot('/Applications/Antigravity.app/Contents/Resources/app/bin/agy')).toBe(
      null,
    )
    expect(macAppBundleRoot('/Users/me/.local/bin/claude')).toBe(null)
    expect(macAppBundleRoot('/Applications/.app/Contents/MacOS/bin')).toBe(null)

    expect(
      isMacAppBundleExecutable('/Applications/Antigravity.app/Contents/MacOS/Antigravity'),
    ).toBe(true)
    expect(
      isMacAppBundleExecutable('/Applications/Antigravity.app/Contents/Resources/app/bin/agy'),
    ).toBe(false)
  })

  it('精准解析 XML Info.plist 顶层字典并区分纯后台 CLI 包与桌面 GUI 包', () => {
    expect(isBackgroundOnlyMacPlist(CLAUDE_CODE_BUNDLE_PLIST)).toBe(true)
    expect(isBackgroundOnlyMacPlist(DESKTOP_ELECTRON_PLIST)).toBe(false)
    expect(isBackgroundOnlyMacPlist(ELECTRON_HELPER_PLIST)).toBe(false)
    expect(isBackgroundOnlyMacPlist(MENUBAR_GUI_WITH_BG_FLAG_PLIST)).toBe(false)

    // 兼容 `<true />`、`<true></true>`、字符串 `"1"` / `"YES"` 以及嵌套数组字典（如 URL Handler）。
    const urlHandlerPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.anthropic.claude-code-url-handler</string>
  <key>LSBackgroundOnly</key>
  <true />
  <key>LSUIElement</key>
  <false/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLSchemes</key>
      <array><string>claude-cli</string></array>
      <key>CFBundleIconFile</key>
      <string>nested-should-not-affect-top-level</string>
    </dict>
  </array>
</dict>
</plist>`
    expect(isBackgroundOnlyMacPlist(urlHandlerPlist)).toBe(true)

    const stringTruePlist = `<plist version="1.0"><dict><key>LSBackgroundOnly</key><string>1</string></dict></plist>`
    expect(isBackgroundOnlyMacPlist(stringTruePlist)).toBe(true)

    const openCloseTruePlist = `<plist version="1.0"><dict><key>LSBackgroundOnly</key><true></true></dict></plist>`
    expect(isBackgroundOnlyMacPlist(openCloseTruePlist)).toBe(true)

    // 注释中的 LSBackgroundOnly 或嵌套子 dict 中的 LSBackgroundOnly 不应生效。
    const commentedOut = `<plist version="1.0"><dict><!-- <key>LSBackgroundOnly</key><true/> --></dict></plist>`
    expect(isBackgroundOnlyMacPlist(commentedOut)).toBe(false)

    const nestedOnly = `<plist version="1.0"><dict><key>Sub</key><dict><key>LSBackgroundOnly</key><true/></dict></dict></plist>`
    expect(isBackgroundOnlyMacPlist(nestedOnly)).toBe(false)

    // 带 CFBundleIcons 字典键的包即使声明 LSBackgroundOnly 也必须按桌面应用拦截。
    const withIconsDict = `<plist version="1.0"><dict><key>LSBackgroundOnly</key><true/><key>CFBundleIcons</key><dict><key>CFBundlePrimaryIcon</key><dict/></dict></dict></plist>`
    expect(isBackgroundOnlyMacPlist(withIconsDict)).toBe(false)

    // 畸形或非 plist 文本保守返回 null / false。
    expect(parsePlistTopLevelDict('<plist version="1.0"><dict><key>Broken</dict></plist>')).toBe(
      null,
    )
    expect(isBackgroundOnlyMacPlist('not xml at all')).toBe(false)
  })

  it('放行 Claude Code 2.1.339+ 的 claude.app 及软链，同时继续拦截桌面 GUI .app 与 Helper', async () => {
    const dir = await tempFolder('kettu-mac-bundle-')
    const claudeBin = await createMacAppBundle(
      path.join(dir, 'versions', 'bundles', '2.1.339@abcdef123456'),
      'claude.app',
      'claude',
      CLAUDE_CODE_BUNDLE_PLIST,
    )
    const claudeLink = path.join(dir, 'claude-cli-link')
    await symlink(claudeBin, claudeLink)

    const desktopBin = await createMacAppBundle(dir, 'Claude.app', 'Claude', DESKTOP_ELECTRON_PLIST)
    const desktopLink = path.join(dir, 'claude-desktop-link')
    await symlink(desktopBin, desktopLink)

    const helperBin = await createMacAppBundle(
      path.join(dir, 'Antigravity.app', 'Contents', 'Frameworks'),
      'Antigravity Helper.app',
      'Antigravity Helper',
      ELECTRON_HELPER_PLIST,
    )

    const menubarBin = await createMacAppBundle(
      dir,
      'BetterDisplay.app',
      'BetterDisplay',
      MENUBAR_GUI_WITH_BG_FLAG_PLIST,
    )

    const missingPlistBin = await createMacAppBundle(dir, 'NoPlist.app', 'NoPlist')

    // 即使外层是纯后台 .app，只要软链最终指向桌面 GUI 应用仍必须拦截。
    const sneakyBgDir = path.join(dir, 'Sneaky.app', 'Contents')
    await mkdir(path.join(sneakyBgDir, 'MacOS'), { recursive: true })
    await writeFile(path.join(sneakyBgDir, 'Info.plist'), CLAUDE_CODE_BUNDLE_PLIST, 'utf8')
    const sneakyLink = path.join(sneakyBgDir, 'MacOS', 'claude')
    await symlink(desktopBin, sneakyLink)

    // 纯后台 Claude Code CLI `.app`（直接路径与 `~/.local/bin/claude` 软链）均放行。
    expect(await isDesktopAppBinary(claudeBin, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(claudeLink, 'darwin')).toBe(false)

    // 桌面应用、其软链、Electron Helper、带 GUI 键的菜单栏应用、无 Info.plist 包、以及绕过软链均拦截。
    expect(await isDesktopAppBinary(desktopBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(desktopLink, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(helperBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(menubarBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(missingPlistBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(sneakyLink, 'darwin')).toBe(true)
    expect(
      await isDesktopAppBinary(
        '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
        'darwin',
      ),
    ).toBe(true)
  })

  it.skipIf(process.platform !== 'darwin')(
    '在 macOS 上通过 plutil 静态支持二进制 bplist 格式的 Info.plist',
    async () => {
      const dir = await tempFolder('kettu-mac-bplist-')
      const bgBin = await createMacAppBundle(dir, 'BgCli.app', 'bgcli', CLAUDE_CODE_BUNDLE_PLIST)
      const guiBin = await createMacAppBundle(dir, 'GuiApp.app', 'GuiApp', DESKTOP_ELECTRON_PLIST)
      await execFileAsync('/usr/bin/plutil', [
        '-convert',
        'binary1',
        path.join(dir, 'BgCli.app', 'Contents', 'Info.plist'),
      ])
      await execFileAsync('/usr/bin/plutil', [
        '-convert',
        'binary1',
        path.join(dir, 'GuiApp.app', 'Contents', 'Info.plist'),
      ])

      expect(await isDesktopAppBinary(bgBin, 'darwin')).toBe(false)
      expect(await isDesktopAppBinary(guiBin, 'darwin')).toBe(true)
    },
  )

  it('识别 Windows PE32/PE32+ GUI 可执行文件并放行控制台 CLI', async () => {
    const dir = await tempFolder('kettu-pe-check-')
    const gui64 = path.join(dir, 'Antigravity.exe')
    const gui32 = path.join(dir, 'LegacyGui.exe')
    const cui64 = path.join(dir, 'agy.exe')
    const cui32 = path.join(dir, 'agy32.exe')
    const linkToGui = path.join(dir, 'agy-link')

    await writeFile(gui64, makePeHeader({ pe32Plus: true, subsystem: 2 }))
    await writeFile(gui32, makePeHeader({ pe32Plus: false, subsystem: 2 }))
    await writeFile(cui64, makePeHeader({ pe32Plus: true, subsystem: 3 }))
    await writeFile(cui32, makePeHeader({ pe32Plus: false, subsystem: 3 }))
    await symlink(gui64, linkToGui)

    expect(await isWindowsGuiExecutable(gui64)).toBe(true)
    expect(await isWindowsGuiExecutable(gui32)).toBe(true)
    expect(await isWindowsGuiExecutable(cui64)).toBe(false)
    expect(await isWindowsGuiExecutable(cui32)).toBe(false)
    expect(await isDesktopAppBinary(gui64, 'win32')).toBe(true)
    expect(await isDesktopAppBinary(linkToGui, 'win32')).toBe(true)
    expect(await isDesktopAppBinary(cui64, 'win32')).toBe(false)
    expect(await isDesktopAppBinary(gui64, 'linux')).toBe(false)
  })

  it('findInstalledCli 与 runnableProgram 端到端放行 claude.app 并拦截 Claude Desktop', async () => {
    const dir = await tempFolder('kettu-claude-bundle-e2e-')
    const binDir = path.join(dir, '.local', 'bin')
    await mkdir(binDir, { recursive: true })

    const claudeAppBin = await createMacAppBundle(
      path.join(dir, '.local', 'share', 'claude', 'versions', 'bundles', '2.1.339@deadbeef'),
      'claude.app',
      'claude',
      CLAUDE_CODE_BUNDLE_PLIST,
    )
    const claudeSymlink = path.join(binDir, 'claude')
    await symlink(claudeAppBin, claudeSymlink)

    const probe = vi.fn(async () => ({ version: '2.1.339' }))
    const found = await findInstalledCli(CLAUDE_CLI, {
      platform: 'darwin',
      env: { PATH: binDir, HOME: dir },
      isExecutable: async (file) => file === claudeSymlink,
      files: CLI_FILES,
      probe,
    })

    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(claudeSymlink, expect.any(Object))
    expect(found?.installed).toMatchObject({
      path: claudeSymlink,
      version: '2.1.339',
      problem: null,
    })

    // 设置里直接选择 claude.app 二进制或软链均被允许；选择桌面版 Claude.app 则拒绝。
    expect(await runnableProgram(claudeSymlink, 'darwin')).toBe(claudeSymlink)
    expect(await runnableProgram(claudeAppBin, 'darwin')).toBe(claudeAppBin)

    const desktopAppBin = await createMacAppBundle(
      dir,
      'Claude.app',
      'Claude',
      DESKTOP_ELECTRON_PLIST,
    )
    await expect(runnableProgram(desktopAppBin, 'darwin')).rejects.toThrow(/desktop app|桌面应用/i)

    const desktopProbe = vi.fn(async () => ({ version: '1.0.0' }))
    const blocked = await findInstalledCli(CLAUDE_CLI, {
      platform: 'darwin',
      env: { PATH: '', HOME: dir, CLAUDE_CODE_EXECUTABLE: desktopAppBin },
      isExecutable: async () => true,
      files: CLI_FILES,
      probe: desktopProbe,
    })
    expect(desktopProbe).not.toHaveBeenCalled()
    expect(blocked?.installed.problem?.kind).toBe('failed')
  })

  it('纯静态解析 Linux ELF32 / ELF64（小端与大端）DT_NEEDED 动态链接库列表', async () => {
    const dir = await tempFolder('kettu-linux-elf-')
    const elf64Le = path.join(dir, 'electron64')
    const elf32Le = path.join(dir, 'gtk32')
    const elf64Be = path.join(dir, 'qt64be')
    const staticElf = path.join(dir, 'static-cli')
    const notElf = path.join(dir, 'script.sh')

    await writeFile(
      elf64Le,
      makeElfBinary({ is64: true, littleEndian: true, needed: ['libgtk-3.so.0', 'libc.so.6'] }),
    )
    await writeFile(
      elf32Le,
      makeElfBinary({ is64: false, littleEndian: true, needed: ['libgdk-3.so.0', 'libdl.so.2'] }),
    )
    await writeFile(
      elf64Be,
      makeElfBinary({ is64: true, littleEndian: false, needed: ['libQt6Widgets.so.6'] }),
    )
    await writeFile(staticElf, makeElfBinary({ is64: true, littleEndian: true, needed: [] }))
    await writeFile(notElf, '#!/bin/sh\necho ok\n', 'utf8')

    expect(await readElfNeededLibraries(elf64Le)).toEqual(['libgtk-3.so.0', 'libc.so.6'])
    expect(await readElfNeededLibraries(elf32Le)).toEqual(['libgdk-3.so.0', 'libdl.so.2'])
    expect(await readElfNeededLibraries(elf64Be)).toEqual(['libQt6Widgets.so.6'])
    expect(await readElfNeededLibraries(staticElf)).toEqual([])
    expect(await readElfNeededLibraries(notElf)).toBeNull()
  })

  it('Linux 静态识别相邻 Electron/Chromium 布局与桌面 GUI ELF 共享库，同时放行合法 CLI', async () => {
    const dir = await tempFolder('kettu-linux-electron-')

    // 1. ZCode Desktop 典型布局：/opt/ZCode/zcode + resources/app.asar，以及 /usr/bin/zcode 软链。
    const zcodeDir = path.join(dir, 'opt', 'ZCode')
    await mkdir(path.join(zcodeDir, 'resources'), { recursive: true })
    const zcodeGuiBin = path.join(zcodeDir, 'zcode')
    await writeFile(zcodeGuiBin, makeElfBinary({ needed: ['libc.so.6'] }))
    await chmod(zcodeGuiBin, 0o755)
    await writeFile(path.join(zcodeDir, 'resources', 'app.asar'), 'asar-placeholder')
    const usrBinDir = path.join(dir, 'usr', 'bin')
    await mkdir(usrBinDir, { recursive: true })
    const usrBinZcode = path.join(usrBinDir, 'zcode')
    await symlink(zcodeGuiBin, usrBinZcode)

    // 2. 未打包 Electron 目录：resources/app/package.json + libffmpeg.so。
    const unpackedDir = path.join(dir, 'unpacked-electron')
    await mkdir(path.join(unpackedDir, 'resources', 'app'), { recursive: true })
    const unpackedBin = path.join(unpackedDir, 'app')
    await writeFile(unpackedBin, makeElfBinary({ needed: ['libc.so.6'] }))
    await writeFile(path.join(unpackedDir, 'resources', 'app', 'package.json'), '{"name":"app"}')
    await writeFile(path.join(unpackedDir, 'libffmpeg.so'), 'so')

    // 3. 仅有 resources/app/package.json 但无 Chromium 运行库伴生文件的普通工具目录，不得误杀。
    const plainToolDir = path.join(dir, 'plain-tool')
    await mkdir(path.join(plainToolDir, 'resources', 'app'), { recursive: true })
    const plainToolBin = path.join(plainToolDir, 'cli')
    await writeFile(plainToolBin, makeElfBinary({ needed: ['libc.so.6'] }))
    await writeFile(path.join(plainToolDir, 'resources', 'app', 'package.json'), '{"name":"cli"}')

    // 4. 通过 DT_NEEDED 识别 GTK / Qt / WebKitGTK 桌面应用，放行静态 CLI 与仅链系统/X11/DBus 库的 CLI。
    const gtkGuiBin = path.join(dir, 'gtk-app')
    const qtGuiBin = path.join(dir, 'qt-app')
    const tauriGuiBin = path.join(dir, 'tauri-app')
    const normalCliBin = path.join(dir, 'normal-cli')
    const dbusCliBin = path.join(dir, 'keyring-cli')
    await writeFile(gtkGuiBin, makeElfBinary({ needed: ['libgtk-3.so.0', 'libc.so.6'] }))
    await writeFile(qtGuiBin, makeElfBinary({ needed: ['libQt6Widgets.so.6', 'libstdc++.so.6'] }))
    await writeFile(tauriGuiBin, makeElfBinary({ needed: ['libwebkit2gtk-4.1.so.0', 'libc.so.6'] }))
    await writeFile(normalCliBin, makeElfBinary({ needed: ['libc.so.6', 'libpthread.so.0'] }))
    await writeFile(
      dbusCliBin,
      makeElfBinary({ needed: ['libc.so.6', 'libdbus-1.so.3', 'libsecret-1.so.0', 'libX11.so.6'] }),
    )
    await chmod(normalCliBin, 0o755)

    // 桌面应用与软链均拦截。
    expect(await isDesktopAppBinary(zcodeGuiBin, 'linux')).toBe(true)
    expect(await isDesktopAppBinary(usrBinZcode, 'linux')).toBe(true)
    expect(await isDesktopAppBinary(unpackedBin, 'linux')).toBe(true)
    expect(await isLinuxDesktopExecutable(gtkGuiBin, { desktopEntryDirs: [] })).toBe(true)
    expect(await isLinuxDesktopExecutable(qtGuiBin, { desktopEntryDirs: [] })).toBe(true)
    expect(await isLinuxDesktopExecutable(tauriGuiBin, { desktopEntryDirs: [] })).toBe(true)

    // 合法 CLI 均精准放行。
    expect(await isLinuxDesktopExecutable(plainToolBin, { desktopEntryDirs: [] })).toBe(false)
    expect(await isLinuxDesktopExecutable(normalCliBin, { desktopEntryDirs: [] })).toBe(false)
    expect(await isLinuxDesktopExecutable(dbusCliBin, { desktopEntryDirs: [] })).toBe(false)

    // runnableProgram 在 Linux 下拦截桌面 GUI 软链并放行合法 CLI。
    await expect(runnableProgram(usrBinZcode, 'linux')).rejects.toThrow(/desktop app|桌面应用/i)
    expect(await runnableProgram(normalCliBin, 'linux')).toBe(normalCliBin)
  })

  it('Linux 识别 GUI shell wrapper 并放行带 ELECTRON_RUN_AS_NODE=1 的 CLI wrapper', async () => {
    const dir = await tempFolder('kettu-linux-wrapper-')
    const zcodeDir = path.join(dir, 'opt', 'ZCode')
    await mkdir(path.join(zcodeDir, 'resources', 'glm'), { recursive: true })
    const zcodeGuiBin = path.join(zcodeDir, 'zcode')
    await writeFile(zcodeGuiBin, makeElfBinary({ needed: ['libc.so.6'] }))
    await chmod(zcodeGuiBin, 0o755)
    await writeFile(path.join(zcodeDir, 'resources', 'app.asar'), 'asar')
    const bundledEntry = path.join(zcodeDir, 'resources', 'glm', 'zcode.cjs')
    await writeFile(bundledEntry, 'console.log("0.18.4")\n', 'utf8')

    // 1. 发行版常见 GUI wrapper：直接 exec 桌面二进制。
    const directGuiWrapper = path.join(dir, 'zcode-gui-wrapper')
    await writeFile(directGuiWrapper, `#!/bin/sh\nexec "${zcodeGuiBin}" "$@"\n`, 'utf8')
    await chmod(directGuiWrapper, 0o755)

    // 2. 发行版常见 Electron asar wrapper：exec electron /path/to/app.asar。
    const asarWrapper = path.join(dir, 'zcode-asar-wrapper')
    await writeFile(
      asarWrapper,
      '#!/usr/bin/env bash\nexec /usr/bin/electron /usr/lib/zcode/app.asar "$@"\n',
      'utf8',
    )
    await chmod(asarWrapper, 0o755)

    // 3. 注释中出现 ELECTRON_RUN_AS_NODE=1 或显式置 0 不可绕过拦截。
    const fakeEnvWrapper = path.join(dir, 'zcode-fake-wrapper')
    await writeFile(
      fakeEnvWrapper,
      `#!/bin/sh\n# ELECTRON_RUN_AS_NODE=1\nELECTRON_RUN_AS_NODE=0 exec "${zcodeGuiBin}" "$@"\n`,
      'utf8',
    )
    await chmod(fakeEnvWrapper, 0o755)

    // 4. Issue #4760 用户规避脚本：显式 ELECTRON_RUN_AS_NODE=1 启动 bundled CLI，必须放行。
    const cliWrapper = path.join(dir, 'zcode-cli-wrapper')
    await writeFile(
      cliWrapper,
      [
        '#!/bin/sh',
        `ENTRY="${bundledEntry}"`,
        `BIN="${zcodeGuiBin}"`,
        'export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=/opt/ZCode/resources/config/provider/zcode-builtin.json',
        'exec env ELECTRON_RUN_AS_NODE=1 "$BIN" --no-warnings "$ENTRY" "$@"',
      ].join('\n'),
      'utf8',
    )
    await chmod(cliWrapper, 0o755)

    expect(await isLinuxDesktopExecutable(directGuiWrapper, { desktopEntryDirs: [] })).toBe(true)
    expect(await isLinuxDesktopExecutable(asarWrapper, { desktopEntryDirs: [] })).toBe(true)
    expect(await isLinuxDesktopExecutable(fakeEnvWrapper, { desktopEntryDirs: [] })).toBe(true)
    expect(await isLinuxDesktopExecutable(cliWrapper, { desktopEntryDirs: [] })).toBe(false)
    expect(await runnableProgram(cliWrapper, 'linux')).toBe(cliWrapper)
  })

  it('Linux 静态解析 .desktop 条目：拦截非终端桌面应用，放行 Terminal=true 与个人 ~/.local/bin CLI', async () => {
    expect(
      parseDesktopEntry(
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=ZCode',
          'Exec=env FOO=bar "/opt/ZCode/zcode" --ozone-platform-hint=auto %U',
          'Terminal=false',
          '[Desktop Action NewWindow]',
          'Exec=/should/ignore',
        ].join('\n'),
      ),
    ).toEqual({
      type: 'Application',
      terminal: false,
      noDisplay: false,
      hidden: false,
      execProgram: '/opt/ZCode/zcode',
      tryExec: null,
      workDir: null,
      electronRunAsNode: false,
    })

    expect(
      parseDesktopEntry(
        [
          '[Desktop Entry]',
          'Name=Claude Code URL Handler',
          'Comment=Handle claude-cli:// deep links for Claude Code',
          'Exec="/home/alice/.local/bin/claude" --handle-uri %u',
          'Type=Application',
          'NoDisplay=true',
          'MimeType=x-scheme-handler/claude-cli;',
        ].join('\n'),
      ),
    ).toEqual({
      type: 'Application',
      terminal: false,
      noDisplay: true,
      hidden: false,
      execProgram: '/home/alice/.local/bin/claude',
      tryExec: null,
      workDir: null,
      electronRunAsNode: false,
    })

    const dir = await tempFolder('kettu-linux-desktop-entry-')
    const appsDir = path.join(dir, 'share', 'applications')
    const binDir = path.join(dir, 'custom-bin')
    const userLocalBin = path.join(dir, 'home', '.local', 'bin')
    await mkdir(appsDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(userLocalBin, { recursive: true })

    // 无 Electron/GTK 特征的纯静态 ELF，但被非终端 .desktop 绝对路径 Exec 指向 -> 拦截。
    const staticGui = path.join(binDir, 'static-gui')
    await writeFile(staticGui, makeElfBinary({ needed: [] }))
    await writeFile(
      path.join(appsDir, 'static-gui.desktop'),
      `[Desktop Entry]\nType=Application\nName=Static GUI\nExec="${staticGui}" %U\nTerminal=false\n`,
      'utf8',
    )

    // Terminal=true 的终端工具 .desktop -> 放行。
    const tuiCli = path.join(binDir, 'tui-cli')
    await writeFile(tuiCli, makeElfBinary({ needed: [] }))
    await writeFile(
      path.join(appsDir, 'tui-cli.desktop'),
      `[Desktop Entry]\nType=Application\nName=TUI\nExec=${tuiCli}\nTerminal=true\n`,
      'utf8',
    )

    // 系统菜单中裸命令 `Exec=zcode %U` 不得误杀用户个人目录 `~/.local/bin/zcode`。
    const userCli = path.join(userLocalBin, 'zcode')
    await writeFile(userCli, makeElfBinary({ needed: ['libc.so.6'] }))
    await writeFile(
      path.join(appsDir, 'zcode-bare.desktop'),
      '[Desktop Entry]\nType=Application\nName=ZCode\nExec=zcode %U\nTerminal=false\n',
      'utf8',
    )

    // 同目录便携包 .desktop 允许按裸文件名匹配同目录二进制。
    const portableDir = path.join(dir, 'portable')
    await mkdir(portableDir, { recursive: true })
    const portableGui = path.join(portableDir, 'mygui')
    await writeFile(portableGui, makeElfBinary({ needed: [] }))
    await writeFile(
      path.join(portableDir, 'mygui.desktop'),
      '[Desktop Entry]\nType=Application\nName=MyGUI\nExec=mygui %F\n',
      'utf8',
    )

    expect(await isLinuxDesktopExecutable(staticGui, { desktopEntryDirs: [appsDir] })).toBe(true)
    expect(await isLinuxDesktopExecutable(tuiCli, { desktopEntryDirs: [appsDir] })).toBe(false)
    expect(await isLinuxDesktopExecutable(userCli, { desktopEntryDirs: [appsDir] })).toBe(false)
    expect(await isLinuxDesktopExecutable(portableGui, { desktopEntryDirs: [appsDir] })).toBe(true)
  })

  it('Linux 放行 NoDisplay=true URL 协议处理器（如 Claude Code npm bin/claude.exe）与 Hidden=true 覆盖，同时继续拦截真实 GUI 应用', async () => {
    const dir = await tempFolder('kettu-linux-url-handler-')
    const xdgAppsDir = path.join(dir, 'home', '.local', 'share', 'applications')
    const sysAppsDir = path.join(dir, 'usr', 'share', 'applications')
    const localBin = path.join(dir, 'home', '.local', 'bin')
    const npmPkgBin = path.join(
      dir,
      'home',
      '.local',
      'lib',
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
    )
    const nativeVersionsDir = path.join(dir, 'home', '.local', 'share', 'claude', 'versions')
    await mkdir(xdgAppsDir, { recursive: true })
    await mkdir(sysAppsDir, { recursive: true })
    await mkdir(localBin, { recursive: true })
    await mkdir(npmPkgBin, { recursive: true })
    await mkdir(nativeVersionsDir, { recursive: true })

    // 1. Claude Code 2.1.337+ npm 安装：~/.local/bin/claude -> .../bin/claude.exe（真实内容为 Linux ELF64），
    //    且 Claude Code 自动注册 ~/.local/share/applications/claude-code-url-handler.desktop（NoDisplay=true）。
    const claudeNpmExe = path.join(npmPkgBin, 'claude.exe')
    await writeFile(
      claudeNpmExe,
      makeElfBinary({ needed: ['librt.so.1', 'libc.so.6', 'libpthread.so.0', 'libm.so.6'] }),
    )
    await chmod(claudeNpmExe, 0o755)
    const claudeLink = path.join(localBin, 'claude')
    await symlink(claudeNpmExe, claudeLink)
    await writeFile(
      path.join(xdgAppsDir, 'claude-code-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Name=Claude Code URL Handler',
        'Comment=Handle claude-cli:// deep links for Claude Code',
        `Exec="${claudeLink}" --handle-uri %u`,
        'Type=Application',
        'NoDisplay=true',
        'MimeType=x-scheme-handler/claude-cli;',
      ].join('\n'),
      'utf8',
    )

    // 2. URL handler Exec 直接指向 realpath（bin/claude.exe）或官方 native 版本路径时同样放行。
    const claudeNativeBin = path.join(nativeVersionsDir, '2.1.340')
    await writeFile(claudeNativeBin, makeElfBinary({ needed: ['libc.so.6', 'libdl.so.2'] }))
    await chmod(claudeNativeBin, 0o755)
    const claudeNativeLink = path.join(localBin, 'claude-native')
    await symlink(claudeNativeBin, claudeNativeLink)
    await writeFile(
      path.join(xdgAppsDir, 'claude-direct-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Name=Claude Code URL Handler',
        `Exec="${claudeNpmExe}" --handle-uri %u`,
        'Type=Application',
        'NoDisplay=true',
        'MimeType=x-scheme-handler/claude-cli;',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      path.join(xdgAppsDir, 'claude-native-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Name=Claude Code URL Handler',
        `Exec="${claudeNativeLink}" --handle-uri %u`,
        'Type=Application',
        'NoDisplay=true',
        'MimeType=x-scheme-handler/claude-cli;',
      ].join('\n'),
      'utf8',
    )

    // 3. 用户级目录中的 Hidden=true 条目按 XDG 规范覆盖系统目录同名可见条目。
    const hiddenBin = path.join(dir, 'hidden-cli')
    await writeFile(hiddenBin, makeElfBinary({ needed: ['libc.so.6'] }))
    await chmod(hiddenBin, 0o755)
    await writeFile(
      path.join(sysAppsDir, 'hidden-cli.desktop'),
      `[Desktop Entry]\nType=Application\nName=Hidden\nExec="${hiddenBin}"\n`,
      'utf8',
    )
    await writeFile(
      path.join(xdgAppsDir, 'hidden-cli.desktop'),
      `[Desktop Entry]\nType=Application\nName=Hidden\nExec="${hiddenBin}"\nHidden=true\n`,
      'utf8',
    )

    // 4. 真实桌面 GUI 应用即使同时带有 NoDisplay=true URL handler，仍由 GTK/Electron 静态规则拦截。
    const gtkWithUrlHandler = path.join(dir, 'gtk-with-url-handler')
    await writeFile(gtkWithUrlHandler, makeElfBinary({ needed: ['libgtk-3.so.0', 'libc.so.6'] }))
    await writeFile(
      path.join(xdgAppsDir, 'gtk-url-handler.desktop'),
      `[Desktop Entry]\nType=Application\nName=GTK URL Handler\nExec="${gtkWithUrlHandler}" %u\nNoDisplay=true\n`,
      'utf8',
    )

    // 5. 显式声明 NoDisplay=false 的静态桌面应用仍正常拦截。
    const visibleStaticGui = path.join(dir, 'visible-static-gui')
    await writeFile(visibleStaticGui, makeElfBinary({ needed: [] }))
    await writeFile(
      path.join(sysAppsDir, 'visible-static-gui.desktop'),
      `[Desktop Entry]\nType=Application\nName=Visible GUI\nExec="${visibleStaticGui}" %U\nNoDisplay=false\n`,
      'utf8',
    )

    const opts = { desktopEntryDirs: [xdgAppsDir, sysAppsDir] }
    expect(await isLinuxDesktopExecutable(claudeLink, opts)).toBe(false)
    expect(await isLinuxDesktopExecutable(claudeNpmExe, opts)).toBe(false)
    expect(await isLinuxDesktopExecutable(claudeNativeLink, opts)).toBe(false)
    expect(await isLinuxDesktopExecutable(hiddenBin, opts)).toBe(false)
    expect(await isLinuxDesktopExecutable(gtkWithUrlHandler, opts)).toBe(true)
    expect(await isLinuxDesktopExecutable(visibleStaticGui, opts)).toBe(true)

    // 端到端链路：findInstalledCli 与 runnableProgram 在 Linux 下均放行带 URL handler 的 npm claude（.exe ELF）。
    const probe = vi.fn(async () => ({ version: '2.1.337' }))
    const found = await findInstalledCli(CLAUDE_CLI, {
      platform: 'linux',
      env: { PATH: localBin, HOME: path.join(dir, 'home') },
      isExecutable: async (file) => file === claudeLink || file === claudeNpmExe,
      isDesktopApp: (file) => isLinuxDesktopExecutable(file, opts),
      files: CLI_FILES,
      probe,
    })
    expect(found?.installed.path).toBe(claudeLink)
    expect(found?.installed.version).toBe('2.1.337')
    expect(found?.installed.problem).toBeNull()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(await runnableProgram(claudeLink, 'linux')).toBe(claudeLink)
    expect(await runnableProgram(claudeNpmExe, 'linux')).toBe(claudeNpmExe)
  })
})
