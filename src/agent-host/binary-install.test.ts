import { describe, expect, it } from 'vitest'
import { CLAUDE_CODE } from './agents/claude-code'
import {
  installMethodOf,
  installPlans,
  routeFolder,
  updatePlan,
  type BinaryInstalls,
  type PlanContext,
} from './binary-install'

function planContext(
  overrides: Partial<PlanContext> & { executables?: readonly string[] } = {},
): PlanContext {
  const { executables = [], platform = 'win32', ...rest } = overrides
  const allowed = new Set(
    executables.map((file) => (platform === 'win32' ? file.toLowerCase() : file)),
  )
  return {
    platform,
    env:
      platform === 'win32'
        ? {
            PATH: 'C:\\Program Files\\PowerShell\\7;C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps',
            PATHEXT: '.COM;.EXE;.BAT;.CMD',
            SystemRoot: 'C:\\Windows',
          }
        : { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    npm: platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/opt/homebrew/bin/npm',
    root:
      platform === 'win32'
        ? 'C:\\Users\\alice\\.kettu\\harnesses'
        : '/Users/alice/.kettu/harnesses',
    agentId: 'claude-code',
    isExecutable: async (file) => allowed.has(platform === 'win32' ? file.toLowerCase() : file),
    ...rest,
  }
}

describe('installPlans for CLAUDE_CODE', () => {
  it('omits broken npm and offers scriptWin and winget on Windows', async () => {
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const winget = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe'

    const plans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({ platform: 'win32', executables: [pwsh, winget] }),
    )

    expect(plans.map((plan) => plan.id)).toEqual(['script', 'winget'])

    const [script, wingetPlan] = plans
    expect(script).toMatchObject({
      id: 'script',
      label: 'irm https://claude.ai/install.ps1 | iex',
      command: 'irm https://claude.ai/install.ps1 | iex',
      available: true,
      tool: pwsh,
    })
    expect(script?.run?.program).toBe(pwsh)
    expect(script?.run?.args.at(-1)).toContain('https://claude.ai/install.ps1')

    expect(wingetPlan).toEqual({
      id: 'winget',
      label: 'winget install --id Anthropic.ClaudeCode -e',
      command: 'winget install --id Anthropic.ClaudeCode -e',
      available: true,
      run: {
        program: winget,
        args: ['install', '--id', 'Anthropic.ClaudeCode', '-e', '--disable-interactivity'],
      },
      tool: winget,
    })
  })

  it('marks Windows scriptWin and winget plans unavailable when tools are missing', async () => {
    const plans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({ platform: 'win32', executables: [] }),
    )

    expect(plans.map((plan) => plan.id)).toEqual(['script', 'winget'])
    expect(plans[0]).toMatchObject({
      id: 'script',
      command: 'irm https://claude.ai/install.ps1 | iex',
      available: false,
      run: null,
      tool: null,
    })
    expect(plans[1]).toMatchObject({
      id: 'winget',
      command: 'winget install --id Anthropic.ClaudeCode -e',
      available: false,
      run: null,
      tool: null,
    })
  })

  it('keeps script, brew and npm on macOS, and script and npm on Linux', async () => {
    const macPlans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'darwin',
        executables: ['/opt/homebrew/bin/brew', '/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(macPlans.map((plan) => plan.id)).toEqual(['script', 'brew', 'npm'])
    expect(macPlans[0]?.command).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(macPlans[1]?.command).toBe('brew install --cask claude-code')
    expect(macPlans[2]?.command).toBe('npm install -g @anthropic-ai/claude-code')

    const linuxPlans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'linux',
        executables: ['/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(linuxPlans.map((plan) => plan.id)).toEqual(['script', 'npm'])
    expect(linuxPlans[0]?.command).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(linuxPlans[1]?.command).toBe('npm install -g @anthropic-ai/claude-code')
  })

  it('still offers npm on Windows for harnesses without npmUnsupportedOnWindows', async () => {
    const installs: BinaryInstalls = { npm: '@openai/codex' }
    const plans = await installPlans(installs, planContext({ platform: 'win32' }))

    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({
      id: 'npm',
      command: "npm install -g '@openai/codex'",
      available: true,
    })
  })
})

describe('CLAUDE_CODE install metadata, routeFolder and updatePlan on Windows', () => {
  it('resolves script routeFolder to USERPROFILE\\.local\\bin on Windows', async () => {
    const [script] = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'win32',
        executables: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
      }),
    )

    expect(
      routeFolder(script!, CLAUDE_CODE.installs!, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
        npmPrefix: null,
      }),
    ).toBe('C:\\Users\\alice\\.local\\bin')
  })

  it('still detects legacy npm installs while suppressing npm updates on Windows', async () => {
    const installs = CLAUDE_CODE.installs!

    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('npm')
    expect(
      installMethodOf(installs, 'C:\\Users\\alice\\.local\\bin\\claude.exe', {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('winget')

    const baseCtx = planContext({
      platform: 'win32',
      executables: ['C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe'],
    })

    for (const manager of ['npm', 'pnpm', 'bun', 'yarn'] as const) {
      expect(
        await updatePlan(installs, manager, {
          ...baseCtx,
          program: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd',
          npmPrefix: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        }),
      ).toBeNull()
    }

    const scriptUpdate = await updatePlan(installs, 'script', {
      ...baseCtx,
      program: 'C:\\Users\\alice\\.local\\bin\\claude.exe',
    })
    expect(scriptUpdate).toEqual({
      command: 'claude.exe update',
      run: { program: 'C:\\Users\\alice\\.local\\bin\\claude.exe', args: ['update'] },
    })

    const wingetUpdate = await updatePlan(installs, 'winget', {
      ...baseCtx,
      program:
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe',
    })
    expect(wingetUpdate).toEqual({
      command: 'winget upgrade --id Anthropic.ClaudeCode -e',
      run: {
        program: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe',
        args: ['upgrade', '--id', 'Anthropic.ClaudeCode', '-e', '--disable-interactivity'],
      },
    })

    const macNpmUpdate = await updatePlan(installs, 'npm', {
      ...planContext({ platform: 'darwin' }),
      program: '/opt/homebrew/bin/claude',
      npmPrefix: '/opt/homebrew',
    })
    expect(macNpmUpdate?.command).toBe(
      'npm install -g --prefix /opt/homebrew @anthropic-ai/claude-code@latest',
    )
  })
})
