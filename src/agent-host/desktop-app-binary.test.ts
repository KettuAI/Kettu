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
  isMacAppBundleExecutable,
  isWindowsGuiExecutable,
  macAppBundleRoot,
  parsePlistTopLevelDict,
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
})
