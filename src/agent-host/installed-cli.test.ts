import { describe, expect, it } from 'vitest'
import type { Locale } from '@shared/locale'
import { ANTIGRAVITY } from './agents/antigravity'
import { CLAUDE_CODE } from './agents/claude-code'
import { ZCODE } from './agents/zcode'
import { detectAgent, type DetectContext } from './catalog'
import { currentLocale, setLocale } from './i18n'
import {
  AGY_CLI,
  CLAUDE_CLI,
  CODEX_CLI,
  ZCODE_CLI,
  findInstalledCli,
  packageCli,
  type CliFiles,
} from './installed-cli'
import { zcodeKeyringImportArg } from './zcode/desktop-cli'

const NPM_CLAUDE_CMD = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd'
const NPM_CLAUDE_JS =
  'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'
const NPM_CLAUDE_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '"node.exe"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
].join('\r\n')

function winFs(entries: Record<string, string>): {
  files: CliFiles
  isExecutable(file: string): Promise<boolean>
} {
  const byKey = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    files: {
      isFile: async (file) => byKey.has(file.toLowerCase()),
      realpath: async (file) => file,
      readText: async (file) => {
        const text = byKey.get(file.toLowerCase())
        if (text === undefined) throw new Error(`ENOENT: ${file}`)
        return text
      },
    },
    isExecutable: async (file) => byKey.has(file.toLowerCase()),
  }
}

function winDetectContext(
  entries: Record<string, string>,
  overrides: Partial<DetectContext> = {},
): DetectContext {
  const { files, isExecutable } = winFs(entries)
  return {
    platform: 'win32',
    env: {
      PATH: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: 'C:\\Users\\alice',
    },
    nodeRuntime: { command: 'C:\\Program Files\\nodejs\\node.exe', env: {} },
    binaryOverride: null,
    node: {
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      nodeVersion: '22.19.0',
      npmPath: 'C:\\Program Files\\nodejs\\npm.cmd',
    },
    adaptersDir: 'C:\\Users\\alice\\.kettu\\harnesses',
    versions: { wanted: '0.3.314', floor: true },
    isExecutable,
    isDesktopApp: async () => false,
    installed: async () => [],
    cliFiles: files,
    probeCli: async () => ({ version: '2.1.60' }),
    ...overrides,
  }
}

async function withLocale<T>(locale: Locale, run: () => Promise<T>): Promise<T> {
  const previous = currentLocale() as Locale
  setLocale(locale)
  try {
    return await run()
  } finally {
    setLocale(previous)
  }
}

describe('findInstalledCli on Windows', () => {
  it('flags npm claude.cmd wrapping cli.js as an unsupported windows-shim', async () => {
    const { files, isExecutable } = winFs({
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
    })

    const found = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: 'C:\\Users\\alice',
      },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '2.1.60' }),
    })

    expect(found?.installed).toEqual({
      path: NPM_CLAUDE_CMD,
      version: null,
      variable: null,
      problem: { kind: 'unsupported', reason: 'windows-shim' },
    })
  })

  it('flags .bat shims and explicit binaryOverride .cmd shims for native-exe CLIs', async () => {
    const batPath = 'C:\\tools\\claude.bat'
    const { files, isExecutable } = winFs({
      [batPath]: '@echo off\r\nnode "%~dp0\\cli.js" %*\r\n',
      'C:\\tools\\cli.js': '// cli',
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
    })

    const fromBat = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: { PATH: 'C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '2.1.60' }),
    })
    expect(fromBat?.installed.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })

    const fromOverride = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      binaryOverride: NPM_CLAUDE_CMD,
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '2.1.60' }),
    })
    expect(fromOverride?.installed.problem).toEqual({
      kind: 'unsupported',
      reason: 'windows-shim',
    })
  })

  it('skips npm claude.cmd when a native claude.exe is available in .local\\bin', async () => {
    const nativeExe = 'C:\\Users\\alice\\.local\\bin\\claude.exe'
    const { files, isExecutable } = winFs({
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
      [nativeExe]: 'MZ',
    })

    const found = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: 'C:\\Users\\alice',
      },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '2.1.60' }),
    })

    expect(found?.installed).toEqual({
      path: nativeExe,
      version: '2.1.60',
      variable: null,
      problem: null,
    })
  })

  it('accepts a .cmd shim that unwraps to a native claude.exe', async () => {
    const scoopShim = 'C:\\Users\\alice\\scoop\\shims\\claude.cmd'
    const scoopExe = 'C:\\Users\\alice\\scoop\\apps\\claude\\current\\claude.exe'
    const { files, isExecutable } = winFs({
      [scoopShim]: `@"${scoopExe}" %*\r\n`,
      [scoopExe]: 'MZ',
    })

    const found = await findInstalledCli(CLAUDE_CLI, {
      platform: 'win32',
      env: { PATH: 'C:\\Users\\alice\\scoop\\shims', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '2.1.60' }),
    })

    expect(found?.installed).toEqual({
      path: scoopExe,
      version: '2.1.60',
      variable: null,
      problem: null,
    })
  })

  it('marks windows-shim only for native-exe CLIs and keeps generic unsupported for script CLIs', async () => {
    const codexCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd'
    const agyCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.cmd'
    const dshCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\dsh.cmd'
    const { files, isExecutable } = winFs({
      [codexCmd]: '"node.exe" "%dp0%\\codex-wrapper.js" %*',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex-wrapper.js': '// wrapper',
      [agyCmd]: '"node.exe" "%dp0%\\agy.js" %*',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.js': '// agy',
      [dshCmd]: '"node.exe" "%dp0%\\dsh.js" %*',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\dsh.js': '// dsh',
    })
    const baseCtx = {
      platform: 'win32' as const,
      env: {
        PATH: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      node: { nodePath: null },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '1.0.0' }),
    }

    const codex = await findInstalledCli(CODEX_CLI, baseCtx)
    const agy = await findInstalledCli(AGY_CLI, baseCtx)
    const dsh = await findInstalledCli(packageCli('dsh'), baseCtx)

    expect(codex?.installed.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
    expect(agy?.installed.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
    expect(dsh?.installed.problem).toEqual({ kind: 'unsupported' })
  })
})

describe('detectAgent Windows shim diagnostics and bilingual guidance', () => {
  it('returns English and zh-CN native claude.exe guidance when npm claude.cmd is found', async () => {
    const entries = {
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
    }

    const en = await withLocale('en', () => detectAgent(CLAUDE_CODE, winDetectContext(entries)))
    expect(en.state).toBe('not-installed')
    if (en.state !== 'available') {
      expect(en.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(en.detail).toContain(NPM_CLAUDE_CMD)
      expect(en.detail).toContain('`claude.exe`')
      expect(en.detail).toContain('`winget install Anthropic.ClaudeCode`')
      expect(en.detail).toContain('`irm https://claude.ai/install.ps1 | iex`')
      expect(en.detail).toContain('Settings › Harnesses')
      expect(en.reason).toEqual({
        kind: 'cannot-run',
        why: `${NPM_CLAUDE_CMD} is a Windows script shim; Windows requires native claude.exe`,
      })
    }

    const zh = await withLocale('zh-CN', () => detectAgent(CLAUDE_CODE, winDetectContext(entries)))
    expect(zh.state).toBe('not-installed')
    if (zh.state !== 'available') {
      expect(zh.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(zh.detail).toContain(NPM_CLAUDE_CMD)
      expect(zh.detail).toContain('`claude.exe`')
      expect(zh.detail).toContain('`winget install Anthropic.ClaudeCode`')
      expect(zh.detail).toContain('`irm https://claude.ai/install.ps1 | iex`')
      expect(zh.detail).toContain('「设置 › Harness」')
      expect(zh.reason).toEqual({
        kind: 'cannot-run',
        why: `${NPM_CLAUDE_CMD} 是 Windows 脚本垫片，Windows 下需要原生版 claude.exe`,
      })
    }
  })

  it('returns the same native claude.exe guidance when binaryOverride points to claude.cmd', async () => {
    const entries = {
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
    }

    const detected = await withLocale('en', () =>
      detectAgent(
        CLAUDE_CODE,
        winDetectContext(entries, {
          env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          binaryOverride: NPM_CLAUDE_CMD,
        }),
      ),
    )

    expect(detected.state).toBe('not-installed')
    if (detected.state !== 'available') {
      expect(detected.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(detected.detail).toContain('`winget install Anthropic.ClaudeCode`')
      expect(detected.detail).toContain('`irm https://claude.ai/install.ps1 | iex`')
    }
  })

  it('falls back to generic native-exe guidance when a native CLI defines neither winget nor scriptWin', async () => {
    const agyCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.cmd'
    const entries = {
      [agyCmd]: '"node.exe" "%dp0%\\agy.js" %*',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.js': '// agy',
    }

    const en = await withLocale('en', () => detectAgent(ANTIGRAVITY, winDetectContext(entries)))
    expect(en.state).toBe('not-installed')
    if (en.state !== 'available') {
      expect(en.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(en.detail).toContain(agyCmd)
      expect(en.detail).toContain('`agy.exe`')
      expect(en.detail).toContain('Settings › Harnesses')
      expect(en.detail).not.toContain('Anthropic.ClaudeCode')
    }

    const zh = await withLocale('zh-CN', () => detectAgent(ANTIGRAVITY, winDetectContext(entries)))
    expect(zh.state).toBe('not-installed')
    if (zh.state !== 'available') {
      expect(zh.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(zh.detail).toContain(agyCmd)
      expect(zh.detail).toContain('`agy.exe`')
      expect(zh.detail).toContain('「设置 › Harness」')
      expect(zh.detail).not.toContain('Anthropic.ClaudeCode')
    }
  })

  it('formats winget-only and scriptWin-only Windows shim guidance accurately', async () => {
    const entries = {
      [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM,
      [NPM_CLAUDE_JS]: '// cli.js',
    }

    const wingetOnly = {
      ...CLAUDE_CODE,
      installs: { winget: 'Anthropic.ClaudeCode' },
    }
    const scriptOnly = {
      ...CLAUDE_CODE,
      installs: { scriptWin: 'https://claude.ai/install.ps1' },
    }

    const enWinget = await withLocale('en', () =>
      detectAgent(wingetOnly, winDetectContext(entries)),
    )
    expect(enWinget.state).toBe('not-installed')
    if (enWinget.state !== 'available') {
      expect(enWinget.detail).toContain('`winget install Anthropic.ClaudeCode`')
      expect(enWinget.detail).not.toContain('install.ps1')
    }

    const zhScript = await withLocale('zh-CN', () =>
      detectAgent(scriptOnly, winDetectContext(entries)),
    )
    expect(zhScript.state).toBe('not-installed')
    if (zhScript.state !== 'available') {
      expect(zhScript.detail).toContain('`irm https://claude.ai/install.ps1 | iex`')
      expect(zhScript.detail).not.toContain('winget')
    }
  })
})

describe('ZCode Desktop bundled CLI runnerArgs threading', () => {
  const cliPath = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
  const helperPath =
    '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper'
  const asarPath = '/Applications/ZCode.app/Contents/Resources/app.asar'
  const expectedKeyring =
    '/Applications/ZCode.app/Contents/Resources/app.asar/node_modules/@napi-rs/keyring/index.js'
  const expectedImportArg = zcodeKeyringImportArg(expectedKeyring)

  function macFiles(paths: readonly string[]): {
    files: CliFiles
    isExecutable(file: string): Promise<boolean>
  } {
    const present = new Set(paths)
    return {
      files: {
        isFile: async (file) => present.has(file),
        realpath: async (file) => file,
        readText: async () => '',
      },
      isExecutable: async (file) => present.has(file),
    }
  }

  it('threads runnerArgs ahead of zcode.cjs in findInstalledCli, ZCODE_EXECUTABLE, and detectAgent (auto & binaryOverride)', async () => {
    const { files, isExecutable } = macFiles([cliPath, helperPath, asarPath])
    const probed: Array<{ program: string; words?: readonly string[] }> = []
    const probe = async (
      program: string,
      _env: Record<string, string | undefined>,
      words?: readonly string[],
    ) => {
      probed.push({ program, words })
      return { version: '0.18.0' }
    }

    const foundAuto = await findInstalledCli(ZCODE_CLI, {
      platform: 'darwin',
      env: { PATH: '', HOME: '/Users/alice' },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe,
    })
    expect(foundAuto?.runner).toBe(helperPath)
    expect(foundAuto?.runnerArgs).toEqual([expectedImportArg])
    expect(probed.at(-1)).toEqual({
      program: helperPath,
      words: [expectedImportArg, cliPath],
    })

    const foundEnv = await findInstalledCli(ZCODE_CLI, {
      platform: 'darwin',
      env: { PATH: '', HOME: '/Users/alice', ZCODE_EXECUTABLE: cliPath },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe,
    })
    expect(foundEnv?.runner).toBe(helperPath)
    expect(foundEnv?.runnerArgs).toEqual([expectedImportArg])
    expect(probed.at(-1)).toEqual({
      program: helperPath,
      words: [expectedImportArg, cliPath],
    })

    const baseCtx: DetectContext = {
      platform: 'darwin',
      env: { PATH: '', HOME: '/Users/alice' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: { nodePath: '/usr/local/bin/node', nodeVersion: '24.0.0', npmPath: null },
      adaptersDir: '/Users/alice/.kettu/agents',
      versions: null,
      isExecutable,
      isDesktopApp: async () => false,
      cliFiles: files,
      probeCli: probe,
    }

    const detectedAuto = await detectAgent(ZCODE, baseCtx)
    expect(detectedAuto.state).toBe('available')
    if (detectedAuto.state === 'available') {
      expect(detectedAuto.spec?.command).toBe(helperPath)
      expect(detectedAuto.spec?.args).toEqual([expectedImportArg, cliPath])
      expect(detectedAuto.spec?.display.args).toEqual([expectedImportArg, cliPath])
    }

    const detectedOverride = await detectAgent(ZCODE, { ...baseCtx, binaryOverride: cliPath })
    expect(detectedOverride.state).toBe('available')
    if (detectedOverride.state === 'available') {
      expect(detectedOverride.spec?.command).toBe(helperPath)
      expect(detectedOverride.spec?.args).toEqual([expectedImportArg, cliPath])
      expect(detectedOverride.spec?.display.args).toEqual([expectedImportArg, cliPath])
    }
    expect(probed.at(-1)).toEqual({
      program: helperPath,
      words: [expectedImportArg, cliPath],
    })
  })
})
