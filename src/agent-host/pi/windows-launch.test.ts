import { describe, expect, it } from 'vitest'
import {
  WINDOWS_CMD_SAFE_LIMIT,
  WINDOWS_CREATE_PROCESS_SAFE_LIMIT,
  checkWindowsCommandLineBudget,
  estimateWindowsCommandLineLength,
  parseTransparentWindowsShim,
  resolvePiWindowsCommand,
  type WindowsShimDeps,
} from './windows-launch'

const NPM_PI_CMD = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd'
const NPM_PI_JS =
  'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js'
const NODE_EXE = 'C:\\Program Files\\nodejs\\node.exe'

const NPM_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*',
].join('\r\n')

const PNPM_SHIM = [
  '@SETLOCAL',
  '@SET PATHEXT=%PATHEXT:;.JS;=;%',
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*',
  ') ELSE (',
  '  @SETLOCAL',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node  "%~dp0\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*',
  ')',
].join('\r\n')

function mockFs(files: Record<string, string>): WindowsShimDeps {
  const map = new Map<string, string>()
  for (const [k, v] of Object.entries(files)) {
    map.set(k.toLowerCase(), v)
  }
  return {
    readText: async (file) => {
      const content = map.get(file.toLowerCase())
      if (content === undefined) throw new Error(`ENOENT: ${file}`)
      return content
    },
    isFile: async (file) => map.has(file.toLowerCase()),
    isExecutable: async (file) => map.has(file.toLowerCase()),
  }
}

describe('parseTransparentWindowsShim', () => {
  it('parses standard npm and pnpm node-script shims', () => {
    expect(parseTransparentWindowsShim(NPM_SHIM, NPM_PI_CMD)).toEqual({
      kind: 'node-script',
      target: NPM_PI_JS,
    })

    const pnpmCmd = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\pi.cmd'
    expect(parseTransparentWindowsShim(PNPM_SHIM, pnpmCmd)).toEqual({
      kind: 'node-script',
      target:
        'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js',
    })
  })

  it('parses Scoop executable shims and nested .cmd forwarding shims', () => {
    const scoopCmd = 'C:\\Users\\alice\\scoop\\shims\\pi.cmd'
    const scoopExe = 'C:\\Users\\alice\\scoop\\apps\\pi\\current\\pi.exe'
    expect(parseTransparentWindowsShim(`@"${scoopExe}" %*\r\n`, scoopCmd)).toEqual({
      kind: 'executable',
      target: scoopExe,
    })

    const yarnCmd = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\bin\\pi.cmd'
    expect(
      parseTransparentWindowsShim(
        '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\pi.cmd" %*\r\n',
        yarnCmd,
      ),
    ).toEqual({
      kind: 'shim',
      target: 'C:\\Users\\alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\.bin\\pi.cmd',
    })
  })

  it('refuses to unwrap custom wrappers with SET env vars, extra flags, or non-Node runtimes', () => {
    const withNodePath = `SET "NODE_PATH=C:\\pnpm\\deps"\r\nnode "%~dp0\\cli.js" %*\r\n`
    expect(parseTransparentWindowsShim(withNodePath, NPM_PI_CMD)).toBeNull()

    const withCustomEnv = `SET PI_CODING_AGENT_DIR=D:\\custom\r\nnode "%~dp0\\cli.js" %*\r\n`
    expect(parseTransparentWindowsShim(withCustomEnv, NPM_PI_CMD)).toBeNull()

    const withNodeFlags = `@node --max-old-space-size=8192 "%~dp0\\cli.js" %*\r\n`
    expect(parseTransparentWindowsShim(withNodeFlags, NPM_PI_CMD)).toBeNull()

    const withExtraCliArg = `@node "%~dp0\\cli.js" --no-themes %*\r\n`
    expect(parseTransparentWindowsShim(withExtraCliArg, NPM_PI_CMD)).toBeNull()

    const withBun = `@bun "%~dp0\\cli.js" %*\r\n`
    expect(parseTransparentWindowsShim(withBun, NPM_PI_CMD)).toBeNull()
  })
})

describe('resolvePiWindowsCommand', () => {
  it('unwraps npm pi.cmd to direct node.exe <cli.js> without cmd.exe', async () => {
    const deps = mockFs({
      [NPM_PI_CMD]: NPM_SHIM,
      [NPM_PI_JS]: '// cli.js',
      [NODE_EXE]: 'MZ',
    })
    const resolved = await resolvePiWindowsCommand(
      NPM_PI_CMD,
      ['--mode', 'rpc', '--no-themes'],
      { PATH: 'C:\\Program Files\\nodejs' },
      'win32',
      deps,
    )
    expect(resolved).toEqual({
      command: NODE_EXE,
      args: [NPM_PI_JS, '--mode', 'rpc', '--no-themes'],
      shell: false,
    })
  })

  it('prefers node.exe beside the shim over PATH node.exe', async () => {
    const besideNode = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node.exe'
    const deps = mockFs({
      [NPM_PI_CMD]: NPM_SHIM,
      [NPM_PI_JS]: '// cli.js',
      [besideNode]: 'MZ',
      [NODE_EXE]: 'MZ',
    })
    const resolved = await resolvePiWindowsCommand(
      NPM_PI_CMD,
      ['--mode', 'rpc'],
      { PATH: 'C:\\Program Files\\nodejs' },
      'win32',
      deps,
    )
    expect(resolved).toEqual({
      command: besideNode,
      args: [NPM_PI_JS, '--mode', 'rpc'],
      shell: false,
    })
  })

  it('unwraps chained .cmd shims and Scoop .exe shims', async () => {
    const outer = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\bin\\pi.cmd'
    const inner = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\.bin\\pi.cmd'
    const cliJs =
      'C:\\Users\\alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js'
    const deps = mockFs({
      [outer]: '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\pi.cmd" %*\r\n',
      [inner]: '@node "%~dp0\\..\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n',
      [cliJs]: '// cli',
      [NODE_EXE]: 'MZ',
    })
    const resolved = await resolvePiWindowsCommand(
      outer,
      ['--mode', 'rpc'],
      { PATH: 'C:\\Program Files\\nodejs' },
      'win32',
      deps,
    )
    expect(resolved).toEqual({
      command: NODE_EXE,
      args: [cliJs, '--mode', 'rpc'],
      shell: false,
    })

    const scoopCmd = 'C:\\Users\\alice\\scoop\\shims\\pi.cmd'
    const scoopExe = 'C:\\Users\\alice\\scoop\\apps\\pi\\current\\pi.exe'
    const scoopResolved = await resolvePiWindowsCommand(
      scoopCmd,
      ['--mode', 'rpc'],
      {},
      'win32',
      mockFs({ [scoopCmd]: `@"${scoopExe}" %*\r\n`, [scoopExe]: 'MZ' }),
    )
    expect(scoopResolved).toEqual({
      command: scoopExe,
      args: ['--mode', 'rpc'],
      shell: false,
    })
  })

  it('falls back to cmd.exe when node.exe is absent or the shim is a custom wrapper', async () => {
    const noNode = await resolvePiWindowsCommand(
      NPM_PI_CMD,
      ['--mode', 'rpc'],
      { PATH: 'C:\\Empty' },
      'win32',
      mockFs({ [NPM_PI_CMD]: NPM_SHIM, [NPM_PI_JS]: '// cli' }),
    )
    expect(noNode).toEqual({
      command: NPM_PI_CMD,
      args: ['--mode', 'rpc'],
      shell: true,
    })

    const custom = await resolvePiWindowsCommand(
      NPM_PI_CMD,
      ['--mode', 'rpc'],
      { PATH: 'C:\\Program Files\\nodejs' },
      'win32',
      mockFs({
        [NPM_PI_CMD]: `SET CUSTOM_FLAG=1\r\nnode "${NPM_PI_JS}" %*\r\n`,
        [NPM_PI_JS]: '// cli',
        [NODE_EXE]: 'MZ',
      }),
    )
    expect(custom).toEqual({
      command: NPM_PI_CMD,
      args: ['--mode', 'rpc'],
      shell: true,
    })
  })

  it('leaves non-Windows launches untouched', async () => {
    const resolved = await resolvePiWindowsCommand(
      '/usr/local/bin/pi',
      ['--mode', 'rpc'],
      {},
      'darwin',
    )
    expect(resolved).toEqual({
      command: '/usr/local/bin/pi',
      args: ['--mode', 'rpc'],
      shell: false,
    })
  })
})

describe('checkWindowsCommandLineBudget', () => {
  it('enforces cmd.exe (7,500) and CreateProcessW (32,000) safe budgets on Windows', () => {
    const manySkillArgs = Array.from({ length: 80 }, (_, i) => [
      '--skill',
      `C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills\\local-00000000-0000-0000-0000-${String(i).padStart(12, '0')}-abcdef1234`,
    ]).flat()

    const cmdCheck = checkWindowsCommandLineBudget(NPM_PI_CMD, manySkillArgs, 'win32')
    expect(cmdCheck.ok).toBe(false)
    expect(cmdCheck.shell).toBe(true)
    expect(cmdCheck.limit).toBe(WINDOWS_CMD_SAFE_LIMIT)
    expect(cmdCheck.length).toBe(estimateWindowsCommandLineLength(NPM_PI_CMD, manySkillArgs, true))

    // Direct node.exe stays well under CreateProcessW's 32,000 ceiling for 80 skills, but rejects 350+.
    const directOk = checkWindowsCommandLineBudget(NODE_EXE, [NPM_PI_JS, ...manySkillArgs], 'win32')
    expect(directOk.ok).toBe(true)
    expect(directOk.limit).toBe(WINDOWS_CREATE_PROCESS_SAFE_LIMIT)

    const hugeArgs = Array.from({ length: 350 }, (_, i) => [
      '--skill',
      `C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills\\local-00000000-0000-0000-0000-${String(i).padStart(12, '0')}-abcdef1234`,
    ]).flat()
    const directTooLong = checkWindowsCommandLineBudget(NODE_EXE, [NPM_PI_JS, ...hugeArgs], 'win32')
    expect(directTooLong.ok).toBe(false)
    expect(directTooLong.shell).toBe(false)
    expect(directTooLong.limit).toBe(WINDOWS_CREATE_PROCESS_SAFE_LIMIT)

    // Non-Windows platforms are not constrained by Windows cmd/CreateProcess limits.
    expect(checkWindowsCommandLineBudget('/usr/local/bin/pi', hugeArgs, 'darwin').ok).toBe(true)
  })
})
