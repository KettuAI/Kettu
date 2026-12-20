import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { OPENCODE } from './agents/opencode'
import { GEMINI } from './agents/gemini'
import { installMethodOf, packageGlobalInstallOf } from './binary-install'
import {
  expandWindowsEnvVars,
  parseWindowsNvmProxyPath,
  parseWindowsNvmRegQueryOutput,
  parseWindowsNvmSettingsRoot,
  resolveWindowsNvmProxyTarget,
  type WindowsNvmProxyFs,
} from './windows-nvm-proxy'

function winKey(file: string): string {
  const normalized = path.win32.normalize(file).toLowerCase()
  return /^[a-z]:\\$/.test(normalized) ? normalized : normalized.replace(/\\+$/, '')
}

function makeVirtualWinFs(options: {
  files?: Record<string, string>
  dirs?: readonly string[]
  realpaths?: Record<string, string>
}): WindowsNvmProxyFs {
  const fileMap = new Map<string, string>()
  const dirSet = new Set<string>()
  const children = new Map<string, Map<string, string>>()
  const realMap = new Map<string, string>()

  const registerDir = (dir: string): void => {
    let current = path.win32.normalize(dir)
    while (current) {
      const key = winKey(current)
      dirSet.add(key)
      const parent = path.win32.dirname(current)
      if (!parent || winKey(parent) === key) break
      const parentKey = winKey(parent)
      const base = path.win32.basename(current)
      let map = children.get(parentKey)
      if (!map) {
        map = new Map()
        children.set(parentKey, map)
      }
      map.set(base.toLowerCase(), base)
      current = parent
    }
  }

  for (const dir of options.dirs ?? []) registerDir(dir)

  for (const [filePath, content] of Object.entries(options.files ?? {})) {
    const normalized = path.win32.normalize(filePath)
    fileMap.set(winKey(normalized), content)
    const dir = path.win32.dirname(normalized)
    registerDir(dir)
    const dirKey = winKey(dir)
    const base = path.win32.basename(normalized)
    let map = children.get(dirKey)
    if (!map) {
      map = new Map()
      children.set(dirKey, map)
    }
    map.set(base.toLowerCase(), base)
  }

  for (const [from, to] of Object.entries(options.realpaths ?? {})) {
    realMap.set(winKey(from), path.win32.normalize(to))
  }

  return {
    isDir: async (dir) => dirSet.has(winKey(dir)),
    isFile: async (file) => fileMap.has(winKey(file)),
    readDir: async (dir) => [...(children.get(winKey(dir))?.values() ?? [])],
    readText: async (file, limit = 64 * 1024) => {
      const content = fileMap.get(winKey(file))
      if (content === undefined || Buffer.byteLength(content, 'utf8') > limit) return null
      return content
    },
    realpath: async (file) => {
      const normalized = path.win32.normalize(file)
      const exact = realMap.get(winKey(normalized))
      if (exact) return exact
      // Also rewrite directory junction prefixes (e.g. `.nodejs` -> `.shim`).
      for (const [fromKey, target] of realMap) {
        if (winKey(normalized).startsWith(`${fromKey}\\`)) {
          const rest = normalized.slice(fromKey.length + 1)
          return path.win32.join(target, rest)
        }
      }
      return normalized
    },
  }
}

const OPENCODE_NPM_CMD = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
].join('\r\n')

const GEMINI_NPM_CMD = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  ')',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*',
].join('\r\n')

describe('Windows NVM for Windows 2.0 proxy path and config parsers (#7858)', () => {
  it('parses .nodejs and .shim command proxy paths while rejecting non-proxies and internal tools', () => {
    expect(
      parseWindowsNvmProxyPath(
        'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm\\.nodejs\\opencode.exe',
      ),
    ).toEqual({
      nvmRoot: 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm',
      proxyDir: 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm\\.nodejs',
      command: 'opencode',
    })

    expect(parseWindowsNvmProxyPath('\\\\?\\D:/tools/nvm/.shim/OpenCode.EXE')).toEqual({
      nvmRoot: 'D:\\tools\\nvm',
      proxyDir: 'D:\\tools\\nvm\\.shim',
      command: 'OpenCode',
    })

    expect(parseWindowsNvmProxyPath('C:\\nvm\\.nodejs\\node.exe')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\nvm\\.shim\\proxy.exe')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\nvm\\.nodejs\\nvm.exe')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\nvm\\.nodejs\\reshim.exe')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\nvm\\.nodejs\\opencode.cmd')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\nvm\\installs\\v24.22.2\\opencode.exe')).toBeNull()
    expect(parseWindowsNvmProxyPath('C:\\.nodejs\\opencode.exe')).toBeNull()
  })

  it('expands Windows %VAR% references case-insensitively and parses reg.exe & settings.txt output', () => {
    expect(
      expandWindowsEnvVars('%LOCALAPPDATA%\\Author Software\\nvm\\installs', {
        LocalAppData: 'C:\\Users\\alice\\AppData\\Local',
      }),
    ).toBe('C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm\\installs')

    const regOutput = [
      '',
      'HKEY_CURRENT_USER\\Software\\Author Software\\Preferences\\nvm',
      '    InstallRoot    REG_EXPAND_SZ    %LOCALAPPDATA%\\Author Software\\nvm\\installs',
      '    ActiveVersion    REG_SZ    24.22.2',
      '    Aliases    REG_MULTI_SZ    default=24.22.2\\0lts=22.14.0',
      '    Mode    REG_SZ    shim',
    ].join('\r\n')
    expect(parseWindowsNvmRegQueryOutput(regOutput)).toEqual({
      installRoot: '%LOCALAPPDATA%\\Author Software\\nvm\\installs',
      activeVersion: '24.22.2',
      aliases: ['default=24.22.2', 'lts=22.14.0'],
    })

    expect(
      parseWindowsNvmRegQueryOutput('    InstallRoot    REG_SZ\r\n    ActiveVersion    REG_SZ    '),
    ).toEqual({
      installRoot: null,
      activeVersion: null,
    })

    expect(
      parseWindowsNvmSettingsRoot('root: "D:\\nvm-storage"\r\npath: C:\\nvm4w\\nodejs\r\n'),
    ).toBe('D:\\nvm-storage')
  })
})

describe('resolveWindowsNvmProxyTarget (#7858)', () => {
  it('resolves .nodejs\\opencode.exe through .nodejs -> .shim junction to installs\\v24.22.2\\node_modules\\@opencode\\cli', async () => {
    const nvmRoot = 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm'
    const found = `${nvmRoot}\\.nodejs\\opencode.exe`
    const real = `${nvmRoot}\\.shim\\opencode.exe`
    const v24 = `${nvmRoot}\\installs\\v24.22.2`
    const fs = makeVirtualWinFs({
      files: {
        [`${nvmRoot}\\proxy.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\node.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\opencode.exe`]: 'MZ',
        [`${v24}\\node.exe`]: 'MZ',
        [`${v24}\\opencode.cmd`]: OPENCODE_NPM_CMD,
        [`${v24}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`]: 'MZ',
      },
      realpaths: {
        [`${nvmRoot}\\.nodejs`]: `${nvmRoot}\\.shim`,
      },
    })

    const target = await resolveWindowsNvmProxyTarget(real, {
      found,
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      node: { nodePath: `${nvmRoot}\\.nodejs\\node.exe`, nodeVersion: 'v24.22.2' },
      fs,
      readRegistry: async () => null,
    })

    expect(target).toBe(`${v24}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`)
    expect(
      installMethodOf(OPENCODE.installs!, target!, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('npm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, target!, 'win32')).toEqual({
      manager: 'npm',
      dir: v24,
    })
  })

  it('prefers the active Node version from nodeProbe or registry over newer inactive versions', async () => {
    const nvmRoot = 'D:\\nvm'
    const v22 = `${nvmRoot}\\installs\\v22.14.0`
    const v24 = `${nvmRoot}\\installs\\v24.22.2`
    const fs = makeVirtualWinFs({
      files: {
        [`${nvmRoot}\\.nodejs\\opencode.exe`]: 'MZ',
        [`${nvmRoot}\\.nodejs\\node.exe`]: 'MZ',
        [`${v22}\\node.exe`]: 'MZ',
        [`${v22}\\opencode.cmd`]: OPENCODE_NPM_CMD,
        [`${v24}\\node.exe`]: 'MZ',
        [`${v24}\\opencode.cmd`]: OPENCODE_NPM_CMD,
      },
    })

    const fromNodeProbe = await resolveWindowsNvmProxyTarget(`${nvmRoot}\\.nodejs\\opencode.exe`, {
      env: {},
      node: { nodePath: `${nvmRoot}\\.nodejs\\node.exe`, nodeVersion: 'v22.14.0' },
      fs,
      readRegistry: async () => ({ installRoot: null, activeVersion: '24.22.2' }),
    })
    expect(fromNodeProbe).toBe(`${v22}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`)

    // Unrelated nodePath (outside NVM root) must not hijack NVM version selection; registry wins.
    const fromRegistryPartial = await resolveWindowsNvmProxyTarget(
      `${nvmRoot}\\.nodejs\\opencode.exe`,
      {
        env: {},
        node: { nodePath: 'C:\\Program Files\\nodejs\\node.exe', nodeVersion: 'v24.22.2' },
        fs,
        readRegistry: async () => ({
          installRoot: null,
          activeVersion: 'work',
          aliases: ['work=22'],
        }),
      },
    )
    expect(fromRegistryPartial).toBe(`${v22}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`)
  })

  it('resolves custom registry InstallRoot with %ENV% expansion on another drive', async () => {
    const dataRoot = 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm'
    const customV24 = 'D:\\NodeVersions\\installs\\v24.22.2'
    const fs = makeVirtualWinFs({
      files: {
        [`${dataRoot}\\proxy.exe`]: 'MZ',
        [`${dataRoot}\\.shim\\gemini.exe`]: 'MZ',
        [`${customV24}\\node.exe`]: 'MZ',
        [`${customV24}\\gemini.cmd`]: GEMINI_NPM_CMD,
      },
      realpaths: {
        [`${dataRoot}\\.nodejs`]: `${dataRoot}\\.shim`,
      },
    })

    const target = await resolveWindowsNvmProxyTarget(`${dataRoot}\\.nodejs\\gemini.exe`, {
      env: {
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        NVM_STORAGE: 'D:\\NodeVersions',
      },
      fs,
      readRegistry: async () => ({
        installRoot: '%NVM_STORAGE%\\installs',
        activeVersion: '24.22.2',
      }),
    })

    expect(target).toBe(`${customV24}\\node_modules\\@google\\gemini-cli\\dist\\index.js`)
    expect(packageGlobalInstallOf(GEMINI.installs!, target!, 'win32')).toEqual({
      manager: 'npm',
      dir: customV24,
    })
  })

  it('falls back to scanning installs\\v* newest-first when neither nodeProbe nor registry gives ActiveVersion', async () => {
    const nvmRoot = 'C:\\tools\\nvm'
    const v20 = `${nvmRoot}\\installs\\v20.19.0`
    const v24 = `${nvmRoot}\\installs\\v24.22.2`
    const fs = makeVirtualWinFs({
      files: {
        [`${nvmRoot}\\.nodejs\\opencode.exe`]: 'MZ',
        [`${v20}\\opencode.cmd`]: OPENCODE_NPM_CMD,
        [`${v24}\\opencode.cmd`]: OPENCODE_NPM_CMD,
      },
    })

    const target = await resolveWindowsNvmProxyTarget(`${nvmRoot}\\.nodejs\\opencode.exe`, {
      env: {},
      fs,
      readRegistry: async () => null,
    })

    expect(target).toBe(`${v24}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`)
  })

  it('supports Yarn Classic 2-hop .cmd fallback and settings.txt root fallback', async () => {
    const nvmRoot = 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm'
    const yarnBin = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\bin'
    const yarnGlobal = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\Data\\global'
    const yarnFs = makeVirtualWinFs({
      files: {
        [`${nvmRoot}\\proxy.exe`]: 'MZ',
        [`${nvmRoot}\\.nodejs\\opencode.exe`]: 'MZ',
        [`${nvmRoot}\\installs\\v24.22.2\\node.exe`]: 'MZ',
        [`${yarnBin}\\opencode.cmd`]: `@"${yarnGlobal}\\node_modules\\.bin\\opencode.cmd" %*\r\n`,
        [`${yarnGlobal}\\node_modules\\.bin\\opencode.cmd`]:
          '@ECHO off\r\n"%dp0%\\..\\@opencode\\cli\\bin\\opencode.exe" %*\r\n',
      },
    })

    const yarnTarget = await resolveWindowsNvmProxyTarget(`${nvmRoot}\\.nodejs\\opencode.exe`, {
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      node: { nodePath: `${nvmRoot}\\.nodejs\\node.exe`, nodeVersion: 'v24.22.2' },
      fs: yarnFs,
      readRegistry: async () => null,
    })

    expect(yarnTarget).toBe(`${yarnGlobal}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`)
    expect(packageGlobalInstallOf(OPENCODE.installs!, yarnTarget!, 'win32')).toEqual({
      manager: 'yarn',
      dir: yarnGlobal,
    })

    const settingsRoot = 'E:\\legacy-nvm'
    const settingsFs = makeVirtualWinFs({
      files: {
        [`${nvmRoot}\\settings.txt`]: `root: ${settingsRoot}\r\n`,
        [`${nvmRoot}\\.nodejs\\opencode.exe`]: 'MZ',
        [`${settingsRoot}\\v24.22.2\\opencode.cmd`]: OPENCODE_NPM_CMD,
      },
    })
    const fromSettings = await resolveWindowsNvmProxyTarget(`${nvmRoot}\\.nodejs\\opencode.exe`, {
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      fs: settingsFs,
      readRegistry: async () => null,
    })
    expect(fromSettings).toBe(
      `${settingsRoot}\\v24.22.2\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    )
  })

  it('guards against false positives for unrelated .nodejs dirs, symlinks outside .shim, missing active commands, and non-npm shims', async () => {
    // 1. Unrelated .nodejs directory with no NVM markers must never consult registry or match.
    let registryCalled = false
    const randomFs = makeVirtualWinFs({
      files: {
        'C:\\projects\\demo\\.nodejs\\opencode.exe': 'MZ',
        'D:\\nvm\\installs\\v24.22.2\\opencode.cmd': OPENCODE_NPM_CMD,
      },
    })
    expect(
      await resolveWindowsNvmProxyTarget('C:\\projects\\demo\\.nodejs\\opencode.exe', {
        env: {},
        fs: randomFs,
        readRegistry: async () => {
          registryCalled = true
          return { installRoot: 'D:\\nvm\\installs', activeVersion: '24.22.2' }
        },
      }),
    ).toBeNull()
    expect(registryCalled).toBe(false)

    // 2. Symlink inside .nodejs resolving to a standalone binary outside .nodejs/.shim is not a proxy.
    const symlinkFs = makeVirtualWinFs({
      files: {
        'C:\\nvm\\proxy.exe': 'MZ',
        'C:\\nvm\\.nodejs\\opencode.exe': 'MZ',
        'C:\\nvm\\installs\\v24.22.2\\opencode.cmd': OPENCODE_NPM_CMD,
        'C:\\custom\\opencode.exe': 'MZ',
      },
      realpaths: {
        'C:\\nvm\\.nodejs\\opencode.exe': 'C:\\custom\\opencode.exe',
      },
    })
    expect(
      await resolveWindowsNvmProxyTarget('C:\\nvm\\.nodejs\\opencode.exe', {
        env: {},
        fs: symlinkFs,
        readRegistry: async () => null,
      }),
    ).toBeNull()

    // 3. Active Node version exists without opencode -> do not falsely attribute an inactive version.
    const inactiveOnlyFs = makeVirtualWinFs({
      files: {
        'C:\\nvm\\proxy.exe': 'MZ',
        'C:\\nvm\\.nodejs\\opencode.exe': 'MZ',
        'C:\\nvm\\installs\\v24.22.2\\node.exe': 'MZ',
        'C:\\nvm\\installs\\v20.19.0\\opencode.cmd': OPENCODE_NPM_CMD,
      },
    })
    expect(
      await resolveWindowsNvmProxyTarget('C:\\nvm\\.nodejs\\opencode.exe', {
        env: {},
        node: { nodePath: 'C:\\nvm\\.nodejs\\node.exe', nodeVersion: 'v24.22.2' },
        fs: inactiveOnlyFs,
        readRegistry: async () => null,
      }),
    ).toBeNull()

    // 4. Active Node version has a non-npm custom .cmd -> returns its real target (not npm) and does
    // not fall through to an older version's npm shim.
    const customCmdFs = makeVirtualWinFs({
      files: {
        'C:\\nvm\\proxy.exe': 'MZ',
        'C:\\nvm\\.nodejs\\opencode.exe': 'MZ',
        'C:\\nvm\\installs\\v24.22.2\\opencode.cmd':
          '@echo off\r\n"D:\\custom\\opencode.exe" %*\r\n',
        'C:\\nvm\\installs\\v20.19.0\\opencode.cmd': OPENCODE_NPM_CMD,
      },
    })
    const customTarget = await resolveWindowsNvmProxyTarget('C:\\nvm\\.nodejs\\opencode.exe', {
      env: {},
      node: { nodePath: 'C:\\nvm\\.nodejs\\node.exe', nodeVersion: 'v24.22.2' },
      fs: customCmdFs,
      readRegistry: async () => null,
    })
    expect(customTarget).toBe('D:\\custom\\opencode.exe')
    expect(
      installMethodOf(OPENCODE.installs!, customTarget!, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBeNull()
  })
})
