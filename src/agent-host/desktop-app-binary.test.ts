// Regression tests for static macOS `.app` bundle detection, allowing bundled headless CLI
// wrappers (such as ChatGPT.app's `CodexCLI.app` and Claude Code's `claude.app`) while keeping
// real desktop GUI `.app` bundles and helpers blocked without executing them.

import { execFile } from 'node:child_process'
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { runnableProgram } from '../main/host-admin'
import {
  isDesktopAppBinary,
  isHeadlessCliMacBundlePlist,
  isNestedResourcesMacAppBundle,
} from './desktop-app-binary'
import { CLI_FILES, CliVersions, CODEX_CLI, findInstalledCli } from './installed-cli'
import { TextRing } from './ring'
import { tempFolder } from './testing/temp'

const execFileAsync = promisify(execFile)

// Matches OpenAI's official `provisioned_macos_cli_package.py` output for `CodexCLI.app`.
const CODEX_CLI_BUNDLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>ChatGPT</string>
\t<key>CFBundleExecutable</key>
\t<string>codex</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.openai.codex.cli</string>
\t<key>CFBundleName</key>
\t<string>ChatGPT</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>CFBundleVersion</key>
\t<string>1</string>
</dict>
</plist>
`

const CLAUDE_CODE_BUNDLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>com.anthropic.claude-code</string>
\t<key>CFBundleExecutable</key>
\t<string>claude</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>LSBackgroundOnly</key>
\t<true/>
</dict>
</plist>
`

const CHATGPT_DESKTOP_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>ChatGPT</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.openai.codex</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>CFBundleIconFile</key>
\t<string>AppIcon</string>
\t<key>NSHighResolutionCapable</key>
\t<true/>
\t<key>NSPrincipalClass</key>
\t<string>BrowserCrApplication</string>
</dict>
</plist>
`

const CURSOR_DESKTOP_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>Cursor</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.todesktop.230313mzl4w4u92</string>
\t<key>CFBundleIconFile</key>
\t<string>Cursor.icns</string>
\t<key>NSMainNibFile</key>
\t<string>MainMenu</string>
\t<key>NSPrincipalClass</key>
\t<string>AtomApplication</string>
</dict>
</plist>
`

const UI_ELEMENT_SERVICE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>SkyComputerUseService</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.openai.sky.CUAService</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>LSUIElement</key>
\t<true/>
</dict>
</plist>
`

const GENERIC_HEADLESS_CLI_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleExecutable</key>
\t<string>vendor-cli</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.example.vendor.cli</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
</dict>
</plist>
`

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
  await writeFile(binary, '#!/bin/sh\necho "codex-cli 0.176.0-alpha.10"\n', 'utf8')
  await chmod(binary, 0o755)
  return binary
}

describe('macOS bundled CLI vs desktop GUI app detection', () => {
  it('classifies nested Contents/Resources .app bundles and headless CLI Info.plists accurately', () => {
    expect(
      isNestedResourcesMacAppBundle(
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app',
      ),
    ).toBe(true)
    expect(
      isNestedResourcesMacAppBundle(
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/../CodexCLI.app',
      ),
    ).toBe(true)
    expect(
      isNestedResourcesMacAppBundle(
        '/Applications/ChatGPT.app/Contents/Resources/../Frameworks/Codex Helper.app',
      ),
    ).toBe(false)
    expect(
      isNestedResourcesMacAppBundle(
        '/Applications/ChatGPT.app/Contents/Resources/Outer.app/Contents/SharedSupport/Inner.app',
      ),
    ).toBe(false)
    expect(isNestedResourcesMacAppBundle('/Applications/ChatGPT.app')).toBe(false)
    expect(isNestedResourcesMacAppBundle('/Applications/ChatGPT.app/Contents/Resources/.app')).toBe(
      false,
    )

    const nestedRoot = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app'
    expect(isHeadlessCliMacBundlePlist(CODEX_CLI_BUNDLE_PLIST, nestedRoot)).toBe(true)
    expect(isHeadlessCliMacBundlePlist(CODEX_CLI_BUNDLE_PLIST, '/tmp/CodexCLI.app')).toBe(true)
    expect(isHeadlessCliMacBundlePlist(CHATGPT_DESKTOP_PLIST, '/Applications/ChatGPT.app')).toBe(
      false,
    )
    expect(isHeadlessCliMacBundlePlist(UI_ELEMENT_SERVICE_PLIST, nestedRoot)).toBe(false)

    // Even a known CLI bundle ID or Resources-nested bundle is rejected if GUI keys appear.
    const codexIdWithIcon = CODEX_CLI_BUNDLE_PLIST.replace(
      '</dict>',
      '\t<key>CFBundleIconFile</key><string>AppIcon</string>\n</dict>',
    )
    const nestedWithScene = GENERIC_HEADLESS_CLI_PLIST.replace(
      '</dict>',
      '\t<key>UIApplicationSceneManifest</key><dict/>\n</dict>',
    )
    const nestedWithRetina = GENERIC_HEADLESS_CLI_PLIST.replace(
      '</dict>',
      '\t<key>NSHighResolutionCapable</key><true/>\n</dict>',
    )
    const nestedWithUrlTypes = GENERIC_HEADLESS_CLI_PLIST.replace(
      '</dict>',
      '\t<key>CFBundleURLTypes</key><array/>\n</dict>',
    )
    const nestedWithDocTypes = GENERIC_HEADLESS_CLI_PLIST.replace(
      '</dict>',
      '\t<key>CFBundleDocumentTypes</key><array/>\n</dict>',
    )
    expect(isHeadlessCliMacBundlePlist(codexIdWithIcon, nestedRoot)).toBe(false)
    expect(isHeadlessCliMacBundlePlist(nestedWithScene, nestedRoot)).toBe(false)
    expect(isHeadlessCliMacBundlePlist(nestedWithRetina, nestedRoot)).toBe(false)
    expect(isHeadlessCliMacBundlePlist(nestedWithUrlTypes, nestedRoot)).toBe(false)
    expect(isHeadlessCliMacBundlePlist(nestedWithDocTypes, nestedRoot)).toBe(false)
  })

  it('allows CodexCLI.app bundled inside ChatGPT.app while rejecting GUI .app bundles', async () => {
    const dir = await tempFolder('kettu-codex-app-bundle-')

    const chatGptBin = await createMacAppBundle(
      dir,
      'ChatGPT.app',
      'ChatGPT',
      CHATGPT_DESKTOP_PLIST,
    )
    const cursorBin = await createMacAppBundle(dir, 'Cursor.app', 'Cursor', CURSOR_DESKTOP_PLIST)
    const codexCliBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli'),
      'CodexCLI.app',
      'codex',
      CODEX_CLI_BUNDLE_PLIST,
    )
    const codexCliLink = path.join(dir, 'codex-link')
    await symlink(codexCliBin, codexCliLink)

    const bundleDirLink = path.join(dir, 'LinkedCodexCLI.app')
    await symlink(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app'),
      bundleDirLink,
    )
    const codexViaLinkedBundle = path.join(bundleDirLink, 'Contents', 'MacOS', 'codex')

    const standaloneCodexCliBin = await createMacAppBundle(
      path.join(dir, 'standalone'),
      'CodexCLI.app',
      'codex',
      CODEX_CLI_BUNDLE_PLIST,
    )

    const genericNestedCliBin = await createMacAppBundle(
      path.join(dir, 'VendorIDE.app', 'Contents', 'Resources', 'cli'),
      'VendorCLI.app',
      'vendor-cli',
      GENERIC_HEADLESS_CLI_PLIST,
    )
    const genericBundleLink = path.join(dir, 'LinkedVendorCLI.app')
    await symlink(
      path.join(dir, 'VendorIDE.app', 'Contents', 'Resources', 'cli', 'VendorCLI.app'),
      genericBundleLink,
    )
    const genericViaLinkedBundle = path.join(genericBundleLink, 'Contents', 'MacOS', 'vendor-cli')

    const claudeBin = await createMacAppBundle(
      path.join(dir, 'claude-bundles'),
      'claude.app',
      'claude',
      CLAUDE_CODE_BUNDLE_PLIST,
    )

    // Bundled headless CLI wrappers and background-only CLI apps are allowed.
    expect(await isDesktopAppBinary(codexCliBin, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(codexCliLink, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(codexViaLinkedBundle, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(standaloneCodexCliBin, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(genericNestedCliBin, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(genericViaLinkedBundle, 'darwin')).toBe(false)
    expect(await isDesktopAppBinary(claudeBin, 'darwin')).toBe(false)

    // True desktop GUI apps remain rejected.
    expect(await isDesktopAppBinary(chatGptBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(cursorBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary('/Applications/Codex.app/Contents/MacOS/Codex', 'darwin')).toBe(
      true,
    )
    expect(
      await isDesktopAppBinary('/Applications/Cursor.app/Contents/MacOS/Cursor', 'darwin'),
    ).toBe(true)
  })

  it('keeps nested UI helpers, GUI apps in Resources, bare top-level apps, and sneaky symlinks blocked', async () => {
    const dir = await tempFolder('kettu-codex-app-guards-')
    const chatGptBin = await createMacAppBundle(
      dir,
      'ChatGPT.app',
      'ChatGPT',
      CHATGPT_DESKTOP_PLIST,
    )

    // LSUIElement background service nested under Contents/Resources (e.g. Codex Computer Use.app).
    const cuaServiceBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'cua_node'),
      'Codex Computer Use.app',
      'SkyComputerUseService',
      UI_ELEMENT_SERVICE_PLIST,
    )

    // Nested GUI app inside Contents/Resources with desktop icon / principal class.
    const nestedGuiBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'extras'),
      'NestedGui.app',
      'NestedGui',
      CURSOR_DESKTOP_PLIST,
    )

    // Nested bundle under an intermediate .app's SharedSupport (not directly in Resources).
    const sharedSupportBin = await createMacAppBundle(
      path.join(
        dir,
        'ChatGPT.app',
        'Contents',
        'Resources',
        'Outer.app',
        'Contents',
        'SharedSupport',
      ),
      'Inner.app',
      'inner',
      GENERIC_HEADLESS_CLI_PLIST,
    )

    // Nested bundle in Resources without Info.plist or with empty dict stays fail-closed.
    const noPlistNestedBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'broken'),
      'NoPlist.app',
      'broken',
    )
    const emptyDictNestedBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'empty'),
      'Empty.app',
      'empty',
      '<plist version="1.0"><dict/></plist>',
    )

    // Electron / Chromium Helper in Contents/Frameworks stays blocked.
    const helperBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Frameworks'),
      'Codex Helper.app',
      'Codex Helper',
      UI_ELEMENT_SERVICE_PLIST,
    )

    // Bare top-level .app without LSBackgroundOnly or a known CLI bundle ID stays fail-closed.
    const bareTopLevelBin = await createMacAppBundle(
      dir,
      'MinimalGui.app',
      'vendor-cli',
      GENERIC_HEADLESS_CLI_PLIST,
    )

    // Symlink inside a valid-looking CodexCLI.app pointing back to a GUI desktop binary stays blocked.
    const sneakyContents = path.join(
      dir,
      'ChatGPT.app',
      'Contents',
      'Resources',
      'sneaky',
      'CodexCLI.app',
      'Contents',
    )
    await mkdir(path.join(sneakyContents, 'MacOS'), { recursive: true })
    await writeFile(path.join(sneakyContents, 'Info.plist'), CODEX_CLI_BUNDLE_PLIST, 'utf8')
    const sneakyLink = path.join(sneakyContents, 'MacOS', 'codex')
    await symlink(chatGptBin, sneakyLink)

    expect(await isDesktopAppBinary(cuaServiceBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(nestedGuiBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(sharedSupportBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(noPlistNestedBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(emptyDictNestedBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(helperBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(bareTopLevelBin, 'darwin')).toBe(true)
    expect(await isDesktopAppBinary(sneakyLink, 'darwin')).toBe(true)
  })

  it.skipIf(process.platform !== 'darwin')(
    'handles binary bplist Info.plist inside CodexCLI.app on macOS',
    async () => {
      const dir = await tempFolder('kettu-codex-bplist-')
      const codexCliBin = await createMacAppBundle(
        path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli'),
        'CodexCLI.app',
        'codex',
        CODEX_CLI_BUNDLE_PLIST,
      )
      await execFileAsync('/usr/bin/plutil', [
        '-convert',
        'binary1',
        path.join(
          dir,
          'ChatGPT.app',
          'Contents',
          'Resources',
          'codex-cli',
          'CodexCLI.app',
          'Contents',
          'Info.plist',
        ),
      ])

      expect(await isDesktopAppBinary(codexCliBin, 'darwin')).toBe(false)
    },
  )

  it('allows CodexCLI.app in findInstalledCli and runnableProgram while rejecting ChatGPT.app', async () => {
    const dir = await tempFolder('kettu-codex-e2e-')
    const chatGptBin = await createMacAppBundle(
      dir,
      'ChatGPT.app',
      'ChatGPT',
      CHATGPT_DESKTOP_PLIST,
    )
    const codexCliBin = await createMacAppBundle(
      path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli'),
      'CodexCLI.app',
      'codex',
      CODEX_CLI_BUNDLE_PLIST,
    )
    const codexBinDir = path.dirname(codexCliBin)

    const probe = vi.fn(async () => ({ version: '0.176.0-alpha.10' }))
    const found = await findInstalledCli(CODEX_CLI, {
      platform: 'darwin',
      env: { PATH: codexBinDir, HOME: dir },
      isExecutable: async (file) => file === codexCliBin,
      files: CLI_FILES,
      probe,
    })

    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(codexCliBin, expect.any(Object))
    expect(found?.installed).toMatchObject({
      path: codexCliBin,
      version: '0.176.0-alpha.10',
      problem: null,
    })

    const envProbe = vi.fn(async () => ({ version: '0.176.0-alpha.10' }))
    const fromEnv = await findInstalledCli(CODEX_CLI, {
      platform: 'darwin',
      env: { PATH: '', HOME: dir, CODEX_PATH: codexCliBin },
      isExecutable: async (file) => file === codexCliBin,
      files: CLI_FILES,
      probe: envProbe,
    })
    expect(envProbe).toHaveBeenCalledTimes(1)
    expect(fromEnv?.installed).toMatchObject({
      path: codexCliBin,
      version: '0.176.0-alpha.10',
      problem: null,
    })

    expect(await runnableProgram(codexCliBin, 'darwin')).toBe(codexCliBin)
    await expect(runnableProgram(chatGptBin, 'darwin')).rejects.toThrow(/desktop app|桌面应用/i)

    const desktopProbe = vi.fn(async () => ({ version: '1.0.0' }))
    const blocked = await findInstalledCli(CODEX_CLI, {
      platform: 'darwin',
      env: { PATH: '', HOME: dir, CODEX_PATH: chatGptBin },
      isExecutable: async () => true,
      files: CLI_FILES,
      probe: desktopProbe,
    })
    expect(desktopProbe).not.toHaveBeenCalled()
    expect(blocked?.installed.problem?.kind).toBe('failed')

    // CliVersions.probe runs --version for CodexCLI.app but refuses to spawn ChatGPT.app.
    const run = vi.fn(async () => ({
      code: 0,
      signal: null,
      stdout: 'codex-cli 0.176.0-alpha.10\n',
      output: new TextRing(1024),
      timedOut: false,
      aborted: false,
    }))
    const versions = new CliVersions({ platform: 'darwin', run })
    expect(await versions.probe(codexCliBin, {})).toEqual({ version: '0.176.0-alpha.10' })
    expect(run).toHaveBeenCalledTimes(1)

    const guiProbe = await versions.probe(chatGptBin, {})
    expect('error' in guiProbe).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
