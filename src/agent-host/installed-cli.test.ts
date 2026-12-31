import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Locale } from '@shared/locale'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { ANTIGRAVITY } from './agents/antigravity'
import { AUTOHAND } from './agents/autohand'
import { CLAUDE_CODE } from './agents/claude-code'
import { CLINE } from './agents/cline'
import { CODEX } from './agents/codex'
import { DEEPSEEK } from './agents/deepseek'
import { KIMI } from './agents/kimi'
import { MINIMAX } from './agents/minimax'
import { OMP } from './agents/omp'
import { OPENCODE } from './agents/opencode'
import { PI } from './agents/pi'
import { ZCODE } from './agents/zcode'
import { detectAgent, type DetectContext } from './catalog'
import {
  commandOf,
  locateChosen,
  packagedPaths,
  packagedProgram,
  parseInstalledPackages,
  type FileState,
  type InstalledPackage,
} from './chosen-program'
import { HostedRun } from './hosted-run'
import { BUNDLED, acceptsVersion } from './harness-versions'
import { ZCodeConnection } from './zcode/connection'
import { currentLocale, setLocale } from './i18n'
import {
  AGY_CLI,
  CLAUDE_CLI,
  CLAUDE_INIT_PROBE_ARGS,
  CLAUDE_INIT_REQUEST_ID,
  CODEX_CLI,
  CliVersions,
  ZCODE_CLI,
  asarArchiveOf,
  electronCmdShim,
  findInstalledCli,
  packageCli,
  parseClaudeCodeVersion,
  parseClaudeInitLine,
  parseClaudeInitVersion,
  shimTarget,
  type CliFiles,
} from './installed-cli'
import { TextRing } from './ring'
import { tempFolder } from './testing/temp'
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

  it('names the npm update only for the claude.cmd npm wrote in its global folder (#10734)', async () => {
    const command =
      "`npm install -g --prefix C:\\Users\\alice\\AppData\\Roaming\\npm '@anthropic-ai/claude-code@latest'`"
    const detail = async (entries: Record<string, string>, override: string | null = null) => {
      const found = await detectAgent(
        CLAUDE_CODE,
        winDetectContext(entries, { binaryOverride: override }),
      )
      return found.state === 'available' ? null : found.detail
    }
    const npm = { [NPM_CLAUDE_CMD]: NPM_CLAUDE_SHIM, [NPM_CLAUDE_JS]: '// cli.js' }
    for (const locale of ['en', 'zh-CN'] as const) {
      expect(await withLocale(locale, () => detail(npm))).toContain(command)
      expect(await withLocale(locale, () => detail(npm, NPM_CLAUDE_CMD))).toContain(command)
    }

    // A script of the user's own that starts npm's copy, and a copy in a project.
    const own = 'C:\\tools\\claude.cmd'
    const project = 'C:\\work\\app\\node_modules\\.bin\\claude.cmd'
    const script = 'C:\\work\\app\\node_modules\\@anthropic-ai\\claude-code\\cli.js'
    for (const [shim, entries] of [
      [own, { [own]: `@node "${NPM_CLAUDE_JS}" %*`, [NPM_CLAUDE_JS]: '// cli.js' }],
      [
        project,
        {
          [project]: '"node.exe"  "%~dp0\\..\\@anthropic-ai\\claude-code\\cli.js" %*',
          [script]: '// cli.js',
        },
      ],
    ] as const) {
      const said = await withLocale('en', () => detail(entries, shim))
      expect(said).toContain('Windows script shim')
      expect(said).not.toContain('npm install')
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

function makeProgramRun(overrides: Partial<ProgramRun> = {}): ProgramRun {
  const output = new TextRing(4096)
  if (overrides.stdout) output.push(overrides.stdout)
  return {
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    output,
    stdout: '',
    ...overrides,
  }
}

function claudeInitResponse(version?: string, requestId: string = CLAUDE_INIT_REQUEST_ID): string {
  return `${JSON.stringify({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        commands: [],
        models: [],
        ...(version !== undefined ? { claude_code_version: version } : {}),
      },
    },
  })}\n`
}

describe('Claude Code custom launcher version detection (#6311)', () => {
  it('distinguishes official Claude Code --version lines from custom launcher outputs', () => {
    expect(parseClaudeCodeVersion('2.1.348 (Claude Code)\n')).toBe('2.1.348')
    expect(parseClaudeCodeVersion('v2.1.50-rc.1 (Claude Code)\r\n')).toBe('2.1.50-rc.1')
    expect(parseClaudeCodeVersion('notice\n2.1.40 (Claude Code)\n')).toBe('2.1.40')

    expect(parseClaudeCodeVersion('1.9.0\n')).toBeNull()
    expect(parseClaudeCodeVersion('launcher 1.9.0\n')).toBeNull()
    expect(parseClaudeCodeVersion('launcher 1.9.0 (Claude Code wrapper)\n')).toBeNull()
    expect(parseClaudeCodeVersion('Claude Code Proxy 3.0.0\n')).toBeNull()
    expect(parseClaudeCodeVersion('git version 2.47.0\n')).toBeNull()
  })

  it('parses claude_code_version from control_response and system/init stream-json lines', () => {
    expect(parseClaudeInitLine('[proxy] listening on 127.0.0.1:8080')).toBeNull()
    expect(parseClaudeInitLine(claudeInitResponse('2.1.348'))).toEqual({
      kind: 'version',
      version: '2.1.348',
    })
    expect(parseClaudeInitLine(claudeInitResponse('2.1.348', 'other-request'))).toBeNull()
    expect(parseClaudeInitLine(claudeInitResponse())).toEqual({ kind: 'error', reason: '' })
    expect(
      parseClaudeInitLine(
        JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: CLAUDE_INIT_REQUEST_ID,
            error: 'backend failed',
          },
        }),
      ),
    ).toEqual({ kind: 'error', reason: 'backend failed' })
    expect(
      parseClaudeInitLine(
        JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.1.60' }),
      ),
    ).toEqual({ kind: 'version', version: '2.1.60' })
    expect(parseClaudeInitVersion(`[launcher] ready\r\n${claudeInitResponse('2.1.348')}`)).toBe(
      '2.1.348',
    )
  })

  it('uses the fast --version path for official Claude Code (both current and too-old)', async () => {
    const claudeExe = 'C:\\Users\\alice\\.local\\bin\\claude.exe'
    const calls: string[][] = []
    let stdout = '2.1.348 (Claude Code)\n'
    const versions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 100, mtimeMs: 1 }),
      isDesktopApp: async () => false,
      run: async (options) => {
        calls.push([...options.args])
        return makeProgramRun({ stdout })
      },
    })

    const ok = await detectAgent(
      CLAUDE_CODE,
      winDetectContext(
        { [claudeExe]: 'MZ' },
        {
          binaryOverride: claudeExe,
          probeCli: (program, env, words, options) => versions.probe(program, env, words, options),
        },
      ),
    )
    expect(ok.state).toBe('available')
    if (ok.state === 'available') {
      expect(ok.cli).toEqual({ path: claudeExe, version: '2.1.348', variable: null, problem: null })
      expect(ok.cliCustomLauncher).toBeUndefined()
    }
    expect(calls).toEqual([['--version']])

    versions.clear()
    calls.length = 0
    stdout = '2.1.40 (Claude Code)\n'

    const tooOld = await detectAgent(
      CLAUDE_CODE,
      winDetectContext(
        { [claudeExe]: 'MZ' },
        {
          binaryOverride: claudeExe,
          probeCli: (program, env, words, options) => versions.probe(program, env, words, options),
        },
      ),
    )
    expect(tooOld.state).toBe('not-installed')
    if (tooOld.state !== 'available') {
      expect(tooOld.reason).toEqual({ kind: 'too-old', minimum: '2.1.50', installed: '2.1.40' })
      expect(tooOld.cli).toEqual({
        path: claudeExe,
        version: '2.1.40',
        variable: null,
        problem: { kind: 'too-old', minimum: '2.1.50' },
      })
      expect(tooOld.cliCustomLauncher).toBeUndefined()
    }
    expect(calls).toEqual([['--version']])
  })

  it('resolves the real Claude Code version via initialize handshake when a custom launcher prints a low wrapper version', async () => {
    const launcherExe = 'C:\\Tools\\custom-launcher.exe'
    const seenCalls: Array<{ args: readonly string[]; keepStdinOpen?: boolean; input?: string }> =
      []
    const versions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 200, mtimeMs: 2 }),
      isDesktopApp: async () => false,
      run: async (options: ProgramOptions) => {
        seenCalls.push({
          args: options.args,
          keepStdinOpen: options.keepStdinOpen,
          input: options.input,
        })
        if (options.args[0] === '--version') {
          return makeProgramRun({ stdout: '1.9.0\n' })
        }
        expect(options.args).toEqual([...CLAUDE_INIT_PROBE_ARGS])
        expect(options.keepStdinOpen).toBe(true)
        // Simulate banner text and chunked JSON arriving across multiple stdout reads.
        const payload = `[launcher] starting proxy\r\n${claudeInitResponse('2.1.348')}`
        const mid = Math.floor(payload.length / 2)
        options.onStdout?.(payload.slice(0, mid))
        expect(options.signal?.aborted).toBe(false)
        options.onStdout?.(payload.slice(mid))
        expect(options.signal?.aborted).toBe(true)
        return makeProgramRun({ code: null, aborted: true, stdout: payload })
      },
    })

    const detected = await detectAgent(
      CLAUDE_CODE,
      winDetectContext(
        { [launcherExe]: 'MZ' },
        {
          env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
          binaryOverride: launcherExe,
          probeCli: (program, env, words, options) => versions.probe(program, env, words, options),
        },
      ),
    )

    expect(detected.state).toBe('available')
    if (detected.state === 'available') {
      expect(detected.cli).toEqual({
        path: launcherExe,
        version: '2.1.348',
        variable: null,
        problem: null,
      })
      expect(detected.cliCustomLauncher).toBe(true)
    }
    expect(seenCalls.map((call) => call.args)).toEqual([['--version'], [...CLAUDE_INIT_PROBE_ARGS]])
  })

  it('still blocks a custom launcher as too-old when the real Claude Code behind it is below 2.1.50 (even if the wrapper version is higher)', async () => {
    const launcherExe = 'C:\\Tools\\custom-launcher.exe'
    for (const wrapperVersion of ['1.9.0', '5.0.0']) {
      const versions = new CliVersions({
        platform: 'win32',
        stat: async () => ({ size: 300, mtimeMs: 3 }),
        isDesktopApp: async () => false,
        run: async (options) => {
          if (options.args[0] === '--version') {
            return makeProgramRun({ stdout: `${wrapperVersion}\n` })
          }
          return makeProgramRun({ stdout: claudeInitResponse('2.1.40') })
        },
      })

      const detected = await detectAgent(
        CLAUDE_CODE,
        winDetectContext(
          { [launcherExe]: 'MZ' },
          {
            binaryOverride: launcherExe,
            probeCli: (program, env, words, options) =>
              versions.probe(program, env, words, options),
          },
        ),
      )

      expect(detected.state).toBe('not-installed')
      if (detected.state !== 'available') {
        expect(detected.reason).toEqual({
          kind: 'too-old',
          minimum: '2.1.50',
          installed: '2.1.40',
        })
        expect(detected.cli).toEqual({
          path: launcherExe,
          version: '2.1.40',
          variable: null,
          problem: { kind: 'too-old', minimum: '2.1.50' },
        })
        expect(detected.cliCustomLauncher).toBe(true)
      }
    }
  })

  it('falls back to cli --version when initialize handshake fails or omits claude_code_version, requiring official Claude Code output', async () => {
    const launcherExe = 'C:\\Tools\\custom-launcher.exe'

    // 1. Handshake omits claude_code_version, `cli --version` returns official 2.1.348 -> accepted.
    const okVersions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 400, mtimeMs: 4 }),
      isDesktopApp: async () => false,
      run: async (options) => {
        if (options.args[0] === '--version') return makeProgramRun({ code: 1 })
        if (options.args[0] === 'cli' && options.args[1] === '--version') {
          return makeProgramRun({ stdout: '2.1.348 (Claude Code)\n' })
        }
        options.onStdout?.(claudeInitResponse())
        return makeProgramRun({ code: null, aborted: true, stdout: claudeInitResponse() })
      },
    })
    const ok = await okVersions.probe(launcherExe, {}, [], { strategy: 'claude-code' })
    expect(ok).toEqual({ version: '2.1.348', customLauncher: true })

    // 2. Handshake fails, `cli --version` returns official 2.1.40 -> detected as 2.1.40 (blocked as too-old).
    const oldVersions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 401, mtimeMs: 4 }),
      isDesktopApp: async () => false,
      run: async (options) => {
        if (options.args[0] === '--version') return makeProgramRun({ stdout: '1.9.0\n' })
        if (options.args[0] === 'cli' && options.args[1] === '--version') {
          return makeProgramRun({ stdout: '2.1.40 (Claude Code)\n' })
        }
        return makeProgramRun({ code: 1, stdout: '' })
      },
    })
    const old = await detectAgent(
      CLAUDE_CODE,
      winDetectContext(
        { [launcherExe]: 'MZ' },
        {
          binaryOverride: launcherExe,
          probeCli: (program, env, words, options) =>
            oldVersions.probe(program, env, words, options),
        },
      ),
    )
    expect(old.state).toBe('not-installed')
    if (old.state !== 'available') {
      expect(old.reason).toEqual({ kind: 'too-old', minimum: '2.1.50', installed: '2.1.40' })
      expect(old.cliCustomLauncher).toBe(true)
    }

    // 3. Unrelated binary (`git version 2.47.0`) fails handshake and ignores `cli` -> rejected instead of falsely passing.
    const unrelatedVersions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 402, mtimeMs: 4 }),
      isDesktopApp: async () => false,
      run: async (options) => {
        if (options.args[0] === '--version')
          return makeProgramRun({ stdout: 'git version 2.47.0\n' })
        if (options.args[0] === 'cli') return makeProgramRun({ stdout: 'git version 2.47.0\n' })
        const out = new TextRing(1024)
        out.push("error: unknown option '--output-format'\n")
        return makeProgramRun({ code: 129, output: out })
      },
    })
    const unrelated = await unrelatedVersions.probe(launcherExe, {}, [], {
      strategy: 'claude-code',
    })
    expect('error' in unrelated).toBe(true)
    if ('error' in unrelated) {
      expect(unrelated.error).toContain('unknown option')
    }
  })

  it('retries once on transient initialize timeout and terminates a real streaming launcher cleanly', async () => {
    const launcher = 'C:\\Tools\\custom-launcher.exe'
    let initAttempts = 0
    const versions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 500, mtimeMs: 5 }),
      isDesktopApp: async () => false,
      run: async (options) => {
        if (options.args[0] === '--version') return makeProgramRun({ stdout: '1.9.0\n' })
        if (options.args[0] === 'cli') return makeProgramRun({ code: 1 })
        initAttempts += 1
        if (initAttempts === 1) {
          return makeProgramRun({ code: null, timedOut: true })
        }
        return makeProgramRun({ stdout: claudeInitResponse('2.1.348') })
      },
    })

    const retried = await versions.probe(launcher, {}, [], { strategy: 'claude-code' })
    expect(retried).toEqual({ version: '2.1.348', customLauncher: true })
    expect(initAttempts).toBe(2)

    if (process.platform === 'win32') return
    const dir = await tempFolder('kettu-claude-launcher-probe-')
    const script = path.join(dir, 'custom-launcher')
    const wrapperSource = [
      `#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      "if (args[0] === '--version') { console.log('1.9.0'); process.exit(0); }",
      "let buf = '';",
      "process.stdin.setEncoding('utf8').on('data', (chunk) => {",
      '  buf += chunk;',
      "  if (!buf.includes('\\n')) return;",
      '  const req = JSON.parse(buf.trim());',
      '  process.stdout.write(JSON.stringify({',
      "    type: 'control_response',",
      '    response: {',
      "      subtype: 'success',",
      '      request_id: req.request_id,',
      "      response: { claude_code_version: '2.1.348' },",
      '    },',
      "  }) + '\\n');",
      '});',
      // Stay alive until the probe aborts/closes stdin so we verify clean early termination.
      'setInterval(() => {}, 60000);',
    ].join('\n')
    await writeFile(script, `${wrapperSource}\n`, 'utf8')
    await chmod(script, 0o755)

    const realVersions = new CliVersions({
      platform: process.platform === 'darwin' ? 'darwin' : 'linux',
      timeoutMs: 5_000,
      isDesktopApp: async () => false,
    })
    const probed = await realVersions.probe(script, { PATH: process.env.PATH }, [], {
      strategy: 'claude-code',
    })
    expect(probed).toEqual({ version: '2.1.348', customLauncher: true })
  })
})

describe('CODEX Windows npm shim, hoisted/stale platform packages, and standalone fallback (#6413)', () => {
  const npmRoot = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
  const codexCmd = `${npmRoot}\\codex.cmd`
  const codexPkgRoot = `${npmRoot}\\node_modules\\@openai\\codex`
  const codexJs = `${codexPkgRoot}\\bin\\codex.js`
  const nestedPkg = `${codexPkgRoot}\\node_modules\\@openai\\codex-win32-x64`
  const nestedExe = `${nestedPkg}\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe`
  const hoistedPkg = `${npmRoot}\\node_modules\\@openai\\codex-win32-x64`
  const hoistedExe = `${hoistedPkg}\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe`
  const codexShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '"node.exe"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ].join('\r\n')

  it('parses %~dp0 shims with or without separator and forward slashes', () => {
    expect(shimTarget('"%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*', codexCmd)).toBe(
      codexJs,
    )
    expect(shimTarget('"%DP0%/node_modules/@openai/codex/bin/codex.js" %*', codexCmd)).toBe(codexJs)
    expect(shimTarget('"%dp0%"', codexCmd)).toBeNull()
  })

  it('resolves npm codex.cmd to nested or hoisted codex.exe and bypasses stale nested package.json', async () => {
    const { files, isExecutable } = winFs({
      [codexCmd]: '"node.exe" "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*',
      [codexJs]: '// codex.js',
      // Stale nested optional package left without codex.exe after a broken update; hoisted copy has it.
      [`${nestedPkg}\\package.json`]: '{"name":"@openai/codex-win32-x64"}',
      [`${hoistedPkg}\\package.json`]: '{"name":"@openai/codex-win32-x64"}',
      [hoistedExe]: 'MZ',
    })

    const found = await findInstalledCli(CODEX_CLI, {
      platform: 'win32',
      env: { PATH: npmRoot, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '0.178.0' }),
    })

    expect(found).toEqual({
      installed: { path: hoistedExe, version: '0.178.0', variable: null, problem: null },
      env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: codexPkgRoot },
    })
  })

  it('skips a broken npm codex.cmd when standalone codex.exe exists in .codex\\packages\\standalone', async () => {
    const standaloneExe = 'C:\\Users\\alice\\.codex\\packages\\standalone\\current\\bin\\codex.exe'
    const { files, isExecutable } = winFs({
      [codexCmd]: codexShim,
      [codexJs]: '// codex.js (missing @openai/codex-win32-x64)',
      [standaloneExe]: 'MZ',
    })

    const found = await findInstalledCli(CODEX_CLI, {
      platform: 'win32',
      env: {
        PATH: npmRoot,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: 'C:\\Users\\alice',
      },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe: async () => ({ version: '0.178.0' }),
    })

    expect(found?.installed).toEqual({
      path: standaloneExe,
      version: '0.178.0',
      variable: null,
      problem: null,
    })
  })

  it('includes the PowerShell installer command in bilingual windows-shim guidance for broken npm codex.cmd', async () => {
    const entries = {
      [codexCmd]: codexShim,
      [codexJs]: '// codex.js (missing codex.exe)',
    }

    const en = await withLocale('en', () =>
      detectAgent(
        CODEX,
        winDetectContext(entries, { probeCli: async () => ({ version: '0.178.0' }) }),
      ),
    )
    expect(en.state).toBe('not-installed')
    if (en.state !== 'available') {
      expect(en.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(en.detail).toContain('`irm https://chatgpt.com/codex/install.ps1 | iex`')
      expect(en.detail).toContain('`codex.exe`')
    }

    const zh = await withLocale('zh-CN', () =>
      detectAgent(
        CODEX,
        winDetectContext(entries, { probeCli: async () => ({ version: '0.178.0' }) }),
      ),
    )
    expect(zh.state).toBe('not-installed')
    if (zh.state !== 'available') {
      expect(zh.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(zh.detail).toContain('`irm https://chatgpt.com/codex/install.ps1 | iex`')
      expect(zh.detail).toContain('`codex.exe`')
    }
  })

  it('unwraps binaryOverride codex.cmd / codex.js to native codex.exe and rejects broken codex.cmd overrides', async () => {
    const workingEntries = {
      [codexCmd]: codexShim,
      [codexJs]: '// codex.js',
      [`${nestedPkg}\\package.json`]: '{"name":"@openai/codex-win32-x64"}',
      [nestedExe]: 'MZ',
    }
    for (const override of [codexCmd, codexJs]) {
      const detected = await detectAgent(
        CODEX,
        winDetectContext(workingEntries, {
          env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
          binaryOverride: override,
          probeCli: async () => ({ version: '0.178.0' }),
        }),
      )
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.spec?.command).toBe(nestedExe)
        expect(detected.spec?.shell).toBe(false)
        expect(detected.spec?.env).toMatchObject({
          CODEX_MANAGED_BY_NPM: '1',
          CODEX_MANAGED_PACKAGE_ROOT: codexPkgRoot,
        })
        expect(detected.cli?.path).toBe(nestedExe)
      }
    }

    const brokenOverride = await withLocale('en', () =>
      detectAgent(
        CODEX,
        winDetectContext(
          { [codexCmd]: codexShim, [codexJs]: '// missing native binary' },
          {
            env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
            binaryOverride: codexCmd,
            probeCli: async () => ({ version: '0.178.0' }),
          },
        ),
      ),
    )
    expect(brokenOverride.state).toBe('not-installed')
    if (brokenOverride.state !== 'available') {
      expect(brokenOverride.cli?.problem).toEqual({ kind: 'unsupported', reason: 'windows-shim' })
      expect(brokenOverride.detail).toContain('`irm https://chatgpt.com/codex/install.ps1 | iex`')
    }
  })
})

describe('DeepSeek Harness v0.2/v0.3 compatibility and Windows Desktop dsh.cmd', () => {
  const dshDir = 'E:\\Softw\\dsh\\resources\\runtime\\cli\\bin'
  const dshCmd = `${dshDir}\\dsh.cmd`
  const dshExe = 'E:\\Softw\\dsh\\DeepSeek Harness.exe'
  const dshAsar = 'E:\\Softw\\dsh\\resources\\app.asar'
  const dshCliJs = `${dshAsar}\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js`

  const relativeDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0\\..\\..\\..\\..\\DeepSeek Harness.exe" "%~dp0\\..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  ].join('\r\n')

  const absoluteDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"${dshExe}" "${dshCliJs}" %*`,
  ].join('\r\n')

  const forVarDesktopShim = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'for %%I in ("%~dp0\\..\\..\\..\\..") do set "APP_DIR=%%~fI"',
    '"%APP_DIR%\\DeepSeek Harness.exe" "%APP_DIR%\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  ].join('\r\n')

  it('extracts .asar archive paths and parses ELECTRON_RUN_AS_NODE .cmd shims', () => {
    expect(asarArchiveOf(dshCliJs, 'win32')).toBe(dshAsar)
    expect(asarArchiveOf(dshAsar, 'win32')).toBeNull()
    expect(
      asarArchiveOf('/Applications/DeepSeek.app/Contents/Resources/app.asar/cli.js', 'darwin'),
    ).toBe('/Applications/DeepSeek.app/Contents/Resources/app.asar')
    expect(asarArchiveOf('/usr/local/bin/dsh', 'darwin')).toBeNull()

    for (const shimText of [relativeDesktopShim, absoluteDesktopShim, forVarDesktopShim]) {
      expect(electronCmdShim(shimText, dshCmd)).toEqual({
        path: dshCliJs,
        runner: dshExe,
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
    }

    // Without ELECTRON_RUN_AS_NODE=1, a generic wrapper is not treated as an Electron shim.
    expect(electronCmdShim(`@echo off\r\n"${dshExe}" "${dshCliJs}" %*\r\n`, dshCmd)).toBeNull()
  })

  it('stats the enclosing .asar archive in CliVersions.probe for packed Electron scripts', async () => {
    const statCalls: string[] = []
    const runCalls: ProgramOptions[] = []
    const versions = new CliVersions({
      platform: 'win32',
      stat: async (file) => {
        statCalls.push(file)
        return file === dshAsar ? { size: 4096, mtimeMs: 1234 } : null
      },
      run: async (options): Promise<ProgramRun> => {
        runCalls.push(options)
        return {
          code: 0,
          signal: null,
          stdout: '0.3.0-rc.2\n',
          output: new TextRing(1024),
          timedOut: false,
          aborted: false,
        }
      },
      isDesktopApp: async () => false,
    })

    const result = await versions.probe(dshExe, { ELECTRON_RUN_AS_NODE: '1' }, [dshCliJs])
    expect(result).toEqual({ version: '0.3.0-rc.2' })
    expect(statCalls).toEqual([dshCliJs, dshAsar])
    expect(runCalls[0]).toMatchObject({
      program: dshExe,
      args: [dshCliJs, '--version'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  })

  it('accepts v0.2, v0.3, and v0.4 DeepSeek Harness versions and rejects unrelated versions', async () => {
    expect(BUNDLED.kettu.get('deepseek')?.version).toBe('0.4.0-rc.1')
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.2-rc.2')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.2-rc.5')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.3.0-rc.2')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.3.0-rc.4')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.4.0-rc.1')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.4.0')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.4.1')).toBe(true)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.2.1')).toBe(false)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.4.0-alpha.1')).toBe(false)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.5.0')).toBe(false)
    expect(acceptsVersion(DEEPSEEK, BUNDLED, '0.25.10')).toBe(false)

    for (const version of ['0.2.2-rc.5', '0.3.0-rc.2', '0.3.0-rc.4', '0.4.0-rc.1']) {
      const detected = await detectAgent(DEEPSEEK, {
        platform: 'darwin',
        env: { PATH: '/Users/alice/.nvm/versions/node/v24.22.0/bin' },
        nodeRuntime: { command: '/Users/alice/.nvm/versions/node/v24.22.0/bin/node', env: {} },
        binaryOverride: null,
        node: {
          nodePath: '/Users/alice/.nvm/versions/node/v24.22.0/bin/node',
          nodeVersion: '24.22.0',
          npmPath: '/Users/alice/.nvm/versions/node/v24.22.0/bin/npm',
        },
        adaptersDir: '/Users/alice/.kettu/harnesses',
        versions: { wanted: '0.4.0-rc.1', floor: true },
        isExecutable: async (file) => file === '/Users/alice/.nvm/versions/node/v24.22.0/bin/dsh',
        isDesktopApp: async () => false,
        installed: async () => [],
        probeCli: async () => ({ version }),
      })
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.cli?.version).toBe(version)
        expect(detected.spec?.command).toBe('/Users/alice/.nvm/versions/node/v24.22.0/bin/dsh')
        expect(detected.adapter).toBeNull()
      }
    }

    // Unrelated dsh (e.g. Homebrew Dancer's shell 0.25.10) is marked unused out of range.
    const unrelated = await detectAgent(DEEPSEEK, {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '24.22.3',
        npmPath: '/usr/local/bin/npm',
      },
      adaptersDir: '/Users/alice/.kettu/harnesses',
      versions: { wanted: '0.4.0-rc.1', floor: true },
      isExecutable: async (file) => file === '/opt/homebrew/bin/dsh',
      isDesktopApp: async () => false,
      installed: async () => [],
      probeCli: async () => ({ version: '0.25.10' }),
    })
    expect(unrelated.unused).toMatchObject({
      installed: { path: '/opt/homebrew/bin/dsh', version: '0.25.10' },
      why: { kind: 'range', range: '~0.2.2-rc.2 || ~0.3.0-rc.2 || ~0.4.0-rc.1' },
    })
  })

  it('auto-detects and unwraps Windows DeepSeek Harness Desktop dsh.cmd on PATH and binaryOverride', async () => {
    const entries = {
      [dshCmd]: relativeDesktopShim,
      [dshExe]: 'MZ',
      [dshAsar]: 'ASAR',
    }
    const probed: Array<{
      program: string
      env: Record<string, string | undefined>
      words?: readonly string[]
    }> = []
    const makeProbe =
      (version: string) =>
      async (
        program: string,
        env: Record<string, string | undefined>,
        words?: readonly string[],
      ) => {
        probed.push({ program, env, words })
        return { version }
      }

    for (const version of ['0.2.2-rc.3', '0.3.0-rc.2', '0.4.0-rc.1']) {
      const detected = await detectAgent(
        DEEPSEEK,
        winDetectContext(entries, {
          env: { PATH: dshDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
          versions: { wanted: '0.4.0-rc.1', floor: true },
          probeCli: makeProbe(version),
        }),
      )
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.spec).toMatchObject({
          command: dshExe,
          args: [dshCliJs],
          shell: false,
          env: { ELECTRON_RUN_AS_NODE: '1' },
        })
        expect(detected.cli).toMatchObject({ path: dshCliJs, version })
        expect(detected.adapter).toBeNull()
      }
      expect(probed.at(-1)).toMatchObject({
        program: dshExe,
        words: [dshCliJs],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
    }

    const overrideDetected = await detectAgent(
      DEEPSEEK,
      winDetectContext(entries, {
        env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\alice' },
        binaryOverride: dshCmd,
        versions: { wanted: '0.4.0-rc.1', floor: true },
        probeCli: makeProbe('0.4.0-rc.1'),
      }),
    )
    expect(overrideDetected.state).toBe('available')
    if (overrideDetected.state === 'available') {
      expect(overrideDetected.spec).toMatchObject({
        command: dshExe,
        args: [dshCliJs],
        shell: false,
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
      expect(overrideDetected.cli).toMatchObject({ path: dshCliJs, version: '0.4.0-rc.1' })
    }
  })

  it('keeps an existing managed dsh v0.2 install runnable on Node 24.9–24.22.2 and gates fresh installs at 24.22.3', async () => {
    const installDir = '/Users/alice/.kettu/harnesses/deepseek/0.2.2-rc.5'
    const entry = `${installDir}/node_modules/@deepseek-ai/dsh/lib/bin.js`
    const pkgJson = `${installDir}/node_modules/@deepseek-ai/dsh/package.json`
    const v02Install = { version: '0.2.2-rc.5', dir: installDir, entry, installedAt: 100 }
    const files: CliFiles = {
      isFile: async (file) => file === entry || file === pkgJson,
      realpath: async (file) => file,
      readText: async (file) => {
        if (file === pkgJson) return JSON.stringify({ engines: { node: '>=24.9.0' } })
        throw new Error(`ENOENT: ${file}`)
      },
    }

    // Existing v0.2 managed install runs directly on Node 24.22.0 instead of failing with node-outdated.
    const keptOnOlderNode = await detectAgent(DEEPSEEK, {
      platform: 'darwin',
      env: { PATH: '' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '24.22.0',
        npmPath: '/usr/local/bin/npm',
      },
      adaptersDir: '/Users/alice/.kettu/harnesses',
      versions: {
        wanted: '0.4.0-rc.1',
        floor: true,
        refused: (v) => !acceptsVersion(DEEPSEEK, BUNDLED, v),
      },
      isExecutable: async () => false,
      isDesktopApp: async () => false,
      installed: async () => [v02Install],
      cliFiles: files,
      probeCli: async () => ({ error: 'not found' }),
    })
    expect(keptOnOlderNode.state).toBe('available')
    if (keptOnOlderNode.state === 'available') {
      expect(keptOnOlderNode.spec?.version).toBe('0.2.2-rc.5')
      expect(keptOnOlderNode.adapter?.installed).toBe(true)
      expect(keptOnOlderNode.adapter?.current?.version).toBe('0.2.2-rc.5')
      expect(keptOnOlderNode.adapter?.fallback).toBeNull()
    }

    // With Node >=24.22.3, existing v0.2 stays as fallback (not refused) alongside the 0.4.0-rc.1 baseline.
    const keptAsFallback = await detectAgent(DEEPSEEK, {
      platform: 'darwin',
      env: { PATH: '' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '24.22.3',
        npmPath: '/usr/local/bin/npm',
      },
      adaptersDir: '/Users/alice/.kettu/harnesses',
      versions: {
        wanted: '0.4.0-rc.1',
        floor: true,
        refused: (v) => !acceptsVersion(DEEPSEEK, BUNDLED, v),
      },
      isExecutable: async () => false,
      isDesktopApp: async () => false,
      installed: async () => [v02Install],
      cliFiles: files,
      probeCli: async () => ({ error: 'not found' }),
    })
    expect(keptAsFallback.state).toBe('available')
    if (keptAsFallback.state === 'available') {
      expect(keptAsFallback.adapter?.fallback?.version).toBe('0.2.2-rc.5')
    }

    // Without any compatible managed install, Node 24.22.0 still reports node-outdated for fresh v0.4 install.
    const freshOnOlderNode = await detectAgent(DEEPSEEK, {
      platform: 'darwin',
      env: { PATH: '' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '24.22.0',
        npmPath: '/usr/local/bin/npm',
      },
      adaptersDir: '/Users/alice/.kettu/harnesses',
      versions: {
        wanted: '0.4.0-rc.1',
        floor: true,
        refused: (v) => !acceptsVersion(DEEPSEEK, BUNDLED, v),
      },
      isExecutable: async () => false,
      isDesktopApp: async () => false,
      installed: async () => [],
      cliFiles: files,
      probeCli: async () => ({ error: 'not found' }),
    })
    expect(freshOnOlderNode.state).toBe('node-outdated')
  })

  it('does not permanently cache persistent spawn EBUSY failures in CliVersions (#7028)', async () => {
    const codexExe = 'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe'
    let callCount = 0
    const versions = new CliVersions({
      platform: 'win32',
      stat: async () => ({ size: 1024, mtimeMs: 99 }),
      isDesktopApp: async () => false,
      run: async () => {
        callCount++
        if (callCount <= 2) {
          return makeProgramRun({ code: null, error: 'spawn EBUSY', errorCode: 'EBUSY' })
        }
        return makeProgramRun({ stdout: 'codex-cli 0.166.0\n' })
      },
    })

    const first = await versions.probe(codexExe, {})
    expect('error' in first).toBe(true)
    if ('error' in first) expect(first.error).toContain('spawn EBUSY')
    expect(callCount).toBe(2)

    // Subsequent probe must retry instead of serving a stale cached EBUSY failure.
    const second = await versions.probe(codexExe, {})
    expect(second).toEqual({ version: '0.166.0' })
    expect(callCount).toBe(3)
  })
})

describe('Windows .cjs / .js / .mjs binaryOverride resolution, probing, and launching (#7495)', () => {
  const winNode = 'C:\\Program Files\\nodejs\\node.exe'

  it('launches ZCode Desktop zcode.cjs via ZCode.exe and standalone zcode.cjs/.mjs via node.exe on Windows', async () => {
    const desktopRoot = 'D:\\Apps\\ZCode'
    const desktopCjs = `${desktopRoot}\\resources\\glm\\zcode.cjs`
    const desktopExe = `${desktopRoot}\\ZCode.exe`
    const desktopAsar = `${desktopRoot}\\resources\\app.asar`
    const desktopBuiltin = `${desktopRoot}\\resources\\config\\provider\\zcode-builtin.json`
    const desktopKeyring = `${desktopAsar}\\node_modules\\@napi-rs\\keyring\\index.js`

    const probed: Array<{
      program: string
      env: Record<string, string | undefined>
      words?: readonly string[]
    }> = []
    const probe = async (
      program: string,
      env: Record<string, string | undefined>,
      words?: readonly string[],
    ) => {
      probed.push({ program, env, words })
      return { version: '0.18.2' }
    }

    // 1. Custom-directory ZCode Desktop zcode.cjs runs via its companion ZCode.exe even without system Node.js.
    const detectedDesktop = await detectAgent(
      ZCODE,
      winDetectContext(
        {
          [desktopCjs]: '// zcode desktop cli',
          [desktopExe]: 'MZ',
          [desktopAsar]: 'ASAR',
          [desktopBuiltin]: '{}',
        },
        {
          env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
          node: { nodePath: null, nodeVersion: null, npmPath: null },
          binaryOverride: desktopCjs,
          probeCli: probe,
        },
      ),
    )
    expect(detectedDesktop.state).toBe('available')
    if (detectedDesktop.state === 'available') {
      expect(detectedDesktop.spec).toMatchObject({
        command: desktopExe,
        args: [zcodeKeyringImportArg(desktopKeyring), desktopCjs],
        shell: false,
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          NODE_NO_WARNINGS: '1',
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: desktopBuiltin,
        },
      })
      expect(detectedDesktop.cli).toMatchObject({ path: desktopCjs, version: '0.18.2' })
    }
    expect(probed.at(-1)).toMatchObject({
      program: desktopExe,
      words: [zcodeKeyringImportArg(desktopKeyring), desktopCjs],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })

    // 2. Standalone zcode.cjs / zcode.mjs runs via node.exe (adjacent node.exe preferred, else PATH node.exe).
    const standaloneCjs = 'D:\\Tools\\zcode\\zcode.cjs'
    const adjacentNode = 'D:\\Tools\\zcode\\node.exe'
    const detectedAdjacent = await detectAgent(
      ZCODE,
      winDetectContext(
        { [standaloneCjs]: '// standalone cjs', [adjacentNode]: 'MZ' },
        {
          env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
          node: { nodePath: winNode, nodeVersion: '24.0.0', npmPath: null },
          binaryOverride: standaloneCjs,
          probeCli: probe,
        },
      ),
    )
    expect(detectedAdjacent.state).toBe('available')
    if (detectedAdjacent.state === 'available') {
      expect(detectedAdjacent.spec).toMatchObject({
        command: adjacentNode,
        args: [standaloneCjs],
        shell: false,
      })
    }

    const standaloneMjs = 'D:\\Tools\\zcode-mjs\\zcode.mjs'
    const detectedSystemNode = await detectAgent(
      ZCODE,
      winDetectContext(
        { [standaloneMjs]: '// standalone mjs' },
        {
          env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
          node: { nodePath: winNode, nodeVersion: '24.0.0', npmPath: null },
          binaryOverride: standaloneMjs,
          probeCli: probe,
        },
      ),
    )
    expect(detectedSystemNode.state).toBe('available')
    if (detectedSystemNode.state === 'available') {
      expect(detectedSystemNode.spec).toMatchObject({
        command: winNode,
        args: [standaloneMjs],
        shell: false,
      })
    }
    expect(probed.at(-1)).toMatchObject({ program: winNode, words: [standaloneMjs] })

    // 3. Standalone zcode.cjs with no node.exe reports node-missing rather than spawning raw .cjs.
    const probeBeforeMissing = probed.length
    const missingNode = await detectAgent(
      ZCODE,
      winDetectContext(
        { [standaloneCjs]: '// standalone cjs' },
        {
          env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
          node: { nodePath: null, nodeVersion: null, npmPath: null },
          binaryOverride: standaloneCjs,
          probeCli: probe,
        },
      ),
    )
    expect(missingNode.state).toBe('node-missing')
    expect(probed).toHaveLength(probeBeforeMissing)

    // 4. ZCODE_EXECUTABLE=.cjs without node.exe on Windows marks unsupported without probing raw .cjs.
    const { files, isExecutable } = winFs({ [standaloneCjs]: '// standalone cjs' })
    const fromEnvNoNode = await findInstalledCli(ZCODE_CLI, {
      platform: 'win32',
      env: { PATH: '', USERPROFILE: 'C:\\Users\\alice', ZCODE_EXECUTABLE: standaloneCjs },
      node: { nodePath: null },
      isExecutable,
      isDesktopApp: async () => false,
      files,
      probe,
    })
    expect(fromEnvNoNode?.installed.problem).toEqual({ kind: 'unsupported' })
    expect(probed).toHaveLength(probeBeforeMissing)
  })

  it('launches sibling Node-based CLIs (Pi, OpenCode, Cline, DeepSeek, OMP) via node.exe for .cjs/.js/.mjs overrides on Windows while still rejecting native-only CLIs', async () => {
    const probed: Array<{ program: string; words?: readonly string[] }> = []
    const probe = async (
      program: string,
      _env: Record<string, string | undefined>,
      words?: readonly string[],
    ) => {
      probed.push({ program, words })
      return { version: '2.5.0' }
    }

    const cases = [
      {
        def: PI,
        script: 'D:\\Tools\\pi\\cli.cjs',
        expectedArgs: ['D:\\Tools\\pi\\cli.cjs', '--mode', 'rpc'],
      },
      {
        def: OPENCODE,
        script: 'D:\\Tools\\opencode\\bin.mjs',
        expectedArgs: ['D:\\Tools\\opencode\\bin.mjs', 'acp'],
      },
      {
        def: CLINE,
        script: 'D:\\Tools\\cline\\cli.cjs',
        expectedArgs: ['D:\\Tools\\cline\\cli.cjs', '--acp'],
      },
      {
        def: DEEPSEEK,
        script: 'D:\\Tools\\dsh\\cli.js',
        expectedArgs: ['D:\\Tools\\dsh\\cli.js'],
      },
      {
        def: OMP,
        script: 'D:\\Tools\\omp\\index.cjs',
        expectedArgs: ['D:\\Tools\\omp\\index.cjs', 'acp'],
      },
    ] as const

    for (const { def, script, expectedArgs } of cases) {
      const detected = await detectAgent(
        def,
        winDetectContext(
          { [script]: '// entry script' },
          {
            env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
            node: { nodePath: winNode, nodeVersion: '24.22.3', npmPath: null },
            binaryOverride: script,
            versions: { wanted: '1.0.0', floor: true },
            probeCli: probe,
          },
        ),
      )
      expect(detected.state).toBe('available')
      if (detected.state === 'available') {
        expect(detected.spec).toMatchObject({
          command: winNode,
          args: [...expectedArgs],
          shell: false,
        })
        expect(detected.cli).toMatchObject({ path: script, version: '2.5.0' })
      }
      expect(probed.at(-1)).toEqual({ program: winNode, words: [script] })

      // Without Node.js on Windows, all of them fail cleanly with node-missing instead of spawning .cjs directly.
      const withoutNode = await detectAgent(
        def,
        winDetectContext(
          { [script]: '// entry script' },
          {
            env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
            node: { nodePath: null, nodeVersion: null, npmPath: null },
            binaryOverride: script,
            versions: { wanted: '1.0.0', floor: true },
            probeCli: probe,
          },
        ),
      )
      expect(withoutNode.state).toBe('node-missing')
    }

    // Native-only Windows CLIs (Codex / Claude Code) still refuse arbitrary .cjs overrides.
    const arbitraryCjs = 'D:\\Tools\\custom\\fake.cjs'
    const codexRejected = await detectAgent(
      CODEX,
      winDetectContext(
        { [arbitraryCjs]: '// not codex.exe' },
        {
          env: { PATH: '', USERPROFILE: 'C:\\Users\\alice' },
          node: { nodePath: winNode, nodeVersion: '24.0.0', npmPath: null },
          binaryOverride: arbitraryCjs,
          probeCli: probe,
        },
      ),
    )
    expect(codexRejected.state).toBe('not-installed')
  })

  it('probes and spawns a real 0644 shebang-less zcode.cjs entry point end-to-end via Node', async () => {
    const dir = await tempFolder('kettu-zcode-cjs-e2e-')
    const home = path.join(dir, 'home')
    const script = path.join(dir, 'zcode.cjs')
    // Non-executable 0644 CJS script with no shebang: direct spawn would fail with EACCES/ENOEXEC.
    await writeFile(
      script,
      [
        'if (process.argv.includes("--version")) {',
        '  process.stdout.write("zcode 0.18.4\\n");',
        '  process.exit(0);',
        '}',
        'const idx = process.argv.indexOf("--prompt");',
        'const prompt = idx >= 0 ? process.argv[idx + 1] : "";',
        'process.stdout.write(JSON.stringify({ type: "result", sessionId: "cjs-ses-1", response: "echo:" + prompt }) + "\\n");',
      ].join('\n'),
      { mode: 0o644 },
    )
    if (process.platform !== 'win32') await chmod(script, 0o644)

    const versions = new CliVersions({ platform: process.platform })
    const detected = await detectAgent(ZCODE, {
      platform: process.platform,
      env: { ...process.env, PATH: '' },
      nodeRuntime: { command: process.execPath, env: {} },
      binaryOverride: script,
      node: { nodePath: process.execPath, nodeVersion: process.versions.node, npmPath: null },
      adaptersDir: dir,
      versions: null,
      isExecutable: async () => false,
      isDesktopApp: async () => false,
      probeCli: (program, env, words, options) => versions.probe(program, env, words, options),
    })

    expect(detected.state).toBe('available')
    if (detected.state !== 'available' || !detected.spec) return
    expect(detected.spec.command).toBe(process.execPath)
    expect(detected.spec.args).toEqual([script])
    expect(detected.spec.shell).toBe(false)
    expect(detected.cli).toMatchObject({ path: script, version: '0.18.4' })

    const run = new HostedRun(process.platform, {
      stderr: () => {},
      event: () => {},
      spawned: () => {},
      exited: () => {},
      stop: async (child) => {
        await child.stop()
      },
    })
    const connection = new ZCodeConnection({
      def: ZCODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        authState: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: detected.spec,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      home,
      platform: process.platform,
      spawn: run.spawn,
      cliVersion: detected.cli?.version ?? null,
    })
    run.attach(connection)
    try {
      await connection.initialize()
      const opened = await connection.newSession(dir)
      const collected = await connection.collect(opened.sessionId, 'hello cjs')
      expect(collected).toEqual(['echo:hello cjs'])
    } finally {
      await run.stop()
    }
  })
})

describe('Windows pnpm 12 .cmd shim target extraction (#7053)', () => {
  const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'
  const pnpmBin = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin'
  const opencodeCmd = `${pnpmBin}\\opencode.cmd`
  const codexCmd = `${pnpmBin}\\codex.cmd`

  it('extracts relative and cross-drive absolute targets from pnpm 12 batchless and Kept .cmd shims', () => {
    const batchlessRelative = [
      '@SETLOCAL',
      '@SET "_PNPM_RESTORE_TITLE="',
      '@SETLOCAL EnableDelayedExpansion',
      '@SET "_PNPM_CMDLINE=!CMDCMDLINE:/c=!"',
      '@IF "!_PNPM_CMDLINE!"=="!CMDCMDLINE!" (ENDLOCAL & SET "_PNPM_RESTORE_TITLE=1") ELSE ENDLOCAL',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "%~dp0\\..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessRelative, opencodeCmd)).toBe(
      `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    )

    const batchlessAbsolute = [
      '@SETLOCAL',
      '@SET "_PNPM_RESTORE_TITLE="',
      '@SETLOCAL EnableDelayedExpansion',
      '@SET "_PNPM_CMDLINE=!CMDCMDLINE:/c=!"',
      '@IF "!_PNPM_CMDLINE!"=="!CMDCMDLINE!" (ENDLOCAL & SET "_PNPM_RESTORE_TITLE=1") ELSE ENDLOCAL',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessAbsolute, opencodeCmd)).toBe(
      `D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
    )

    const batchlessWithBangEscape = [
      '@SETLOCAL',
      '@IF "!"=="" (SET "_PNPM_ESC=^") ELSE SET "_PNPM_ESC="',
      '@SETLOCAL DisableDelayedExpansion',
      '@SET "_PNPM_RESTORE_TITLE="',
      `@GOTO #_undefined_# 2>NUL || (IF "%_PNPM_RESTORE_TITLE%"=="1" TITLE %COMSPEC%) & "%~dp0\\..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\open%_PNPM_ESC%!code.exe"  %*`,
    ].join('\r\n')
    expect(shimTarget(batchlessWithBangEscape, opencodeCmd)).toBe(
      `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\open!code.exe`,
    )

    const keptCrossDriveJs = [
      '@SETLOCAL',
      '@IF NOT DEFINED NODE_PATH (',
      `  @SET "NODE_PATH=D:\\pnpm\\global\\v11\\${hash}\\node_modules\\.pnpm\\node_modules"`,
      ') ELSE (',
      `  @SET "NODE_PATH=D:\\pnpm\\global\\v11\\${hash}\\node_modules\\.pnpm\\node_modules;%NODE_PATH%"`,
      ')',
      '@IF EXIST "%~dp0\\node.exe" (',
      `  "%~dp0\\node.exe"  "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js" %*`,
      ') ELSE (',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      `  node  "D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js" %*`,
      ')',
    ].join('\r\n')
    expect(shimTarget(keptCrossDriveJs, codexCmd)).toBe(
      `D:\\pnpm\\global\\v11\\${hash}\\node_modules\\@openai\\codex\\bin\\codex.js`,
    )

    // Custom wrapper scripts with non-pnpm SET assignments must still be rejected.
    const customEnvWrapper = [
      '@ECHO off',
      'SET "NODE_PATH=C:\\custom\\libs"',
      `"D:\\tools\\opencode.exe" %*`,
    ].join('\r\n')
    expect(shimTarget(customEnvWrapper, opencodeCmd)).toBeNull()
  })
})

describe('a picked program that is no longer where it was (#9421)', () => {
  const APPS = 'C:\\Program Files\\WindowsApps'
  const FAMILY = 'Example.Codex_2p2nqsd0c76g0'
  const folder = (version: string, publisher = '2p2nqsd0c76g0', architecture = 'x64') =>
    `${APPS}\\Example.Codex_${version}_${architecture}__${publisher}`
  const inside = 'app\\resources\\codex.exe'
  const OLD = `${folder('26.1215.5372.0')}\\${inside}`
  const NEW = `${folder('26.1215.9514.0')}\\${inside}`
  const pkg = (version: string, over: Partial<InstalledPackage> = {}): InstalledPackage => ({
    family: FAMILY,
    version,
    architecture: 'X64',
    folder: folder(version),
    ...over,
  })
  const locate = (
    chosen: string,
    states: Record<string, FileState>,
    packages: () => Promise<InstalledPackage[]>,
    platform: 'win32' | 'darwin' = 'win32',
  ) =>
    locateChosen(chosen, {
      platform,
      fileState: async (file) => states[file] ?? 'gone',
      packages,
    })

  it('reads the package and the place inside it from a stored path', () => {
    const program = { name: 'Example.Codex', architecture: 'x64', family: FAMILY, file: inside }
    expect(packagedProgram(OLD)).toEqual(program)
    expect(packagedProgram(`\\\\?\\${OLD}`)).toEqual(program)
    expect(packagedProgram(OLD.replaceAll('\\', '/'))).toEqual(program)
    expect(packagedProgram(OLD.replace('C:\\Program Files', 'D:'))).toEqual(program)
    for (const other of [
      'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe',
      `C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\${FAMILY}\\codex.exe`,
      'C:\\tools\\codex.exe',
      folder('26.1215.5372.0'),
      `${APPS}\\Example'; calc_1.0.0.0_x64__2p2nqsd0c76g0\\codex.exe`,
    ]) {
      expect(packagedProgram(other)).toBeNull()
    }
  })

  it('takes the newest installed version of the same publisher only', () => {
    const program = packagedProgram(OLD)!
    const foreign = pkg('99.0.0.0', {
      family: 'Example.Codex_aaaaaaaaaaaaa',
      folder: folder('99.0.0.0', 'aaaaaaaaaaaaa'),
    })
    const arm = pkg('26.1215.9514.0', {
      architecture: 'Arm64',
      folder: folder('26.1215.9514.0', '2p2nqsd0c76g0', 'arm64'),
    })
    expect(
      packagedPaths(program, [foreign, pkg('26.1215.980.0'), arm, pkg('26.1215.9514.0')]),
    ).toEqual([NEW, `${arm.folder}\\${inside}`, `${folder('26.1215.980.0')}\\${inside}`])
    expect(packagedPaths(program, [foreign, pkg('1.0.0.0', { folder: '' })])).toEqual([])
  })

  it('reads what Windows prints for none, one and several packages', () => {
    const one = pkg('1.2.3.4')
    expect(parseInstalledPackages('\r\n')).toEqual([])
    expect(parseInstalledPackages(`\uFEFF${JSON.stringify(one)}\r\n`)).toEqual([one])
    expect(parseInstalledPackages(JSON.stringify([one, { family: null }, one]))).toEqual([one, one])
    expect(() => parseInstalledPackages('Get-AppxPackage : failed')).toThrow()
  })

  it('follows an updated package, and does not when it is uninstalled or cannot be asked', async () => {
    const asked = async () => [pkg('26.1215.9514.0')]
    const none = async () => []
    const refused = async () => Promise.reject(new Error('access denied'))
    expect(await locate(OLD, { [NEW]: 'there' }, asked)).toBe(NEW)
    // The folder may not be looked into, but Windows names the version installed now.
    expect(await locate(OLD, { [OLD]: 'unknown', [NEW]: 'unknown' }, asked)).toBe(NEW)
    expect(await locate(OLD, { [OLD]: 'there' }, refused)).toBe(OLD)
    expect(await locate(OLD, {}, asked)).toBeNull()
    expect(await locate(OLD, { [OLD]: 'unknown' }, none)).toBeNull()
    expect(await locate(OLD, {}, refused)).toBeNull()
    expect(await locate(OLD, { [OLD]: 'unknown' }, refused)).toBe(OLD)
  })

  it('asks Windows only about an app package, and only on Windows', async () => {
    const never = async () => Promise.reject(new Error('must not be asked'))
    let asked = 0
    const count = async () => {
      asked++
      return []
    }
    expect(await locate('C:\\tools\\codex.exe', {}, count)).toBeNull()
    expect(await locate(OLD, {}, count, 'darwin')).toBeNull()
    expect(asked).toBe(0)
    expect(await locate('/opt/codex', { '/opt/codex': 'unknown' }, never, 'darwin')).toBe(
      '/opt/codex',
    )
    expect(commandOf('C:\\tools\\Codex.EXE', 'win32')).toBe('Codex')
    expect(commandOf('/opt/codex-1.2', 'darwin')).toBe('codex-1.2')
  })

  it.each([CODEX, CLAUDE_CODE, PI])('runs $id from the updated package', async (def) => {
    const detection = await detectAgent(
      def,
      winDetectContext(
        { [NEW]: '' },
        { binaryOverride: OLD, packages: async () => [pkg('26.1215.9514.0')] },
      ),
    )
    expect(detection).toMatchObject({
      state: 'available',
      cli: { path: NEW },
      movedBinary: { from: OLD, to: NEW },
    })
  })

  it.each([CODEX, CLAUDE_CODE, PI])(
    'says that the file picked for $id is gone and only offers the one on PATH',
    async (def) => {
      const chosen = 'C:\\tools\\agent.exe'
      const onPath = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agent.exe'
      const run = (entries: Record<string, string>) =>
        detectAgent(def, winDetectContext(entries, { binaryOverride: chosen }))
      const offered = await run({ [onPath]: '' })
      expect(offered).toMatchObject({
        state: 'not-installed',
        reason: { kind: 'cannot-run', missing: { path: chosen, found: onPath } },
      })
      expect('detail' in offered && offered.detail).toContain(onPath)
      expect(await run({})).toMatchObject({
        state: 'not-installed',
        reason: { kind: 'cannot-run', missing: { path: chosen, found: null } },
      })
    },
  )
})

it('requires Node 24.15.0 for a fresh managed Kimi Code install (#14391)', async () => {
  const ctx = winDetectContext({}, { versions: { wanted: '2.11.1' } })
  const detect = (nodeVersion: string) =>
    detectAgent(KIMI, { ...ctx, node: { ...ctx.node, nodeVersion } })

  expect(await detect('24.14.0')).toMatchObject({
    state: 'node-outdated',
    reason: { kind: 'needs-node', minimum: '24.15.0', installed: '24.14.0' },
  })
  expect(await detect('24.15.0')).toMatchObject({ state: 'available' })
})

describe('MiniMax Code and Autohand Code detection after ACP Registry migration', () => {
  it('prefers global or ~/.minimax-code/bin/mcode over managed @minimax-ai/code-acp', async () => {
    const baseCtx = (executables: readonly string[], nodeVersion = '22.19.0'): DetectContext => {
      const present = new Set(executables)
      return {
        platform: 'darwin',
        env: { HOME: '/Users/alice', PATH: '/opt/homebrew/bin:/usr/bin' },
        nodeRuntime: { command: '/opt/homebrew/bin/node', env: {} },
        binaryOverride: null,
        node: {
          nodePath: '/opt/homebrew/bin/node',
          nodeVersion,
          npmPath: '/opt/homebrew/bin/npm',
        },
        adaptersDir: '/Users/alice/.kettu/harnesses',
        versions: { wanted: '0.9.2' },
        isExecutable: async (file) => present.has(file),
        isDesktopApp: async () => false,
        installed: async () => [],
        cliFiles: {
          isFile: async (file) => present.has(file),
          realpath: async (file) => file,
          readText: async () => '',
        },
        probeCli: async () => ({ version: '0.9.2' }),
      }
    }

    // 1. Global mcode on PATH wins.
    const fromPath = await detectAgent(MINIMAX, baseCtx(['/opt/homebrew/bin/mcode']))
    expect(fromPath).toMatchObject({
      state: 'available',
      adapter: null,
      cli: { path: '/opt/homebrew/bin/mcode', version: '0.9.2' },
      spec: { command: '/opt/homebrew/bin/mcode', args: ['acp'] },
    })

    // 2. ~/.minimax-code/bin/mcode wins when mcode is not on PATH.
    const fromHome = await detectAgent(MINIMAX, baseCtx(['/Users/alice/.minimax-code/bin/mcode']))
    expect(fromHome).toMatchObject({
      state: 'available',
      adapter: null,
      cli: { path: '/Users/alice/.minimax-code/bin/mcode', version: '0.9.2' },
      spec: { command: '/Users/alice/.minimax-code/bin/mcode', args: ['acp'] },
    })

    // 3. Without mcode, falls back to managed @minimax-ai/code-acp and enforces Node >=22.19.0.
    const managed = await detectAgent(MINIMAX, baseCtx([]))
    expect(managed).toMatchObject({
      state: 'available',
      spec: null,
      adapter: { package: '@minimax-ai/code-acp', version: '0.9.2', installed: false },
    })

    const outdatedNode = await detectAgent(MINIMAX, baseCtx([], '22.18.0'))
    expect(outdatedNode).toMatchObject({
      state: 'node-outdated',
      reason: { kind: 'needs-node', minimum: '22.19.0', installed: '22.18.0' },
    })
  })

  it('ignores legacy npm adapter records for Autohand Code and uses archive or PATH binary', async () => {
    const dir = await tempFolder('kettu-autohand-legacy-')
    const legacyDir = path.join(dir, 'autohand', '0.2.1')
    const archiveDir = path.join(dir, 'autohand', '0.9.16')
    await import('node:fs/promises').then(async ({ mkdir }) => {
      await mkdir(legacyDir, { recursive: true })
      await mkdir(archiveDir, { recursive: true })
    })
    await writeFile(
      path.join(legacyDir, 'installed.json'),
      JSON.stringify({
        package: '@autohandai/autohand-acp',
        version: '0.2.1',
        node: '22.0.0',
        npm: '10.0.0',
        installedAt: 1,
      }),
    )

    const archiveBin = path.join(archiveDir, 'autohand')
    await writeFile(archiveBin, '#!/bin/sh\n')
    await chmod(archiveBin, 0o755)
    await writeFile(
      path.join(archiveDir, 'installed.json'),
      JSON.stringify({
        version: '0.9.16',
        url: 'https://github.com/autohandai/code-cli/releases/download/v0.9.16/autohand-macos-arm64.tar.gz',
        sha256: 'dd936ad873be5b2d02d87c44b5f6bf8133f0c06b7dd683afdd2bafd01634da53',
        cmd: './autohand',
        args: ['--acp'],
        installedAt: 2,
      }),
    )

    const detected = await detectAgent(AUTOHAND, {
      platform: 'darwin',
      env: { HOME: dir, PATH: '' },
      nodeRuntime: { command: '/usr/bin/node', env: {} },
      binaryOverride: null,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      adaptersDir: dir,
      versions: { wanted: '0.9.16' },
      isExecutable: async (file) => file === archiveBin,
      isDesktopApp: async () => false,
    })
    expect(detected).toMatchObject({
      state: 'available',
      spec: { command: archiveBin, args: ['--acp'], version: '0.9.16' },
      release: { version: '0.9.16', dir: archiveDir },
    })
  })
})
