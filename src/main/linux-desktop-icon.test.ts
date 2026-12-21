import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLinuxDesktopIconSync,
  isKettuDesktopEntry,
  isManagedLinuxIconPath,
  parseDesktopExecCommand,
  resolveLinuxDesktopPaths,
  rewriteDesktopEntryIcon,
  syncLinuxDesktopIconOnce,
} from './linux-desktop-icon'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// Valid minimal PNG header + deterministic payload bytes for cross-platform icon fixtures.
function makeFakePng(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(tag, 'utf8'),
  ])
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch {
    return false
  }
}

describe('Linux desktop path resolution and .desktop parsing', () => {
  it('resolves XDG_DATA_HOME, falls back to HOME on unset/relative values, and parses XDG_DATA_DIRS', () => {
    const customXdg = resolveLinuxDesktopPaths({
      env: {
        XDG_DATA_HOME: '/custom/data',
        XDG_DATA_DIRS: '/opt/share:/usr/share:relative/ignored:/usr/share',
      },
      home: '/home/alice',
    })
    expect(customXdg).toMatchObject({
      xdgDataHome: join('/custom/data'),
      iconsDir: join('/custom/data', 'icons', 'kettu'),
      userApplicationsDir: join('/custom/data', 'applications'),
      systemApplicationDirs: [
        join('/opt/share', 'applications'),
        join('/usr/share', 'applications'),
      ],
    })

    const relativeIgnored = resolveLinuxDesktopPaths({
      env: { XDG_DATA_HOME: 'relative/xdg' },
      home: '/home/alice',
    })
    expect(relativeIgnored?.xdgDataHome).toBe(join('/home/alice', '.local', 'share'))
    expect(relativeIgnored?.systemApplicationDirs).toEqual([
      join('/usr/local/share', 'applications'),
      join('/usr/share', 'applications'),
    ])

    expect(resolveLinuxDesktopPaths({ env: {}, home: '' })).toBeNull()
  })

  it('matches Kettu .desktop entries accurately and ignores unrelated launchers', () => {
    const appImageLauncher = [
      '[Desktop Entry]',
      'Name=Kettu',
      'Exec=/home/u/Applications/Kettu-x86_64.AppImage %U',
      'Terminal=false',
      'Type=Application',
      'Icon=appimagekit_a1b2c3_kettu',
      'StartupWMClass=kettu',
      'Categories=Development;',
      '',
    ].join('\n')
    expect(isKettuDesktopEntry(appImageLauncher, 'appimagekit_a1b2c3-Kettu.desktop')).toBe(true)

    // Case-insensitive StartupWMClass and appId match.
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nStartupWMClass=Kettu\nName=My Launcher\n',
        'custom.desktop',
      ),
    ).toBe(true)
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nStartupWMClass=sh.kettu.app\n',
        'custom.desktop',
      ),
    ).toBe(true)

    // Hand-created kettu.desktop without StartupWMClass.
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nName=Kettu\nExec=/opt/kettu/kettu\n',
        'kettu.desktop',
      ),
    ).toBe(true)

    // Hand-created custom-named .desktop without StartupWMClass whose Exec matches running AppImage.
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nName=My Agent IDE\nExec=env WAYLAND_DISPLAY=wayland-0 "/home/u/My Apps/Kettu-x86_64.AppImage" %U\n',
        'my-launcher.desktop',
        '/home/u/My Apps/Kettu-x86_64.AppImage',
      ),
    ).toBe(true)
    expect(parseDesktopExecCommand('env FOO=1 "/home/u/My Apps/Kettu.AppImage" --flag')).toBe(
      '/home/u/My Apps/Kettu.AppImage',
    )

    // Rejects unrelated StartupWMClass even when named kettu.desktop.
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nName=Kettu\nStartupWMClass=firefox\n',
        'kettu.desktop',
      ),
    ).toBe(false)

    // Rejects non-Application, Hidden=true, and unrelated launchers mentioning Kettu in comments.
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Link\nStartupWMClass=kettu\nURL=https://example.com\n',
        'kettu.desktop',
      ),
    ).toBe(false)
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nStartupWMClass=kettu\nHidden=true\n',
        'kettu.desktop',
      ),
    ).toBe(false)
    expect(
      isKettuDesktopEntry(
        '[Desktop Entry]\nType=Application\nName=Firefox\nComment=Like Kettu\nStartupWMClass=firefox\nIcon=firefox\n',
        'firefox.desktop',
      ),
    ).toBe(false)
  })

  it('rewrites Icon= only inside [Desktop Entry] while preserving comments, actions, and line endings', () => {
    const original = [
      '# Managed by AppImageLauncher',
      '[Desktop Entry]',
      'Name=Kettu',
      'Name[fr]=Kettu Bureau',
      'Exec="/home/u/Apps/Kettu.AppImage" %U',
      'Icon=appimagekit_1234_kettu',
      'StartupWMClass=kettu',
      'Actions=new-window;',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Icon=window-new',
      'Exec="/home/u/Apps/Kettu.AppImage" --new-window',
      '',
    ].join('\r\n')

    const rewritten = rewriteDesktopEntryIcon(
      original,
      '/home/u/.local/share/icons/kettu/app-icon-ink-sheets.png',
    )
    expect(rewritten.changed).toBe(true)
    expect(rewritten.previousIcon).toBe('appimagekit_1234_kettu')
    expect(rewritten.content).toContain(
      'Icon=/home/u/.local/share/icons/kettu/app-icon-ink-sheets.png\r\n',
    )
    // Action icon, localized name, and comments must stay verbatim.
    expect(rewritten.content).toContain('# Managed by AppImageLauncher\r\n')
    expect(rewritten.content).toContain('Name[fr]=Kettu Bureau\r\n')
    expect(rewritten.content).toContain(
      '[Desktop Action new-window]\r\nName=New Window\r\nIcon=window-new\r\n',
    )

    // Rewriting with the same value is a no-op.
    const same = rewriteDesktopEntryIcon(
      rewritten.content,
      '/home/u/.local/share/icons/kettu/app-icon-ink-sheets.png',
    )
    expect(same.changed).toBe(false)

    // Inserting Icon= when absent places it inside [Desktop Entry] before [Desktop Action].
    const withoutIcon = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Kettu',
      'StartupWMClass=kettu',
      '',
      '[Desktop Action extra]',
      'Icon=keep-me',
      '',
    ].join('\n')
    const inserted = rewriteDesktopEntryIcon(withoutIcon, '/icons/app-icon-ink.png')
    expect(inserted.changed).toBe(true)
    expect(inserted.previousIcon).toBeNull()
    expect(inserted.content).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Kettu',
        'StartupWMClass=kettu',
        'Icon=/icons/app-icon-ink.png',
        '',
        '[Desktop Action extra]',
        'Icon=keep-me',
        '',
      ].join('\n'),
    )

    // Removing Icon= restores the exact original text.
    const removed = rewriteDesktopEntryIcon(inserted.content, null)
    expect(removed.changed).toBe(true)
    expect(removed.content).toBe(withoutIcon)

    // Rejects newline injection in Icon values.
    expect(() => rewriteDesktopEntryIcon(withoutIcon, '/tmp/bad.png\nExec=evil')).toThrow()
  })
})

describe('Linux desktop icon persistence and .desktop launcher synchronization', () => {
  it('persists built-in icons, updates AppImageLauncher .desktop safely, busts cache on switch, and resets cleanly', async () => {
    const root = await makeTempDir('kettu-linux-icon-')
    const xdgDataHome = join(root, 'xdg-data')
    const userAppsDir = join(xdgDataHome, 'applications')
    const iconsDir = join(xdgDataHome, 'icons', 'kettu')
    const mountAssetsDir = join(root, 'tmp-mount', 'resources', 'app-icons')
    await mkdir(userAppsDir, { recursive: true })
    await mkdir(mountAssetsDir, { recursive: true })

    const defaultPng = makeFakePng('default-kettu-png')
    const inkSheetsPng = makeFakePng('ink-sheets-png')
    const origamiSagePng = makeFakePng('origami-sage-png')
    const defaultSrc = join(mountAssetsDir, 'kettu.png')
    const inkSheetsSrc = join(mountAssetsDir, 'ink-sheets.png')
    const origamiSageSrc = join(mountAssetsDir, 'origami-sage.png')
    await writeFile(defaultSrc, defaultPng)
    await writeFile(inkSheetsSrc, inkSheetsPng)
    await writeFile(origamiSageSrc, origamiSagePng)

    const kettuDesktopPath = join(userAppsDir, 'appimagekit_9f8e7d-Kettu.desktop')
    const originalKettuDesktop = [
      '[Desktop Entry]',
      'Name=Kettu',
      'Comment=Desktop workbench',
      'Exec=/home/u/Applications/Kettu-x86_64.AppImage %U',
      'Terminal=false',
      'Type=Application',
      'Icon=appimagekit_9f8e7d_kettu',
      'StartupWMClass=kettu',
      'X-AppImage-Version=0.1.88',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Icon=window-new',
      'Exec=/home/u/Applications/Kettu-x86_64.AppImage --new-window',
      '',
    ].join('\n')
    await writeFile(kettuDesktopPath, originalKettuDesktop, 'utf8')
    if (process.platform !== 'win32') await chmod(kettuDesktopPath, 0o755)

    const firefoxDesktopPath = join(userAppsDir, 'firefox.desktop')
    const originalFirefoxDesktop = [
      '[Desktop Entry]',
      'Name=Firefox',
      'Comment=Browse the web like Kettu',
      'Exec=/usr/bin/firefox %u',
      'Type=Application',
      'Icon=firefox',
      'StartupWMClass=firefox',
      '',
    ].join('\n')
    await writeFile(firefoxDesktopPath, originalFirefoxDesktop, 'utf8')

    // Keep an unrelated user file in icons/kettu to ensure cleanup only removes app-icon-*.png.
    await mkdir(iconsDir, { recursive: true })
    const userNotePath = join(iconsDir, 'keep-my-note.txt')
    await writeFile(userNotePath, 'do not delete', 'utf8')

    const warn = vi.fn()
    const deps = {
      isPackaged: true,
      execPath: join(root, 'tmp-mount', 'kettu'),
      appImage: '/home/u/Applications/Kettu-x86_64.AppImage',
      env: { XDG_DATA_HOME: xdgDataHome },
      systemApplicationDirs: [],
      warn,
    }

    // 1. Switch to ink-sheets: persists app-icon-ink-sheets.png and updates Kettu .desktop only.
    const res1 = await syncLinuxDesktopIconOnce(
      {
        icon: 'ink-sheets',
        sourcePath: inkSheetsSrc,
        isThemeIcon: false,
        defaultSourcePath: defaultSrc,
      },
      deps,
    )
    const expectedInkPath = join(iconsDir, 'app-icon-ink-sheets.png')
    expect(res1.persistedIconPath).toBe(expectedInkPath)
    expect(res1.updatedDesktopFiles).toEqual([kettuDesktopPath])
    expect(await readFile(expectedInkPath)).toEqual(inkSheetsPng)
    expect(isManagedLinuxIconPath(expectedInkPath, iconsDir)).toBe(true)

    const afterInk = await readFile(kettuDesktopPath, 'utf8')
    expect(afterInk).toContain(`Icon=${expectedInkPath}\n`)
    expect(afterInk).toContain('X-AppImage-Version=0.1.88\n')
    expect(afterInk).toContain('[Desktop Action new-window]\nName=New Window\nIcon=window-new\n')
    expect(await readFile(firefoxDesktopPath, 'utf8')).toBe(originalFirefoxDesktop)
    if (process.platform !== 'win32') {
      expect((await stat(kettuDesktopPath)).mode & 0o777).toBe(0o755)
    }

    // 2. Switch to origami-sage: new filename busts texture cache and removes stale ink-sheets PNG.
    const res2 = await syncLinuxDesktopIconOnce(
      {
        icon: 'origami-sage',
        sourcePath: origamiSageSrc,
        isThemeIcon: false,
        defaultSourcePath: defaultSrc,
      },
      deps,
    )
    const expectedSagePath = join(iconsDir, 'app-icon-origami-sage.png')
    expect(res2.persistedIconPath).toBe(expectedSagePath)
    expect(res2.updatedDesktopFiles).toEqual([kettuDesktopPath])
    expect(await readFile(expectedSagePath)).toEqual(origamiSagePng)
    expect(await exists(expectedInkPath)).toBe(false)
    expect(await exists(userNotePath)).toBe(true)
    expect(await readFile(kettuDesktopPath, 'utf8')).toContain(`Icon=${expectedSagePath}\n`)

    // 3. Re-applying origami-sage is an idempotent no-op.
    const resRepeat = await syncLinuxDesktopIconOnce(
      {
        icon: 'origami-sage',
        sourcePath: origamiSageSrc,
        isThemeIcon: false,
        defaultSourcePath: defaultSrc,
      },
      deps,
    )
    expect(resRepeat.updatedDesktopFiles).toEqual([])

    // 4. Resetting back to default restores original AppImageLauncher Icon= and cleans up icons/state.
    const resReset = await syncLinuxDesktopIconOnce(
      {
        icon: 'kettu',
        sourcePath: defaultSrc,
        isThemeIcon: false,
        defaultSourcePath: defaultSrc,
      },
      deps,
    )
    expect(resReset.updatedDesktopFiles).toEqual([kettuDesktopPath])
    expect(await readFile(kettuDesktopPath, 'utf8')).toBe(originalKettuDesktop)
    expect(await exists(expectedSagePath)).toBe(false)
    expect(await exists(join(iconsDir, 'desktop-state.json'))).toBe(false)
    expect(await exists(userNotePath)).toBe(true)
    expect(await readFile(firefoxDesktopPath, 'utf8')).toBe(originalFirefoxDesktop)
    expect(warn).not.toHaveBeenCalled()
  })

  it('persists theme icons with content-hashed filenames (including non-PNG conversion) and cleans up on clear', async () => {
    const root = await makeTempDir('kettu-linux-theme-icon-')
    const xdgDataHome = join(root, 'xdg-data')
    const userAppsDir = join(xdgDataHome, 'applications')
    const themeDir = join(root, 'themes', 'aurora')
    await mkdir(userAppsDir, { recursive: true })
    await mkdir(themeDir, { recursive: true })

    const desktopPath = join(userAppsDir, 'kettu.desktop')
    const originalDesktop = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Kettu',
      'Exec=/opt/Kettu/kettu %U',
      'Icon=kettu',
      'StartupWMClass=kettu',
      '',
    ].join('\n')
    await writeFile(desktopPath, originalDesktop, 'utf8')

    const themeWebpPath = join(themeDir, 'app-icon.webp')
    await writeFile(themeWebpPath, Buffer.from('RIFFfakewebp'))
    const convertedPngV1 = makeFakePng('theme-v1')
    const convertedPngV2 = makeFakePng('theme-v2')
    let activeConverted = convertedPngV1

    const deps = {
      isPackaged: true,
      execPath: '/opt/Kettu/kettu',
      env: { XDG_DATA_HOME: xdgDataHome },
      systemApplicationDirs: [],
      convertToPng: () => activeConverted,
      warn: vi.fn(),
    }

    const r1 = await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: themeWebpPath, isThemeIcon: true },
      deps,
    )
    expect(r1.persistedIconPath).not.toBeNull()
    expect(basename(r1.persistedIconPath!)).toMatch(/^app-icon-theme-[0-9a-f]{12}\.png$/)
    expect(await readFile(r1.persistedIconPath!)).toEqual(convertedPngV1)
    expect(await readFile(desktopPath, 'utf8')).toContain(`Icon=${r1.persistedIconPath}\n`)

    // Updating the theme icon produces a new content-hashed filename and cleans up the old one.
    activeConverted = convertedPngV2
    const r2 = await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: themeWebpPath, isThemeIcon: true },
      deps,
    )
    expect(r2.persistedIconPath).not.toBeNull()
    expect(r2.persistedIconPath).not.toBe(r1.persistedIconPath)
    expect(await exists(r1.persistedIconPath!)).toBe(false)
    expect(await readFile(r2.persistedIconPath!)).toEqual(convertedPngV2)

    // Clearing the theme icon (returning to default kettu) restores Icon=kettu and removes theme PNG.
    await syncLinuxDesktopIconOnce({ icon: 'kettu', sourcePath: null, isThemeIcon: false }, deps)
    expect(await readFile(desktopPath, 'utf8')).toBe(originalDesktop)
    expect(await exists(r2.persistedIconPath!)).toBe(false)
  })

  it('creates a Freedesktop user override when only system kettu.desktop exists and removes it on reset unless user-edited', async () => {
    const root = await makeTempDir('kettu-linux-sys-override-')
    const xdgDataHome = join(root, 'xdg-data')
    const systemAppsDir = join(root, 'usr', 'share', 'applications')
    const assetsDir = join(root, 'assets')
    await mkdir(systemAppsDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })

    const systemDesktopPath = join(systemAppsDir, 'kettu.desktop')
    const systemDesktop = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Kettu',
      'Exec=/opt/Kettu/kettu %U',
      'Icon=kettu',
      'StartupWMClass=kettu',
      '',
    ].join('\n')
    await writeFile(systemDesktopPath, systemDesktop, 'utf8')

    const inkSrc = join(assetsDir, 'ink.png')
    await writeFile(inkSrc, makeFakePng('ink'))

    const deps = {
      isPackaged: true,
      execPath: '/opt/Kettu/kettu',
      env: { XDG_DATA_HOME: xdgDataHome },
      systemApplicationDirs: [systemAppsDir],
      warn: vi.fn(),
    }

    const userOverridePath = join(xdgDataHome, 'applications', 'kettu.desktop')

    // Missing $XDG_DATA_HOME/applications is created and populated from system kettu.desktop.
    const applied = await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false },
      deps,
    )
    expect(applied.updatedDesktopFiles).toEqual([userOverridePath])
    expect(await readFile(systemDesktopPath, 'utf8')).toBe(systemDesktop)
    expect(await readFile(userOverridePath, 'utf8')).toContain(
      `Icon=${join(xdgDataHome, 'icons', 'kettu', 'app-icon-ink.png')}\n`,
    )

    // Unmodified override is removed cleanly when resetting to default.
    const reset = await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: null, isThemeIcon: false },
      deps,
    )
    expect(reset.removedDesktopFiles).toEqual([userOverridePath])
    expect(await exists(userOverridePath)).toBe(false)
    expect(await exists(join(xdgDataHome, 'icons', 'kettu', 'app-icon-ink.png'))).toBe(false)

    // Re-apply, then simulate the user customizing Exec= in the user override.
    await syncLinuxDesktopIconOnce({ icon: 'ink', sourcePath: inkSrc, isThemeIcon: false }, deps)
    const customized = (await readFile(userOverridePath, 'utf8')).replace(
      'Exec=/opt/Kettu/kettu %U',
      'Exec=/opt/Kettu/kettu --custom-flag %U',
    )
    await writeFile(userOverridePath, customized, 'utf8')

    // Reset keeps the customized file and restores only Icon=kettu.
    const resetCustomized = await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: null, isThemeIcon: false },
      deps,
    )
    expect(resetCustomized.removedDesktopFiles).toEqual([])
    expect(resetCustomized.updatedDesktopFiles).toEqual([userOverridePath])
    expect(await readFile(userOverridePath, 'utf8')).toBe(
      systemDesktop.replace('Exec=/opt/Kettu/kettu %U', 'Exec=/opt/Kettu/kettu --custom-flag %U'),
    )
  })

  it('never creates a .desktop file for a bare AppImage, never overwrites Hidden=true masks or symlinks, and stays a no-op in dev builds', async () => {
    const root = await makeTempDir('kettu-linux-bare-')
    const xdgDataHome = join(root, 'xdg-data')
    const assetsDir = join(root, 'assets')
    await mkdir(assetsDir, { recursive: true })
    const inkSrc = join(assetsDir, 'ink.png')
    await writeFile(inkSrc, makeFakePng('ink'))

    // 1. Unpackaged dev build does nothing at all.
    const devResult = await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false },
      {
        isPackaged: false,
        execPath: '/dev/electron',
        env: { XDG_DATA_HOME: xdgDataHome },
        systemApplicationDirs: [],
        warn: vi.fn(),
      },
    )
    expect(devResult).toEqual({
      persistedIconPath: null,
      updatedDesktopFiles: [],
      removedDesktopFiles: [],
    })
    expect(await exists(xdgDataHome)).toBe(false)

    // 2. Clean default startup creates neither icons dir nor applications dir.
    await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: null, isThemeIcon: false },
      {
        isPackaged: true,
        execPath: '/tmp/.mount_Kettu/kettu',
        appImage: '/home/u/Kettu.AppImage',
        env: { XDG_DATA_HOME: xdgDataHome },
        systemApplicationDirs: [],
        warn: vi.fn(),
      },
    )
    expect(await exists(xdgDataHome)).toBe(false)

    // 3. Bare AppImage with custom icon persists PNG but never invents a .desktop launcher.
    const bareResult = await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false },
      {
        isPackaged: true,
        execPath: '/tmp/.mount_Kettu/kettu',
        appImage: '/home/u/Kettu.AppImage',
        env: { XDG_DATA_HOME: xdgDataHome },
        systemApplicationDirs: [],
        warn: vi.fn(),
      },
    )
    expect(bareResult.persistedIconPath).toBe(
      join(xdgDataHome, 'icons', 'kettu', 'app-icon-ink.png'),
    )
    expect(bareResult.updatedDesktopFiles).toEqual([])
    expect(await exists(join(xdgDataHome, 'applications'))).toBe(false)

    // Reset removes the persisted PNG cleanly even without .desktop files.
    await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: null, isThemeIcon: false },
      {
        isPackaged: true,
        execPath: '/tmp/.mount_Kettu/kettu',
        appImage: '/home/u/Kettu.AppImage',
        env: { XDG_DATA_HOME: xdgDataHome },
        systemApplicationDirs: [],
        warn: vi.fn(),
      },
    )
    expect(await readdir(join(xdgDataHome, 'icons', 'kettu'))).toEqual([])

    // 4. Hidden=true user mask blocks system kettu.desktop override.
    const systemAppsDir = join(root, 'sys-apps')
    const userAppsDir = join(xdgDataHome, 'applications')
    await mkdir(systemAppsDir, { recursive: true })
    await mkdir(userAppsDir, { recursive: true })
    await writeFile(
      join(systemAppsDir, 'kettu.desktop'),
      '[Desktop Entry]\nType=Application\nName=Kettu\nStartupWMClass=kettu\nIcon=kettu\n',
      'utf8',
    )
    const hiddenMask =
      '[Desktop Entry]\nType=Application\nName=Kettu\nStartupWMClass=kettu\nHidden=true\n'
    await writeFile(join(userAppsDir, 'kettu.desktop'), hiddenMask, 'utf8')

    const maskedRes = await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false },
      {
        isPackaged: true,
        execPath: '/opt/Kettu/kettu',
        env: { XDG_DATA_HOME: xdgDataHome },
        systemApplicationDirs: [systemAppsDir],
        warn: vi.fn(),
      },
    )
    expect(maskedRes.updatedDesktopFiles).toEqual([])
    expect(await readFile(join(userAppsDir, 'kettu.desktop'), 'utf8')).toBe(hiddenMask)

    // 5. Symlinked .desktop files in user applications are never clobbered.
    if (process.platform !== 'win32') {
      const targetDesktop = join(root, 'external-kettu.desktop')
      const targetContent =
        '[Desktop Entry]\nType=Application\nName=Kettu\nStartupWMClass=kettu\nIcon=kettu\n'
      await writeFile(targetDesktop, targetContent, 'utf8')
      const linkPath = join(userAppsDir, 'linked-kettu.desktop')
      await symlink(targetDesktop, linkPath)

      await syncLinuxDesktopIconOnce(
        { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false },
        {
          isPackaged: true,
          execPath: '/opt/Kettu/kettu',
          env: { XDG_DATA_HOME: xdgDataHome },
          systemApplicationDirs: [],
          warn: vi.fn(),
        },
      )
      expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)
      expect(await readFile(targetDesktop, 'utf8')).toBe(targetContent)
    }
  })

  it('handles missing Icon= lines, manual user Icon= overrides, AppImageLauncher rewrites, stateless reset, and coalescing queue', async () => {
    const root = await makeTempDir('kettu-linux-edges-')
    const xdgDataHome = join(root, 'xdg-data')
    const userAppsDir = join(xdgDataHome, 'applications')
    const iconsDir = join(xdgDataHome, 'icons', 'kettu')
    const assetsDir = join(root, 'assets')
    await mkdir(userAppsDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })

    const defaultSrc = join(assetsDir, 'kettu.png')
    const inkSrc = join(assetsDir, 'ink.png')
    const paperSrc = join(assetsDir, 'paper.png')
    await writeFile(defaultSrc, makeFakePng('default-kettu'))
    await writeFile(inkSrc, makeFakePng('ink'))
    await writeFile(paperSrc, makeFakePng('paper'))

    const noIconDesktopPath = join(userAppsDir, 'handcrafted-kettu.desktop')
    const noIconDesktop = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Kettu',
      'StartupWMClass=kettu',
      'Exec=/opt/Kettu/kettu',
      '',
    ].join('\n')
    await writeFile(noIconDesktopPath, noIconDesktop, 'utf8')

    const deps = {
      isPackaged: true,
      execPath: '/opt/Kettu/kettu',
      env: { XDG_DATA_HOME: xdgDataHome },
      systemApplicationDirs: [],
      warn: vi.fn(),
    }

    // 1. Inserts Icon= when absent and removes it cleanly on reset.
    await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false, defaultSourcePath: defaultSrc },
      deps,
    )
    expect(await readFile(noIconDesktopPath, 'utf8')).toContain(
      `Icon=${join(iconsDir, 'app-icon-ink.png')}\n`,
    )
    await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: defaultSrc, isThemeIcon: false, defaultSourcePath: defaultSrc },
      deps,
    )
    expect(await readFile(noIconDesktopPath, 'utf8')).toBe(noIconDesktop)

    // 2. Preserves manual user Icon= edits on reset instead of clobbering them.
    await syncLinuxDesktopIconOnce(
      { icon: 'ink', sourcePath: inkSrc, isThemeIcon: false, defaultSourcePath: defaultSrc },
      deps,
    )
    const manualDesktop = (await readFile(noIconDesktopPath, 'utf8')).replace(
      `Icon=${join(iconsDir, 'app-icon-ink.png')}`,
      'Icon=/home/u/my-manual-fox.png',
    )
    await writeFile(noIconDesktopPath, manualDesktop, 'utf8')
    await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: defaultSrc, isThemeIcon: false, defaultSourcePath: defaultSrc },
      deps,
    )
    expect(await readFile(noIconDesktopPath, 'utf8')).toBe(manualDesktop)

    // 3. Stateless reset when desktop-state.json was deleted falls back to persisted app-icon-kettu.png.
    const managedWithoutState = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Kettu',
      'StartupWMClass=kettu',
      `Icon=${join(iconsDir, 'app-icon-ink.png')}`,
      '',
    ].join('\n')
    await writeFile(noIconDesktopPath, managedWithoutState, 'utf8')
    await rm(join(iconsDir, 'desktop-state.json'), { force: true })

    await syncLinuxDesktopIconOnce(
      { icon: 'kettu', sourcePath: defaultSrc, isThemeIcon: false, defaultSourcePath: defaultSrc },
      deps,
    )
    const fallbackDefaultPath = join(iconsDir, 'app-icon-kettu.png')
    expect(await readFile(noIconDesktopPath, 'utf8')).toContain(`Icon=${fallbackDefaultPath}\n`)
    expect(await readFile(fallbackDefaultPath)).toEqual(makeFakePng('default-kettu'))

    // 4. Coalescing async queue finishes with the latest requested icon.
    const handle = createLinuxDesktopIconSync(deps)
    handle.sync({
      icon: 'ink',
      sourcePath: inkSrc,
      isThemeIcon: false,
      defaultSourcePath: defaultSrc,
    })
    handle.sync({
      icon: 'paper',
      sourcePath: paperSrc,
      isThemeIcon: false,
      defaultSourcePath: defaultSrc,
    })
    await handle.flush()
    expect(await readFile(noIconDesktopPath, 'utf8')).toContain(
      `Icon=${join(iconsDir, 'app-icon-paper.png')}\n`,
    )
    expect(await exists(join(iconsDir, 'app-icon-paper.png'))).toBe(true)
    expect(await exists(join(iconsDir, 'app-icon-ink.png'))).toBe(false)
  })
})
